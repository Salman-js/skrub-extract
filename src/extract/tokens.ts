import type {
  BreakpointToken,
  ColorRole,
  ColorToken,
  DesignTokens,
  MotionToken,
  ScaleToken,
  ShadowToken,
  StyleMap,
  TypographyToken,
} from "../types.js";

export interface TokenExtractionInput {
  styles: StyleMap[];
  /** Raw stylesheet CSS text (for breakpoint discovery). */
  stylesheets?: string[];
}

const TRANSPARENT = new Set([
  "transparent",
  "rgba(0, 0, 0, 0)",
  "rgba(0,0,0,0)",
  "hsla(0, 0%, 0%, 0)",
  "hsla(0,0%,0%,0)",
]);

const NONE_LIKE = new Set(["none", "normal", "0px", "0", "auto", "initial", "inherit", "unset"]);

const COLOR_PROPS: Array<{ key: string; role: ColorRole }> = [
  { key: "color", role: "text" },
  { key: "backgroundColor", role: "background" },
  { key: "fill", role: "fill" },
  { key: "stroke", role: "fill" },
];

/** Border/outline colors only count when the matching side is actually painted. */
const BORDER_COLOR_SIDES: Array<{
  color: string;
  width: string;
  style: string;
}> = [
  { color: "borderTopColor", width: "borderTopWidth", style: "borderTopStyle" },
  {
    color: "borderRightColor",
    width: "borderRightWidth",
    style: "borderRightStyle",
  },
  {
    color: "borderBottomColor",
    width: "borderBottomWidth",
    style: "borderBottomStyle",
  },
  {
    color: "borderLeftColor",
    width: "borderLeftWidth",
    style: "borderLeftStyle",
  },
  { color: "outlineColor", width: "outlineWidth", style: "outlineStyle" },
];

/** True when width is 0 or style is none/hidden (when those values are known). */
export function isBorderSideInvisible(
  width: string | undefined,
  style: string | undefined,
): boolean {
  const s = (style ?? "").trim().toLowerCase();
  if (s === "none" || s === "hidden") return true;
  const w = (width ?? "").trim().toLowerCase();
  if (w && (w === "none" || /^-?0*\.?0*(px|em|rem|%)?$/.test(w))) return true;
  return false;
}

const SPACING_KEYS = [
  "paddingTop",
  "paddingRight",
  "paddingBottom",
  "paddingLeft",
  "marginTop",
  "marginRight",
  "marginBottom",
  "marginLeft",
  "gap",
  "rowGap",
  "columnGap",
];

const RADIUS_KEYS = [
  "borderTopLeftRadius",
  "borderTopRightRadius",
  "borderBottomRightRadius",
  "borderBottomLeftRadius",
];

function clamp01(n: number): number {
  if (Number.isNaN(n) || !Number.isFinite(n)) return 0;
  return Math.min(1, Math.max(0, n));
}

function channelToHex(n: number): string {
  return Math.round(clamp01(n / 255) * 255)
    .toString(16)
    .padStart(2, "0");
}

/** Canonicalize color strings to #rrggbb / #rrggbbaa / rgba(). */
export function canonicalizeColor(raw: string): string | null {
  const value = raw.trim().toLowerCase();
  if (!value || TRANSPARENT.has(value) || value === "currentcolor") {
    return null;
  }

  if (/^#([0-9a-f]{3}|[0-9a-f]{4}|[0-9a-f]{6}|[0-9a-f]{8})$/i.test(value)) {
    if (value.length === 4) {
      const r = value[1]!;
      const g = value[2]!;
      const b = value[3]!;
      return `#${r}${r}${g}${g}${b}${b}`;
    }
    if (value.length === 5) {
      const r = value[1]!;
      const g = value[2]!;
      const b = value[3]!;
      const a = value[4]!;
      return `#${r}${r}${g}${g}${b}${b}${a}${a}`;
    }
    return value;
  }

  const rgb = value.match(
    /^rgba?\(\s*([.\d]+)\s*,\s*([.\d]+)\s*,\s*([.\d]+)(?:\s*,\s*([.\d]+))?\s*\)$/,
  );
  if (rgb) {
    const r = Number(rgb[1]);
    const g = Number(rgb[2]);
    const b = Number(rgb[3]);
    const a = rgb[4] === undefined ? 1 : Number(rgb[4]);
    if ([r, g, b, a].some((n) => Number.isNaN(n))) return null;
    if (a <= 0) return null;
    if (a >= 1) return `#${channelToHex(r)}${channelToHex(g)}${channelToHex(b)}`;
    const aa = Math.round(clamp01(a) * 255)
      .toString(16)
      .padStart(2, "0");
    return `#${channelToHex(r)}${channelToHex(g)}${channelToHex(b)}${aa}`;
  }

  // Modern rgb(r g b / a)
  const modern = value.match(
    /^rgba?\(\s*([.\d]+)\s+([.\d]+)\s+([.\d]+)(?:\s*\/\s*([.\d%]+))?\s*\)$/,
  );
  if (modern) {
    const r = Number(modern[1]);
    const g = Number(modern[2]);
    const b = Number(modern[3]);
    let a = 1;
    if (modern[4] !== undefined) {
      a = modern[4].endsWith("%")
        ? Number(modern[4].slice(0, -1)) / 100
        : Number(modern[4]);
    }
    if ([r, g, b, a].some((n) => Number.isNaN(n))) return null;
    if (a <= 0) return null;
    if (a >= 1) return `#${channelToHex(r)}${channelToHex(g)}${channelToHex(b)}`;
    const aa = Math.round(clamp01(a) * 255)
      .toString(16)
      .padStart(2, "0");
    return `#${channelToHex(r)}${channelToHex(g)}${channelToHex(b)}${aa}`;
  }

  return value;
}

function extractShadowColors(shadow: string): string[] {
  const colors: string[] = [];
  const re =
    /(rgba?\([^)]+\)|hsla?\([^)]+\)|#[0-9a-f]{3,8})/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(shadow))) {
    const c = canonicalizeColor(m[1]!);
    if (c) colors.push(c);
  }
  return colors;
}

function bumpCount(map: Map<string, number>, key: string, by = 1): void {
  if (!key) return;
  map.set(key, (map.get(key) ?? 0) + by);
}

function isUselessLength(value: string | undefined): boolean {
  if (!value) return true;
  const v = value.trim().toLowerCase();
  return NONE_LIKE.has(v) || v === "0px" || v === "0%";
}

function normalizeLength(value: string): string | null {
  const v = value.trim();
  if (isUselessLength(v)) return null;
  // Collapse 12.0px → 12px
  const m = v.match(/^(-?\d+(?:\.\d+)?)(px|rem|em|%|vh|vw)$/i);
  if (m) {
    const num = Number(m[1]);
    if (!Number.isFinite(num)) return null;
    const rounded = Number.isInteger(num) ? String(num) : num.toFixed(2).replace(/\.?0+$/, "");
    return `${rounded}${m[2]!.toLowerCase()}`;
  }
  return v;
}

function primaryFontFamily(raw: string | undefined): string | null {
  if (!raw) return null;
  const first = raw.split(",")[0]?.trim().replace(/^["']|["']$/g, "");
  if (!first || first.toLowerCase() === "inherit") return null;
  return first;
}

/** Split a CSS comma list without breaking inside parentheses or quotes. */
export function splitCssList(value: string | undefined): string[] {
  const out: string[] = [];
  if (!value) return out;
  let depth = 0;
  let quote: string | null = null;
  let cur = "";
  for (const ch of value) {
    if (quote) {
      cur += ch;
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      cur += ch;
    } else if (ch === "(") {
      depth++;
      cur += ch;
    } else if (ch === ")") {
      depth = Math.max(0, depth - 1);
      cur += ch;
    } else if (ch === "," && depth === 0) {
      const t = cur.trim();
      if (t) out.push(t);
      cur = "";
    } else {
      cur += ch;
    }
  }
  const last = cur.trim();
  if (last) out.push(last);
  return out;
}

function parseTransitionList(
  duration: string | undefined,
  timing: string | undefined,
  delay: string | undefined,
): Array<{ property: MotionToken["property"]; value: string }> {
  const out: Array<{ property: MotionToken["property"]; value: string }> = [];
  const durations = splitCssList(duration);
  const timings = splitCssList(timing);
  const delays = splitCssList(delay);

  for (const d of durations) {
    if (!isUselessLength(d) && d !== "0s" && d !== "0ms") {
      out.push({ property: "duration", value: d });
    }
  }
  for (const t of timings) {
    if (t && t !== "initial" && t !== "inherit" && t !== "unset") {
      out.push({ property: "timingFunction", value: t });
    }
  }
  for (const d of delays) {
    if (d && d !== "0s" && d !== "0ms" && !isUselessLength(d)) {
      out.push({ property: "delay", value: d });
    }
  }
  return out;
}

function scaleFromMap(map: Map<string, number>): ScaleToken[] {
  return [...map.entries()]
    .map(([value, count]) => ({ value, count }))
    .sort((a, b) => b.count - a.count || a.value.localeCompare(b.value));
}

const MEDIA_QUERY_RE = /@media[^{]*?\((?:min|max)-width\s*:\s*([^)]+)\)/gi;
const CONTAINER_QUERY_RE =
  /@container[^{]*?\((?:min|max)-width\s*:\s*([^)]+)\)/gi;

/** Extract breakpoints from stylesheet text. */
export function extractBreakpointsFromCss(cssTexts: string[]): BreakpointToken[] {
  const seen = new Map<string, BreakpointToken>();

  for (const css of cssTexts) {
    let m: RegExpExecArray | null;
    MEDIA_QUERY_RE.lastIndex = 0;
    while ((m = MEDIA_QUERY_RE.exec(css))) {
      const value = normalizeLength(m[1]!.trim());
      if (!value) continue;
      const key = `media:${value}`;
      if (!seen.has(key)) {
        seen.set(key, { value, source: "media_query" });
      }
    }
    CONTAINER_QUERY_RE.lastIndex = 0;
    while ((m = CONTAINER_QUERY_RE.exec(css))) {
      const value = normalizeLength(m[1]!.trim());
      if (!value) continue;
      const key = `container:${value}`;
      if (!seen.has(key)) {
        seen.set(key, { value, source: "container" });
      }
    }
  }

  return [...seen.values()].sort((a, b) => a.value.localeCompare(b.value));
}

/**
 * Extract design tokens from computed style samples (and optional stylesheets).
 */
export function extractTokens(input: TokenExtractionInput): DesignTokens {
  const styles = input.styles;
  const colorCounts = new Map<string, number>();
  const colorRoles = new Map<string, Set<ColorRole>>();
  const typographyCounts = new Map<string, { token: Omit<TypographyToken, "count">; count: number }>();
  const fontSet = new Map<string, number>();
  const spacing = new Map<string, number>();
  const radii = new Map<string, number>();
  const shadows = new Map<string, number>();
  const borders = new Map<string, number>();
  const motion = new Map<string, { property: MotionToken["property"]; value: string; count: number }>();

  for (const style of styles) {
    for (const { key, role } of COLOR_PROPS) {
      const raw = style[key];
      if (!raw) continue;
      const color = canonicalizeColor(raw);
      if (!color) continue;
      bumpCount(colorCounts, color);
      const roles = colorRoles.get(color) ?? new Set<ColorRole>();
      roles.add(role);
      colorRoles.set(color, roles);
    }

    for (const side of BORDER_COLOR_SIDES) {
      const raw = style[side.color];
      if (!raw) continue;
      if (isBorderSideInvisible(style[side.width], style[side.style])) continue;
      const color = canonicalizeColor(raw);
      if (!color) continue;
      bumpCount(colorCounts, color);
      const roles = colorRoles.get(color) ?? new Set<ColorRole>();
      roles.add("border");
      colorRoles.set(color, roles);
    }

    for (const shadowKey of ["boxShadow", "textShadow"] as const) {
      const raw = style[shadowKey];
      if (!raw || raw === "none") continue;
      bumpCount(shadows, raw);
      for (const c of extractShadowColors(raw)) {
        bumpCount(colorCounts, c);
        const roles = colorRoles.get(c) ?? new Set<ColorRole>();
        roles.add("shadow");
        colorRoles.set(c, roles);
      }
    }

    // Gradients may embed colors in backgroundImage
    const bgImage = style.backgroundImage;
    if (bgImage && bgImage !== "none") {
      for (const c of extractShadowColors(bgImage)) {
        bumpCount(colorCounts, c);
        const roles = colorRoles.get(c) ?? new Set<ColorRole>();
        roles.add("background");
        colorRoles.set(c, roles);
      }
    }

    const fontFamily = primaryFontFamily(style.fontFamily);
    if (fontFamily) bumpCount(fontSet, fontFamily);

    const fontSize = style.fontSize;
    const fontWeight = style.fontWeight;
    if (fontFamily && fontSize && fontWeight) {
      const typoKey = [
        fontFamily,
        fontSize,
        fontWeight,
        style.lineHeight ?? "normal",
        style.letterSpacing ?? "normal",
      ].join("|");
      const existing = typographyCounts.get(typoKey);
      if (existing) {
        existing.count += 1;
      } else {
        typographyCounts.set(typoKey, {
          count: 1,
          token: {
            fontFamily,
            fontSize,
            fontWeight,
            lineHeight: style.lineHeight ?? "normal",
            letterSpacing: style.letterSpacing ?? "normal",
          },
        });
      }
    }

    for (const key of SPACING_KEYS) {
      const n = normalizeLength(style[key] ?? "");
      if (n) bumpCount(spacing, n);
    }
    for (const key of RADIUS_KEYS) {
      const n = normalizeLength(style[key] ?? "");
      if (n) bumpCount(radii, n);
    }
    // Only count border widths that are actually painted. Computed style reports
    // the CSS initial width "medium" (3px) even when border-style is none/hidden.
    const sideStyles = [
      {
        width: style.borderTopWidth,
        style: style.borderTopStyle,
      },
      {
        width: style.borderRightWidth,
        style: style.borderRightStyle,
      },
      {
        width: style.borderBottomWidth,
        style: style.borderBottomStyle,
      },
      {
        width: style.borderLeftWidth,
        style: style.borderLeftStyle,
      },
    ];
    for (const side of sideStyles) {
      const borderStyle = (side.style ?? "").trim().toLowerCase();
      if (!borderStyle || borderStyle === "none" || borderStyle === "hidden") {
        continue;
      }
      const n = normalizeLength(side.width ?? "");
      if (!n || n === "0" || n === "0px") continue;
      bumpCount(borders, n);
    }
    const outlineStyle = (style.outlineStyle ?? "").trim().toLowerCase();
    if (outlineStyle && outlineStyle !== "none" && outlineStyle !== "hidden") {
      const n = normalizeLength(style.outlineWidth ?? "");
      if (n && n !== "0" && n !== "0px") bumpCount(borders, n);
    }

    for (const item of parseTransitionList(
      style.transitionDuration,
      style.transitionTimingFunction,
      style.transitionDelay,
    )) {
      const key = `${item.property}|${item.value}`;
      const existing = motion.get(key);
      if (existing) existing.count += 1;
      else motion.set(key, { ...item, count: 1 });
    }
    for (const item of parseTransitionList(
      style.animationDuration,
      style.animationTimingFunction,
      style.animationDelay,
    )) {
      const key = `${item.property}|${item.value}`;
      const existing = motion.get(key);
      if (existing) existing.count += 1;
      else motion.set(key, { ...item, count: 1 });
    }
  }

  const totalColorMentions = [...colorCounts.values()].reduce((a, b) => a + b, 0) || 1;

  const colors: ColorToken[] = [...colorCounts.entries()]
    .map(([value, count]) => ({
      value,
      count,
      usageShare: Number((count / totalColorMentions).toFixed(4)),
      roles: [...(colorRoles.get(value) ?? new Set<ColorRole>(["other"]))].sort(),
    }))
    .sort((a, b) => b.count - a.count || a.value.localeCompare(b.value));

  const typography: TypographyToken[] = [...typographyCounts.values()]
    .map(({ token, count }) => ({ ...token, count }))
    .sort((a, b) => b.count - a.count || a.fontSize.localeCompare(b.fontSize));

  const fonts = [...fontSet.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .map(([name]) => name);

  const motionTokens: MotionToken[] = [...motion.values()].sort(
    (a, b) =>
      b.count - a.count ||
      a.property.localeCompare(b.property) ||
      a.value.localeCompare(b.value),
  );

  const shadowTokens: ShadowToken[] = scaleFromMap(shadows).map(({ value, count }) => ({
    value,
    count,
  }));

  return {
    colors,
    typography,
    spacing: scaleFromMap(spacing),
    radii: scaleFromMap(radii),
    shadows: shadowTokens,
    borders: scaleFromMap(borders),
    motion: motionTokens,
    breakpoints: extractBreakpointsFromCss(input.stylesheets ?? []),
    fonts,
  };
}
