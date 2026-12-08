import { createHash } from "node:crypto";

export type FontFaceSource = "stored" | "google" | "fontsource";

export interface FontFace {
  family: string;
  weight: string;
  style: string;
  unicodeRange?: string | null;
  url: string;
  source: FontFaceSource;
  used: boolean;
}

export interface RawFontFace {
  family: string;
  weight: string;
  style: string;
  unicodeRange: string | null;
  /** Absolute or page-relative src URLs, preference order preserved. */
  srcUrls: string[];
}

export interface FontInventory {
  faces: RawFontFace[];
  stylesheetUrls: string[];
  usedFamilies: string[];
  documentFonts: Array<{
    family: string;
    weight: string;
    style: string;
    status: string;
  }>;
}

export interface ResolvedFontAsset {
  face: FontFace;
  /** Present only when source === "stored". */
  buffer?: Buffer;
  contentType?: string;
  keyExt?: string;
}

const MAX_FILE_BYTES = 2 * 1024 * 1024;
const MAX_TOTAL_BYTES = 12 * 1024 * 1024;
const MAX_FACES = 48;
const FETCH_TIMEOUT_MS = 12_000;

const FONT_EXT_RE = /\.(woff2|woff|ttf|otf)(?:$|\?)/i;
const FONT_FORMAT_ORDER = ["woff2", "woff", "truetype", "opentype"] as const;

/** Families we prefer to serve from Fontsource (jsDelivr) rather than store. */
const FONTSOURCE_IDS: Record<string, string> = {
  inter: "inter",
  geist: "geist-sans",
  "geist sans": "geist-sans",
  geistsans: "geist-sans",
  "geist mono": "geist-mono",
  geistmono: "geist-mono",
  roboto: "roboto",
  "open sans": "open-sans",
  opensans: "open-sans",
  lato: "lato",
  montserrat: "montserrat",
  poppins: "poppins",
  nunito: "nunito",
  "source sans 3": "source-sans-3",
  "source sans pro": "source-sans-3",
  "ibm plex sans": "ibm-plex-sans",
  "ibm plex mono": "ibm-plex-mono",
  "space grotesk": "space-grotesk",
  "dm sans": "dm-sans",
  manrope: "manrope",
  outfit: "outfit",
  "fig tree": "figtree",
  figtree: "figtree",
  "plus jakarta sans": "plus-jakarta-sans",
};

function normalizeFamily(family: string): string {
  return family
    .replace(/^["']|["']$/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

function familyKey(family: string): string {
  return normalizeFamily(family).toLowerCase();
}

function normalizeWeight(weight: string | null | undefined): string {
  const w = (weight ?? "400").trim().toLowerCase();
  if (w === "normal") return "400";
  if (w === "bold") return "700";
  // Variable-font ranges like "100 900" — keep the range for metadata.
  const range = /^(\d{1,4})\s+(\d{1,4})$/.exec(w);
  if (range) return `${range[1]} ${range[2]}`;
  const n = Number.parseInt(w, 10);
  if (Number.isFinite(n) && String(n) === w) return String(n);
  // "400.0" / unexpected tokens → first integer if present, else 400.
  if (Number.isFinite(n)) return String(n);
  return w || "400";
}

/** Discrete weight for Fontsource CDN paths (variable ranges → 400). */
function discreteWeight(weight: string): string {
  const w = normalizeWeight(weight);
  if (/^\d{1,4}\s+\d{1,4}$/.test(w)) return "400";
  const n = Number.parseInt(w, 10);
  if (Number.isFinite(n)) return String(n);
  return "400";
}

function normalizeStyle(style: string | null | undefined): string {
  const s = (style ?? "normal").trim().toLowerCase();
  if (s === "oblique") return "italic";
  return s || "normal";
}

function faceKey(family: string, weight: string, style: string): string {
  return `${familyKey(family)}|${normalizeWeight(weight)}|${normalizeStyle(style)}`;
}

/** Parse @font-face blocks from CSS text. */
export function parseFontFacesFromCss(css: string, baseUrl?: string): RawFontFace[] {
  const out: RawFontFace[] = [];
  const re = /@font-face\s*\{([\s\S]*?)\}/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(css))) {
    const body = m[1] ?? "";
    const familyMatch = /font-family\s*:\s*([^;]+);/i.exec(body);
    if (!familyMatch) continue;
    const family = normalizeFamily(familyMatch[1]!.trim());
    if (!family) continue;
    const weight = normalizeWeight(
      /font-weight\s*:\s*([^;]+);/i.exec(body)?.[1],
    );
    const style = normalizeStyle(/font-style\s*:\s*([^;]+);/i.exec(body)?.[1]);
    const unicodeRange =
      /unicode-range\s*:\s*([^;]+);/i.exec(body)?.[1]?.trim() ?? null;
    const srcMatch = /src\s*:\s*([^;]+);/i.exec(body);
    const srcUrls = srcMatch ? extractSrcUrls(srcMatch[1]!, baseUrl) : [];
    if (srcUrls.length === 0) continue;
    out.push({ family, weight, style, unicodeRange, srcUrls });
  }
  return out;
}

function extractSrcUrls(srcValue: string, baseUrl?: string): string[] {
  // Prefer urls declared with preferred formats.
  const entries: Array<{ url: string; format: string; order: number }> = [];
  const partRe =
    /url\(\s*(['"]?)([^)'"]+)\1\s*\)(?:\s*format\(\s*(['"]?)([^)'"]*)\3\s*\))?/gi;
  let m: RegExpExecArray | null;
  let idx = 0;
  while ((m = partRe.exec(srcValue))) {
    const raw = m[2]!.trim();
    if (raw.startsWith("data:")) continue;
    const format = (m[4] ?? "").toLowerCase();
    let url = raw;
    try {
      url = baseUrl ? new URL(raw, baseUrl).href : new URL(raw).href;
    } catch {
      continue;
    }
    entries.push({ url, format, order: idx++ });
  }

  entries.sort((a, b) => {
    const ai = FONT_FORMAT_ORDER.findIndex((f) => a.format.includes(f));
    const bi = FONT_FORMAT_ORDER.findIndex((f) => b.format.includes(f));
    const aRank = ai === -1 ? 99 : ai;
    const bRank = bi === -1 ? 99 : bi;
    if (aRank !== bRank) return aRank - bRank;
    // Prefer woff2 by URL extension when format missing.
    const aExt = FONT_EXT_RE.exec(a.url)?.[1]?.toLowerCase() ?? "";
    const bExt = FONT_EXT_RE.exec(b.url)?.[1]?.toLowerCase() ?? "";
    const aE = ["woff2", "woff", "ttf", "otf"].indexOf(aExt);
    const bE = ["woff2", "woff", "ttf", "otf"].indexOf(bExt);
    return (aE === -1 ? 99 : aE) - (bE === -1 ? 99 : bE);
  });

  return entries.map((e) => e.url);
}

function isFontUrl(url: string): boolean {
  if (FONT_EXT_RE.test(url)) return true;
  // Google Fonts CDN paths often omit extension in query form but include /s/.
  if (/fonts\.gstatic\.com\/s\//i.test(url)) return true;
  return false;
}

function contentTypeForExt(ext: string): string {
  switch (ext) {
    case "woff2":
      return "font/woff2";
    case "woff":
      return "font/woff";
    case "ttf":
      return "font/ttf";
    case "otf":
      return "font/otf";
    default:
      return "application/octet-stream";
  }
}

function extFromUrlOrType(url: string, contentType: string | null): string {
  const fromUrl = FONT_EXT_RE.exec(url)?.[1]?.toLowerCase();
  if (fromUrl) return fromUrl;
  const ct = (contentType ?? "").toLowerCase();
  if (ct.includes("woff2")) return "woff2";
  if (ct.includes("woff")) return "woff";
  if (ct.includes("ttf") || ct.includes("truetype")) return "ttf";
  if (ct.includes("otf") || ct.includes("opentype")) return "otf";
  return "woff2";
}

function looksLikeFontBuffer(buf: Buffer): boolean {
  if (buf.length < 4) return false;
  // woff2
  if (buf[0] === 0x77 && buf[1] === 0x4f && buf[2] === 0x46 && buf[3] === 0x32) {
    return true;
  }
  // woff
  if (buf[0] === 0x77 && buf[1] === 0x4f && buf[2] === 0x46 && buf[3] === 0x46) {
    return true;
  }
  // otf / ttf (OTTO / true / \0\1\0\0)
  if (buf[0] === 0x4f && buf[1] === 0x54 && buf[2] === 0x54 && buf[3] === 0x4f) {
    return true;
  }
  if (buf[0] === 0x00 && buf[1] === 0x01 && buf[2] === 0x00 && buf[3] === 0x00) {
    return true;
  }
  if (buf[0] === 0x74 && buf[1] === 0x72 && buf[2] === 0x75 && buf[3] === 0x65) {
    return true;
  }
  return false;
}

/** Resolve a CSS family name to a Fontsource package id when available. */
export function lookupFontsourceId(family: string): string | null {
  const key = familyKey(family);
  if (FONTSOURCE_IDS[key]) return FONTSOURCE_IDS[key]!;
  // "Inter Variable", "Geist Sans Variable" → strip trailing Variable.
  const stripped = key.replace(/\s+variable$/i, "").trim();
  if (stripped && FONTSOURCE_IDS[stripped]) return FONTSOURCE_IDS[stripped]!;
  // "InterVariable" / "GeistSans" already covered via compacted keys above;
  // also try removing spaces entirely against compacted aliases.
  const compact = stripped.replace(/\s+/g, "");
  if (compact && FONTSOURCE_IDS[compact]) return FONTSOURCE_IDS[compact]!;
  return null;
}

function fontsourceUrl(family: string, weight: string, style: string): string | null {
  const id = lookupFontsourceId(family);
  if (!id) return null;
  const w = discreteWeight(weight);
  const s = normalizeStyle(style) === "italic" ? "italic" : "normal";
  // Stable jsDelivr Fontsource files path.
  return `https://cdn.jsdelivr.net/fontsource/fonts/${id}@latest/latin-${w}-${s}.woff2`;
}

function isGoogleFontUrl(url: string): boolean {
  try {
    const host = new URL(url).hostname.toLowerCase();
    return host === "fonts.gstatic.com" || host.endsWith(".gstatic.com");
  } catch {
    return false;
  }
}

async function fetchText(
  url: string,
  userAgent: string,
): Promise<string | null> {
  try {
    const res = await fetch(url, {
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      headers: {
        Accept: "text/css,*/*;q=0.1",
        "User-Agent": userAgent,
      },
      redirect: "follow",
    });
    if (!res.ok) return null;
    const ct = res.headers.get("content-type") ?? "";
    // Never treat image responses as CSS.
    if (/^image\//i.test(ct) || /^video\//i.test(ct) || /^audio\//i.test(ct)) {
      return null;
    }
    const text = await res.text();
    if (text.length > 2_000_000) return text.slice(0, 2_000_000);
    return text;
  } catch {
    return null;
  }
}

async function fetchFontFile(
  url: string,
  userAgent: string,
): Promise<{ buffer: Buffer; contentType: string; ext: string } | null> {
  if (!isFontUrl(url)) return null;
  try {
    const res = await fetch(url, {
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      headers: {
        Accept: "font/woff2,font/woff,application/font-woff,application/octet-stream,*/*;q=0.1",
        "User-Agent": userAgent,
      },
      redirect: "follow",
    });
    if (!res.ok) return null;
    const ct = res.headers.get("content-type") ?? "";
    if (/^image\//i.test(ct) || /^video\//i.test(ct) || /^audio\//i.test(ct)) {
      return null;
    }
    const lenHeader = res.headers.get("content-length");
    if (lenHeader && Number(lenHeader) > MAX_FILE_BYTES) return null;
    const ab = await res.arrayBuffer();
    if (ab.byteLength === 0 || ab.byteLength > MAX_FILE_BYTES) return null;
    const buffer = Buffer.from(ab);
    if (!looksLikeFontBuffer(buffer)) return null;
    const ext = extFromUrlOrType(url, ct);
    return { buffer, contentType: contentTypeForExt(ext), ext };
  } catch {
    return null;
  }
}

function mergeFaces(faces: RawFontFace[]): RawFontFace[] {
  const map = new Map<string, RawFontFace>();
  for (const face of faces) {
    const key = faceKey(face.family, face.weight, face.style);
    const existing = map.get(key);
    if (!existing) {
      map.set(key, {
        ...face,
        srcUrls: [...face.srcUrls],
      });
      continue;
    }
    const urls = new Set([...existing.srcUrls, ...face.srcUrls]);
    existing.srcUrls = [...urls];
    if (!existing.unicodeRange && face.unicodeRange) {
      existing.unicodeRange = face.unicodeRange;
    }
  }
  return [...map.values()];
}

function markUsed(
  face: RawFontFace,
  usedFamilies: Set<string>,
  documentFonts: FontInventory["documentFonts"],
): boolean {
  const fam = familyKey(face.family);
  if (usedFamilies.has(fam)) return true;
  // Match document.fonts entries by family + weight/style when possible.
  for (const df of documentFonts) {
    if (familyKey(df.family) !== fam) continue;
    if (df.status && df.status !== "loaded" && df.status !== "loading") continue;
    const w = normalizeWeight(df.weight);
    const s = normalizeStyle(df.style);
    if (w === face.weight && s === face.style) return true;
    // Family-level loaded is enough to mark used.
    if (df.status === "loaded") return true;
  }
  return usedFamilies.has(fam);
}

/**
 * Expand inventory by fetching cross-origin stylesheet CSS (e.g. Google Fonts).
 */
export interface FontFetchOptions {
  /** User-Agent for stylesheet / font HTTP fetches. */
  userAgent?: string;
}

/** Default UA — no product domain. */
export const DEFAULT_FONT_USER_AGENT =
  "Mozilla/5.0 (compatible; skrub-extract/0.1)";

export async function enrichFontInventory(
  inventory: FontInventory,
  pageUrl: string,
  options: FontFetchOptions = {},
): Promise<FontInventory> {
  const userAgent = options.userAgent ?? DEFAULT_FONT_USER_AGENT;
  const faces = [...inventory.faces];
  const seenSheets = new Set<string>();

  for (const href of inventory.stylesheetUrls) {
    let abs: string;
    try {
      abs = new URL(href, pageUrl).href;
    } catch {
      continue;
    }
    if (seenSheets.has(abs)) continue;
    seenSheets.add(abs);
    // Fetch cross-origin CSS (esp. Google Fonts) when CSSOM was blocked in-page.
    const css = await fetchText(abs, userAgent);
    if (!css) continue;
    faces.push(...parseFontFacesFromCss(css, abs));
  }

  return {
    ...inventory,
    faces: mergeFaces(faces),
  };
}

export interface ResolveFontFacesOptions extends FontFetchOptions {
  /**
   * When true, download unknown font files (caller owns licenses).
   * Default false — report Google/Fontsource references only; never redistribute binaries.
   */
  downloadFonts?: boolean;
  /**
   * Injectable font file fetch. Used when downloadFonts is true.
   * Return null to skip a URL. If omitted, a built-in fetch uses userAgent.
   */
  onFontFile?: (
    url: string,
  ) => Promise<{ buffer: Buffer; contentType: string; ext: string } | null>;
}

/**
 * Resolve font faces to open-source CDN URLs or (opt-in) downloadable assets.
 * Never downloads by default. Never treats image/video/audio as fonts.
 */
export async function resolveFontFaces(
  inventory: FontInventory,
  options: ResolveFontFacesOptions = {},
): Promise<ResolvedFontAsset[]> {
  const userAgent = options.userAgent ?? DEFAULT_FONT_USER_AGENT;
  const downloadFonts = options.downloadFonts === true;
  const onFontFile =
    options.onFontFile ??
    ((url: string) => fetchFontFile(url, userAgent));

  const usedFamilies = new Set(inventory.usedFamilies.map(familyKey));
  const faces = mergeFaces(inventory.faces).slice(0, MAX_FACES);
  const out: ResolvedFontAsset[] = [];
  let totalBytes = 0;

  for (const raw of faces) {
    const used = markUsed(raw, usedFamilies, inventory.documentFonts);
    const preferred = raw.srcUrls.find(isFontUrl) ?? raw.srcUrls[0];

    // 1) Already a Google Fonts CDN URL → reference, don't store.
    if (preferred && isGoogleFontUrl(preferred)) {
      out.push({
        face: {
          family: raw.family,
          weight: raw.weight,
          style: raw.style,
          unicodeRange: raw.unicodeRange,
          url: preferred,
          source: "google",
          used,
        },
      });
      continue;
    }

    // 2) Known Fontsource family → public CDN URL.
    const fsUrl = fontsourceUrl(raw.family, raw.weight, raw.style);
    if (fsUrl) {
      out.push({
        face: {
          family: raw.family,
          weight: raw.weight,
          style: raw.style,
          unicodeRange: raw.unicodeRange,
          url: fsUrl,
          source: "fontsource",
          used,
        },
      });
      continue;
    }

    // 3) Opt-in download only (caller owns font licenses).
    if (!downloadFonts) continue;
    if (totalBytes >= MAX_TOTAL_BYTES) continue;

    let downloaded: { buffer: Buffer; contentType: string; ext: string } | null =
      null;
    for (const src of raw.srcUrls) {
      if (!isFontUrl(src)) continue;
      downloaded = await onFontFile(src);
      if (downloaded) break;
    }

    if (!downloaded) continue;

    if (totalBytes + downloaded.buffer.length > MAX_TOTAL_BYTES) continue;
    totalBytes += downloaded.buffer.length;

    // Placeholder URL for hosts that upload buffers elsewhere.
    const hash = createHash("sha256")
      .update(downloaded.buffer)
      .digest("hex")
      .slice(0, 16);
    out.push({
      face: {
        family: raw.family,
        weight: raw.weight,
        style: raw.style,
        unicodeRange: raw.unicodeRange,
        url: `pending://${hash}.${downloaded.ext}`,
        source: "stored",
        used,
      },
      buffer: downloaded.buffer,
      contentType: downloaded.contentType,
      keyExt: downloaded.ext,
    });
  }

  // Prefer used faces first in the public list.
  out.sort((a, b) => Number(b.face.used) - Number(a.face.used));
  return out;
}

