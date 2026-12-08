import { createHash } from "node:crypto";
import { chromium, type Browser, type BrowserContext, type CDPSession, type Page } from "playwright";
import {
  buildStates,
  componentContentHash,
  defaultName,
  detectComponentKind,
  styleVariantHash,
} from "../extract/components.js";
import { dismissConsentBanners } from "../extract/consent.js";
import {
  CAPTURE_EXTRA_HEADERS,
  CAPTURE_LOCALE,
} from "../locale.js";
import { assertSafeUrl, SsrfError, type SsrfOptions } from "../ssrf.js";
import {
  STYLE_KEYS,
  type BoxRect,
  type Component,
  type ComponentChild,
  type ComponentStateName,
  type DomElementSnapshot,
  type StyleMap,
} from "../types.js";
import {
  assertRedirectSafe,
  awakenLazyContent,
  capturePseudoStates,
  collectPageData,
  readComputedViaCdp,
  sleep,
} from "./page.js";

/** Same locale for every inspect so text, fonts and layout match the capture. */
export const INSPECT_LOCALE = CAPTURE_LOCALE;
export const INSPECT_EXTRA_HEADERS = CAPTURE_EXTRA_HEADERS;

const DEFAULT_VIEWPORT = { width: 1280, height: 800 };
const INSPECT_ATTR = "data-skrub-inspect";
const MAX_CHILDREN = 12;
const MAX_CHILD_DEPTH = 3;
const MAX_CLIP = { width: 1600, height: 2000 };

/** Key styles reported for descendants (keeps payloads small). */
export const CHILD_STYLE_KEYS = [
  "color",
  "backgroundColor",
  "fontFamily",
  "fontSize",
  "fontWeight",
  "lineHeight",
  "letterSpacing",
  "textTransform",
  "borderTopLeftRadius",
  "paddingTop",
  "paddingRight",
  "paddingBottom",
  "paddingLeft",
  "gap",
  "display",
] as const;

export type InspectFailureKind = "not_found" | "ssrf" | "timeout" | "navigation" | "internal";

export class InspectError extends Error {
  constructor(
    readonly kind: InspectFailureKind,
    message: string,
  ) {
    super(message);
    this.name = "InspectError";
  }
}

/** Capture-time facts about the target, used to verify a re-tagged element. */
export interface InspectExpectation {
  tagName?: string | null;
  className?: string | null;
  textSample?: string | null;
  box?: BoxRect | null;
}

export interface InspectOptions {
  /** Host correlation id (optional for local/CLI use). */
  captureId?: string;
  url: string;
  viewport?: { width: number; height: number };
  /** Document CSS px. */
  x?: number | null;
  y?: number | null;
  /** Capture-time data-skrub-id. */
  skrubId?: string | null;
  /** CSS selector (alternative to skrubId / point). */
  selector?: string | null;
  expect?: InspectExpectation | null;
  /** When omitted, a headless Chromium is launched for this call. */
  browser?: Browser;
  settleMs?: number;
  navTimeoutMs?: number;
  deadlineMs?: number;
  signal?: AbortSignal;
  ssrf?: SsrfOptions;
}

export interface InspectResult {
  component: Component;
  /** JPEG crops by state name ("default", optionally "hover"). */
  screenshots: Partial<Record<ComponentStateName, Buffer>>;
}

/** Raw element facts read in-page before component assembly. */
export interface InspectedElement {
  snapshot: DomElementSnapshot;
  /** Selector that is stable across loads (data-skrub-id or CSS path). */
  stableSelector: string;
  /** Present when the element carries a capture-time id. */
  taggedId: string | null;
  children: ComponentChild[];
}

/** Request body stored in inspect_jobs.request_json. */
export interface InspectRequest {
  key?: string;
  skrubId?: string | null;
  x?: number | null;
  y?: number | null;
  viewport?: { width: number; height: number } | null;
  expect?: InspectExpectation | null;
}

function finiteNumber(v: unknown): number | null {
  return typeof v === "number" && Number.isFinite(v) ? v : null;
}

function str(v: unknown): string | null {
  return typeof v === "string" && v.trim() !== "" ? v.trim() : null;
}

function parseBox(v: unknown): BoxRect | null {
  if (!v || typeof v !== "object") return null;
  const o = v as Record<string, unknown>;
  const x = finiteNumber(o.x);
  const y = finiteNumber(o.y);
  const width = finiteNumber(o.width);
  const height = finiteNumber(o.height);
  if (x === null || y === null || width === null || height === null) return null;
  return { x, y, width, height };
}

/** Validate untrusted request_json; throws when neither skrubId nor x/y is usable. */
export function parseInspectRequest(raw: unknown): InspectRequest {
  const o = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  const skrubId = str(o.skrubId);
  const x = finiteNumber(o.x);
  const y = finiteNumber(o.y);
  if (!skrubId && (x === null || y === null)) {
    throw new InspectError("not_found", "request needs skrubId or x/y");
  }
  const vp = o.viewport as Record<string, unknown> | undefined;
  const vw = finiteNumber(vp?.width);
  const vh = finiteNumber(vp?.height);
  const ex = o.expect as Record<string, unknown> | undefined;
  return {
    key: str(o.key) ?? undefined,
    skrubId,
    x,
    y,
    viewport:
      vw && vh && vw >= 320 && vh >= 320 && vw <= 3840 && vh <= 2400
        ? { width: Math.round(vw), height: Math.round(vh) }
        : null,
    expect: ex
      ? {
          tagName: str(ex.tagName)?.toLowerCase() ?? null,
          className: typeof ex.className === "string" ? ex.className : null,
          textSample: typeof ex.textSample === "string" ? ex.textSample : null,
          box: parseBox(ex.box),
        }
      : null,
  };
}

/**
 * Scroll offsets that bring a document point into the viewport (centered).
 * The browser clamps to the real scroll range; callers must read back scrollX/Y.
 */
export function scrollTargetForPoint(
  x: number,
  y: number,
  viewport: { width: number; height: number },
): { scrollX: number; scrollY: number } {
  return {
    scrollX: Math.max(0, Math.round(x - viewport.width / 2)),
    scrollY: Math.max(0, Math.round(y - viewport.height / 2)),
  };
}

/** Convert document coordinates to client coordinates for elementFromPoint. */
export function documentToClient(
  x: number,
  y: number,
  scroll: { scrollX: number; scrollY: number },
): { clientX: number; clientY: number } {
  return { clientX: x - scroll.scrollX, clientY: y - scroll.scrollY };
}

function norm(v: string | null | undefined): string {
  return (v ?? "").replace(/\s+/g, " ").trim().toLowerCase();
}

/**
 * Confidence (0..) that a re-collected element is the one seen at capture time.
 * Requires the same tag; text, class and position add evidence.
 */
export function scoreCandidate(
  el: Pick<DomElementSnapshot, "tagName" | "className" | "textSample" | "box">,
  expect: InspectExpectation,
): number {
  if (expect.tagName && el.tagName.toLowerCase() !== expect.tagName.toLowerCase()) {
    return 0;
  }
  let score = 1;
  if (expect.textSample && norm(el.textSample) === norm(expect.textSample)) score += 3;
  if (expect.className && norm(el.className) === norm(expect.className)) score += 2;
  if (expect.box) {
    const dx = Math.abs(el.box.x - expect.box.x);
    const dy = Math.abs(el.box.y - expect.box.y);
    if (dx <= 8 && dy <= 8) score += 3;
    else if (dx <= 60 && dy <= 240) score += 1;
  }
  return score;
}

/**
 * Choose the re-tagged element for `skrubId`. The nominal id wins when it still
 * looks like the capture-time element; otherwise the best-scoring same-tag
 * candidate; otherwise null (caller falls back to coordinates).
 */
export function matchTaggedElement<
  T extends Pick<DomElementSnapshot, "id" | "tagName" | "className" | "textSample" | "box">,
>(elements: T[], skrubId: string, expect: InspectExpectation | null | undefined): T | null {
  const nominal = elements.find((e) => e.id === skrubId) ?? null;
  if (!expect || (!expect.tagName && !expect.textSample && !expect.className && !expect.box)) {
    return nominal;
  }
  if (nominal && scoreCandidate(nominal, expect) >= 3) return nominal;
  let best: T | null = null;
  let bestScore = 0;
  for (const el of elements) {
    const s = scoreCandidate(el, expect);
    if (s > bestScore) {
      best = el;
      bestScore = s;
    }
  }
  return best && bestScore >= 4 ? best : null;
}

/**
 * Keep only state styles that differ from an unforced CDP baseline. CDP and
 * getComputedStyle disagree on some resolved values, so comparing forced vs.
 * unforced CDP reads avoids phantom states for elements with no pseudo rules.
 */
export function diffStatesAgainstBaseline(
  states: Partial<Record<ComponentStateName, StyleMap>>,
  baseline: StyleMap,
): Partial<Record<ComponentStateName, StyleMap>> {
  const out: Partial<Record<ComponentStateName, StyleMap>> = {};
  for (const [name, styles] of Object.entries(states) as Array<[ComponentStateName, StyleMap]>) {
    if (name === "disabled") {
      out[name] = styles;
      continue;
    }
    const changed: StyleMap = {};
    for (const [k, v] of Object.entries(styles)) {
      if ((baseline[k] ?? "") !== v) changed[k] = v;
    }
    if (Object.keys(changed).length) out[name] = changed;
  }
  return out;
}

/** Stable id for elements without a capture-time `data-skrub-id`. */
export function contentHashId(parts: {
  tagName: string;
  selector: string;
  className?: string | null;
  textSample?: string | null;
  box: BoxRect;
}): string {
  const h = createHash("sha1")
    .update(
      [
        parts.tagName,
        parts.selector,
        norm(parts.className),
        norm(parts.textSample),
        Math.round(parts.box.x),
        Math.round(parts.box.y),
        Math.round(parts.box.width),
        Math.round(parts.box.height),
      ].join("|"),
    )
    .digest("hex")
    .slice(0, 12);
  return `ins_${h}`;
}

/** Assemble the API Component from measured facts (pure; unit-tested). */
export function assembleComponent(args: {
  el: InspectedElement;
  /** Id the caller asked for (skrubId), when any. */
  requestedId?: string | null;
  stateStyles?: Partial<Record<ComponentStateName, StyleMap>>;
}): Component {
  const { el, requestedId } = args;
  const snap = el.snapshot;
  const kind = detectComponentKind(snap) ?? "custom";
  const variantHash = styleVariantHash(snap.styles);
  const id =
    requestedId ??
    el.taggedId ??
    contentHashId({
      tagName: snap.tagName,
      selector: el.stableSelector,
      className: snap.className,
      textSample: snap.textSample,
      box: snap.box,
    });
  return {
    id,
    contentHash: componentContentHash({
      kind,
      tagName: snap.tagName.toLowerCase(),
      className: snap.className,
      styleVariantHash: variantHash,
      textSample: snap.textSample,
    }),
    kind,
    name: defaultName(kind, snap),
    tagName: snap.tagName.toLowerCase(),
    selector: el.stableSelector,
    variantOf: null,
    states: buildStates(snap, args.stateStyles),
    box: snap.box,
    htmlSnippet: snap.htmlSnippet.slice(0, 8_000),
    className: snap.className,
    textSample: snap.textSample,
    picked: true,
    children: el.children,
  };
}

async function readElement(
  page: Page,
  selector: string,
): Promise<InspectedElement | null> {
  return page.evaluate(
    ({ sel, keys, childKeys, maxChildren, maxDepth, attr }) => {
      const g = globalThis as typeof globalThis & { __name?: (fn: unknown) => unknown };
      if (typeof g.__name !== "function") g.__name = (fn) => fn;

      const el = document.querySelector(sel);
      if (!el) return null;

      function readStyles(node: Element, list: readonly string[]): Record<string, string> {
        const computed = window.getComputedStyle(node);
        const out: Record<string, string> = {};
        for (const key of list) {
          const css = key.replace(/[A-Z]/g, (m) => `-${m.toLowerCase()}`);
          const val =
            (computed as unknown as Record<string, string>)[key] ?? computed.getPropertyValue(css);
          if (val) out[key] = val;
        }
        return out;
      }

      function esc(v: string): string {
        return typeof CSS !== "undefined" && typeof CSS.escape === "function"
          ? CSS.escape(v)
          : v.replace(/[^a-zA-Z0-9_-]/g, (ch) => `\\${ch}`);
      }

      function cssPath(node: Element): string {
        if (node.id) return `#${esc(node.id)}`;
        const parts: string[] = [];
        let cur: Element | null = node;
        let depth = 0;
        while (cur && cur.nodeType === 1 && depth < 6) {
          let part = cur.tagName.toLowerCase();
          const parent: Element | null = cur.parentElement;
          if (parent) {
            const same = Array.from(parent.children).filter((c) => c.tagName === cur!.tagName);
            if (same.length > 1) part += `:nth-of-type(${same.indexOf(cur) + 1})`;
          }
          parts.unshift(part);
          cur = parent;
          depth += 1;
          if (cur?.id) {
            parts.unshift(`#${esc(cur.id)}`);
            break;
          }
        }
        return parts.join(" > ");
      }

      function shortText(node: Element, max: number): string | null {
        const t = (node.textContent ?? "").replace(/\s+/g, " ").trim();
        return t ? t.slice(0, max) : null;
      }

      const rect = el.getBoundingClientRect();
      const absX = rect.x + window.scrollX;
      const absY = rect.y + window.scrollY;
      const htmlEl = el as HTMLElement;
      const tag = el.tagName.toLowerCase();
      const tagged = el.getAttribute("data-skrub-id");
      const stable = tagged ? `[data-skrub-id="${tagged}"]` : cssPath(el);

      const rootStyles = readStyles(el, keys);
      const inlineBits = Object.entries(readStyles(el, childKeys))
        .filter(([, v]) => v && v !== "normal" && v !== "none" && v !== "0px" && v !== "rgba(0, 0, 0, 0)")
        .map(([k, v]) => `${k.replace(/[A-Z]/g, (m) => `-${m.toLowerCase()}`)}:${v}`)
        .join(";");
      const text = shortText(el, 200) ?? "";
      const htmlSnippet = `<${tag}${inlineBits ? ` style="${inlineBits.replace(/"/g, "&quot;")}"` : ""}>${text
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;")}</${tag}>`;

      let depthCount = 0;
      for (let p: Element | null = el; p; p = p.parentElement) depthCount += 1;

      const children: Array<{
        tagName: string;
        textSample: string | null;
        className: string | null;
        box: { x: number; y: number; width: number; height: number };
        styles: Record<string, string>;
      }> = [];
      const queue: Array<{ node: Element; depth: number }> = Array.from(el.children).map((node) => ({
        node,
        depth: 1,
      }));
      while (queue.length && children.length < maxChildren) {
        const { node, depth } = queue.shift()!;
        const t = node.tagName.toLowerCase();
        if (["script", "style", "noscript", "template"].includes(t)) continue;
        const r = node.getBoundingClientRect();
        const visible = r.width >= 1 && r.height >= 1 && window.getComputedStyle(node).visibility !== "hidden";
        if (visible) {
          children.push({
            tagName: t,
            textSample: shortText(node, 80),
            className: typeof (node as HTMLElement).className === "string" ? (node as HTMLElement).className || null : null,
            box: {
              x: Number((r.x - rect.x).toFixed(2)),
              y: Number((r.y - rect.y).toFixed(2)),
              width: Number(r.width.toFixed(2)),
              height: Number(r.height.toFixed(2)),
            },
            styles: readStyles(node, childKeys),
          });
        }
        if (depth < maxDepth) {
          for (const c of Array.from(node.children)) queue.push({ node: c, depth: depth + 1 });
        }
      }

      const probe = el.getAttribute(attr);
      return {
        snapshot: {
          id: tagged ?? "",
          tagName: tag,
          role: el.getAttribute("role"),
          className: typeof htmlEl.className === "string" ? htmlEl.className : null,
          idAttr: el.id || null,
          type: el.getAttribute("type"),
          nameAttr: el.getAttribute("name"),
          href: el.getAttribute("href"),
          textSample: shortText(el, 120),
          htmlSnippet,
          depth: depthCount,
          box: {
            x: Number(absX.toFixed(2)),
            y: Number(absY.toFixed(2)),
            width: Number(rect.width.toFixed(2)),
            height: Number(rect.height.toFixed(2)),
          },
          styles: rootStyles,
          disabled:
            (el as HTMLInputElement).disabled === true ||
            el.getAttribute("aria-disabled") === "true" ||
            htmlEl.hasAttribute("disabled"),
          visible: rect.width >= 1 && rect.height >= 1,
          selector: probe ? `[${attr}="${probe}"]` : stable,
        },
        stableSelector: stable,
        taggedId: tagged,
        children,
      };
    },
    {
      sel: selector,
      keys: [...STYLE_KEYS],
      childKeys: [...CHILD_STYLE_KEYS],
      maxChildren: MAX_CHILDREN,
      maxDepth: MAX_CHILD_DEPTH,
      attr: INSPECT_ATTR,
    },
  );
}

/** Mark the element under a document point so CDP/Playwright can address it. */
async function markElementAtPoint(
  page: Page,
  x: number,
  y: number,
  viewport: { width: number; height: number },
): Promise<boolean> {
  const target = scrollTargetForPoint(x, y, viewport);
  const scroll = await page.evaluate(
    ({ sx, sy }) => {
      window.scrollTo(sx, sy);
      return { scrollX: window.scrollX, scrollY: window.scrollY };
    },
    { sx: target.scrollX, sy: target.scrollY },
  );
  await sleep(60);
  const { clientX, clientY } = documentToClient(x, y, scroll);
  return page.evaluate(
    ({ cx, cy, attr }) => {
      const hit = document.elementFromPoint(cx, cy);
      if (!hit || hit === document.documentElement || hit === document.body) return false;
      document.querySelectorAll(`[${attr}]`).forEach((n) => n.removeAttribute(attr));
      hit.setAttribute(attr, "1");
      return true;
    },
    { cx: clientX, cy: clientY, attr: INSPECT_ATTR },
  );
}

async function findNodeId(client: CDPSession, selector: string): Promise<number | null> {
  try {
    const doc = await client.send("DOM.getDocument", { depth: 0 });
    const q = await client.send("DOM.querySelector", {
      nodeId: doc.root.nodeId,
      selector,
    });
    return q.nodeId || null;
  } catch {
    return null;
  }
}

async function shootElement(
  page: Page,
  selector: string,
  box: BoxRect,
  timeoutMs: number,
): Promise<Buffer | null> {
  if (box.width < 2 || box.height < 2) return null;
  try {
    if (box.width <= MAX_CLIP.width && box.height <= MAX_CLIP.height) {
      const buf = await page.locator(selector).first().screenshot({
        type: "jpeg",
        quality: 80,
        timeout: timeoutMs,
      });
      return Buffer.from(buf);
    }
    const buf = await page.screenshot({
      type: "jpeg",
      quality: 75,
      fullPage: true,
      clip: {
        x: Math.max(0, box.x),
        y: Math.max(0, box.y),
        width: Math.min(box.width, MAX_CLIP.width),
        height: Math.min(box.height, MAX_CLIP.height),
      },
      timeout: timeoutMs,
    });
    return Buffer.from(buf);
  } catch {
    return null;
  }
}

/**
 * Reopen the capture URL (en-US) and measure one element: computed styles,
 * forced pseudo states (transitions disabled), key child styles and a crop.
 */
export async function inspectElement(options: InspectOptions): Promise<InspectResult> {
  const viewport = options.viewport ?? DEFAULT_VIEWPORT;
  const settleMs = options.settleMs ?? Number(process.env.EXTRACT_SETTLE_MS ?? 1500);
  const navTimeoutMs =
    options.navTimeoutMs ?? Number(process.env.EXTRACT_NAV_TIMEOUT_MS ?? 30_000);
  const deadlineMs = options.deadlineMs ?? Date.now() + 45_000;
  const remaining = (): number => Math.max(0, deadlineMs - Date.now());
  const throwIfAborted = (): void => {
    if (options.signal?.aborted) throw new InspectError("timeout", "inspect aborted");
    if (Date.now() > deadlineMs) throw new InspectError("timeout", "inspect deadline exceeded");
  };

  const hasId = !!options.skrubId;
  const hasSelector = !!(options.selector && options.selector.trim());
  const hasPoint =
    typeof options.x === "number" &&
    typeof options.y === "number" &&
    Number.isFinite(options.x) &&
    Number.isFinite(options.y);
  if (!hasId && !hasPoint && !hasSelector) {
    throw new InspectError("not_found", "inspect needs skrubId, selector, or x/y");
  }

  const ssrf = options.ssrf;
  const ownsBrowser = !options.browser;
  const browser =
    options.browser ??
    (await chromium.launch({
      headless: true,
      args: ["--disable-dev-shm-usage", "--no-sandbox"],
    }));

  let safeUrl: string;
  try {
    safeUrl = await assertSafeUrl(options.url, ssrf);
  } catch (err) {
    if (ownsBrowser) {
      try {
        await browser.close();
      } catch {
        // ignore
      }
    }
    throw new InspectError(
      err instanceof SsrfError ? "ssrf" : "internal",
      err instanceof Error ? err.message : String(err),
    );
  }

  let context: BrowserContext | null = null;
  let ssrfViolation: string | null = null;
  const onAbort = (): void => {
    void context?.close().catch(() => undefined);
  };
  options.signal?.addEventListener("abort", onAbort, { once: true });

  try {
    throwIfAborted();
    context = await browser.newContext({
      viewport,
      deviceScaleFactor: 1,
      javaScriptEnabled: true,
      reducedMotion: "reduce",
      locale: INSPECT_LOCALE,
      extraHTTPHeaders: INSPECT_EXTRA_HEADERS,
    });
    const page = await context.newPage();
    page.setDefaultNavigationTimeout(Math.min(navTimeoutMs, 30_000));
    page.setDefaultTimeout(Math.min(navTimeoutMs, 15_000));

    await page.route("**/*", async (route) => {
      const req = route.request();
      if (req.isNavigationRequest() && req.frame() === page.mainFrame()) {
        try {
          await assertSafeUrl(req.url(), ssrf);
          await route.continue();
        } catch (err) {
          ssrfViolation = err instanceof Error ? err.message : "Blocked navigation URL";
          await route.abort("blockedbyclient");
        }
        return;
      }
      await route.continue();
    });

    let response;
    try {
      response = await page.goto(safeUrl, {
        waitUntil: "domcontentloaded",
        timeout: Math.min(navTimeoutMs, remaining()),
      });
    } catch (err) {
      if (ssrfViolation) throw new InspectError("ssrf", ssrfViolation);
      const message = err instanceof Error ? err.message : String(err);
      throw new InspectError(/timeout/i.test(message) ? "timeout" : "navigation", message);
    }
    if (ssrfViolation) throw new InspectError("ssrf", ssrfViolation);
    try {
      await assertRedirectSafe(response, ssrf);
      await assertSafeUrl(page.url(), ssrf);
    } catch (err) {
      throw new InspectError("ssrf", err instanceof Error ? err.message : String(err));
    }

    const settle = Math.min(settleMs + 2_000, remaining());
    if (settle > 200) {
      await Promise.race([
        page.waitForLoadState("load", { timeout: settle }).catch(() => undefined),
        sleep(settle),
      ]);
    }
    const fontBudget = Math.min(2_000, remaining());
    if (fontBudget > 100) {
      await Promise.race([
        page.evaluate(() => document.fonts?.ready ?? Promise.resolve()).catch(() => undefined),
        sleep(fontBudget),
      ]);
    }
    await dismissConsentBanners(page, Math.min(2_000, remaining()));
    await awakenLazyContent(page);
    throwIfAborted();

    // Resolve target: capture-time id first (re-tag the page), else document point.
    let probeSelector: string | null = null;
    let requestedId: string | null = null;
    if (hasId) {
      const collected = await collectPageData(page);
      const match = matchTaggedElement(
        collected.elements,
        options.skrubId as string,
        options.expect,
      );
      if (match) {
        probeSelector = `[data-skrub-id="${match.id}"]`;
        requestedId = options.skrubId as string;
      }
    }
    if (!probeSelector && hasSelector) {
      const sel = (options.selector as string).trim();
      const exists = await page.evaluate((s) => !!document.querySelector(s), sel);
      if (exists) probeSelector = sel;
    }
    if (!probeSelector && hasPoint) {
      const marked = await markElementAtPoint(
        page,
        options.x as number,
        options.y as number,
        viewport,
      );
      if (marked) probeSelector = `[${INSPECT_ATTR}="1"]`;
    }
    if (!probeSelector) {
      throw new InspectError("not_found", "not_found: element not found on the live page");
    }

    throwIfAborted();
    const measured = await readElement(page, probeSelector);
    if (!measured || !measured.snapshot.visible) {
      throw new InspectError("not_found", "not_found: element is not visible");
    }
    const id =
      requestedId ?? measured.taggedId ?? "";
    measured.snapshot.id = id || "pending";
    // Pseudo-state probing and crops target one unique attribute so ids stay stable.
    if (probeSelector !== `[${INSPECT_ATTR}="1"]`) {
      await page.evaluate(
        ({ sel, attr }) => {
          document.querySelectorAll(`[${attr}]`).forEach((n) => n.removeAttribute(attr));
          document.querySelector(sel)?.setAttribute(attr, "1");
        },
        { sel: probeSelector, attr: INSPECT_ATTR },
      );
    }
    measured.snapshot.selector = `[${INSPECT_ATTR}="1"]`;

    const shots: Partial<Record<ComponentStateName, Buffer>> = {};
    const defaultShot = await shootElement(
      page,
      measured.snapshot.selector,
      measured.snapshot.box,
      Math.min(4_000, remaining()),
    );
    if (defaultShot) shots.default = defaultShot;

    const client = await context.newCDPSession(page);
    await client.send("DOM.enable");
    await client.send("CSS.enable");
    const pseudoBudget = Math.min(8_000, Math.max(0, remaining() - 4_000));
    const stateStyles =
      pseudoBudget > 500
        ? await capturePseudoStates(page, client, [measured.snapshot], pseudoBudget)
        : {};
    let perState = stateStyles[measured.snapshot.id] ?? {};
    if (Object.keys(perState).length) {
      const baselineNode = await findNodeId(client, measured.snapshot.selector);
      if (baselineNode) {
        const baseline = await readComputedViaCdp(client, baselineNode, STYLE_KEYS);
        perState = diffStatesAgainstBaseline(perState, baseline);
      }
    }

    if (perState.hover && remaining() > 3_000) {
      const nodeId = await findNodeId(client, measured.snapshot.selector);
      if (nodeId) {
        try {
          await client.send("CSS.forcePseudoState", { nodeId, forcedPseudoClasses: ["hover"] });
          await sleep(30);
          const hoverShot = await shootElement(
            page,
            measured.snapshot.selector,
            measured.snapshot.box,
            Math.min(3_000, remaining()),
          );
          if (hoverShot) shots.hover = hoverShot;
        } catch {
          // Hover crop is optional.
        } finally {
          await client.send("CSS.forcePseudoState", { nodeId, forcedPseudoClasses: [] }).catch(() => undefined);
        }
      }
    }

    // Restore the stable selector for consumers (probe attr is session-local).
    measured.snapshot.selector = measured.stableSelector;
    const component = assembleComponent({
      el: measured,
      requestedId: requestedId,
      stateStyles: perState,
    });
    return { component, screenshots: shots };
  } catch (err) {
    if (err instanceof InspectError) throw err;
    if (ssrfViolation) throw new InspectError("ssrf", ssrfViolation);
    const message = err instanceof Error ? err.message : String(err);
    if (options.signal?.aborted || /timeout|aborted|deadline/i.test(message)) {
      throw new InspectError("timeout", message);
    }
    throw new InspectError("internal", message);
  } finally {
    options.signal?.removeEventListener("abort", onAbort);
    if (context) {
      try {
        await context.close();
      } catch {
        // ignore
      }
    }
    if (ownsBrowser) {
      try {
        await browser.close();
      } catch {
        // ignore
      }
    }
  }
}
