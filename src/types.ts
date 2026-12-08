/** Types aligned with packages/api-spec/openapi.yaml CaptureResult shapes. */

export type CaptureStatus =
  | "queued"
  | "running"
  | "succeeded"
  | "failed"
  | "expired";

export type CaptureFailureKind =
  | "ssrf"
  | "bot_protection"
  | "login_wall"
  | "timeout"
  | "navigation"
  | "internal"
  | "rate_limited";

export type ColorRole =
  | "background"
  | "text"
  | "border"
  | "fill"
  | "shadow"
  | "other";

export interface ColorToken {
  value: string;
  usageShare: number;
  count: number;
  roles?: ColorRole[];
}

export interface TypographyToken {
  fontFamily: string;
  fontSize: string;
  fontWeight: string;
  lineHeight: string;
  letterSpacing: string;
  count: number;
}

export interface ScaleToken {
  value: string;
  count: number;
}

export interface ShadowToken {
  value: string;
  count: number;
}

export interface MotionToken {
  property: "duration" | "timingFunction" | "delay";
  value: string;
  count: number;
}

export interface BreakpointToken {
  value: string;
  source: "media_query" | "container" | "inferred";
}

export interface DesignTokens {
  colors: ColorToken[];
  typography: TypographyToken[];
  spacing: ScaleToken[];
  radii: ScaleToken[];
  shadows: ShadowToken[];
  borders: ScaleToken[];
  motion: MotionToken[];
  breakpoints: BreakpointToken[];
  fonts: string[];
}

export type ComponentKind =
  | "button"
  | "input"
  | "textarea"
  | "select"
  | "card"
  | "link"
  | "badge"
  | "nav_item"
  | "checkbox"
  | "radio"
  | "heading"
  | "custom";

export type ComponentStateName =
  | "default"
  | "hover"
  | "focus"
  | "focus_visible"
  | "active"
  | "disabled";

/** Computed CSS property map (camelCase keys). */
export type StyleMap = Record<string, string>;

export interface BoxRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface ComponentState {
  name: ComponentStateName;
  styles: StyleMap;
  screenshotUrl?: string | null;
}

/** Descendant summary for on-demand inspected components. */
export interface ComponentChild {
  tagName: string;
  textSample?: string | null;
  className?: string | null;
  /** Offset/size relative to the picked element's top-left, CSS px. */
  box: BoxRect;
  /** Key styles only (typography, color, surface, spacing). */
  styles: StyleMap;
}

export interface Component {
  id: string;
  /** Stable sha1 of kind|tag|class|styleVariantHash|textSample (prefix cmp_). */
  contentHash?: string;
  kind: ComponentKind;
  name: string;
  tagName: string;
  selector?: string | null;
  /** Id of canonical cluster member if this is a near-duplicate. */
  variantOf?: string | null;
  states: ComponentState[];
  box: BoxRect;
  htmlSnippet: string;
  className?: string | null;
  textSample?: string | null;
  picked?: boolean;
  /** Present on components produced by the on-demand inspector. */
  children?: ComponentChild[];
}

export interface InspectorElement {
  id: string;
  tagName: string;
  box: BoxRect;
  role?: string | null;
  className?: string | null;
  textSample?: string | null;
  depth?: number;
  /** Computed styles for pick enrichment when not a clustered component. */
  styles?: StyleMap;
  htmlSnippet?: string | null;
  screenshotUrl?: string | null;
}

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

export interface CaptureResult {
  captureId: string;
  tokens: DesignTokens;
  components: Component[];
  inspector: InspectorElement[];
  viewport: { width: number; height: number };
  /** Full document scroll size used for inspector coordinates. */
  pageSize?: { width: number; height: number };
  /** Pixel size of the stored screenshot (may be height-capped). */
  screenshotSize?: { width: number; height: number };
  screenshotUrl?: string | null;
  pageTitle?: string | null;
  /** Web fonts used or declared on the page (for faithful previews). */
  fontFaces?: FontFace[];
  /** Per-stage durations in ms (opening_page, reading_styles, …, total). */
  stageTimings?: Record<string, number>;
  /** True when capture returned tokens-only / partial due to time budget. */
  degraded?: boolean;
}

/** Internal capture job payload before persistence / upload. */
export interface CapturePayload {
  finalUrl: string;
  pageTitle: string | null;
  tokens: DesignTokens;
  components: Component[];
  inspector: InspectorElement[];
  viewport: { width: number; height: number };
  pageSize: { width: number; height: number };
  screenshotSize: { width: number; height: number };
  screenshot: Buffer;
  screenshotContentType: string;
  /** Optional per-element crops keyed by element id (JPEG buffers). */
  elementShots?: Record<string, Buffer>;
  /** Resolved font faces; stored faces carry buffers until uploaded. */
  fontAssets?: Array<{
    face: FontFace;
    buffer?: Buffer;
    contentType?: string;
    keyExt?: string;
  }>;
  /** Per-stage durations in ms. */
  stageTimings?: Record<string, number>;
  /** True when late stages were skipped due to time budget. */
  degraded?: boolean;
}

export interface CaptureFailure {
  kind: CaptureFailureKind;
  message: string;
}

export type CaptureOutcome =
  | { ok: true; payload: CapturePayload }
  | { ok: false; failure: CaptureFailure };

export interface DomElementSnapshot {
  id: string;
  tagName: string;
  role: string | null;
  className: string | null;
  idAttr: string | null;
  type: string | null;
  nameAttr: string | null;
  href: string | null;
  textSample: string | null;
  htmlSnippet: string;
  depth: number;
  box: BoxRect;
  styles: StyleMap;
  disabled: boolean;
  visible: boolean;
  selector: string;
  /** Backend node id when available for CDP. */
  backendNodeId?: number;
}


/** Style properties collected from getComputedStyle / CDP. */
export const STYLE_KEYS = [
  "color",
  "backgroundColor",
  "backgroundImage",
  "borderTopColor",
  "borderRightColor",
  "borderBottomColor",
  "borderLeftColor",
  "borderTopWidth",
  "borderRightWidth",
  "borderBottomWidth",
  "borderLeftWidth",
  "borderTopStyle",
  "borderRightStyle",
  "borderBottomStyle",
  "borderLeftStyle",
  "borderTopLeftRadius",
  "borderTopRightRadius",
  "borderBottomRightRadius",
  "borderBottomLeftRadius",
  "boxShadow",
  "textShadow",
  "fontFamily",
  "fontSize",
  "fontWeight",
  "fontStyle",
  "lineHeight",
  "letterSpacing",
  "textTransform",
  "textDecorationLine",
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
  "opacity",
  "transform",
  "transitionDuration",
  "transitionTimingFunction",
  "transitionDelay",
  "transitionProperty",
  "animationDuration",
  "animationTimingFunction",
  "animationDelay",
  "animationName",
  "outlineColor",
  "outlineWidth",
  "outlineStyle",
  "outlineOffset",
  "display",
  "position",
  "width",
  "height",
  "minWidth",
  "minHeight",
  "maxWidth",
  "maxHeight",
  "overflow",
  "overflowX",
  "overflowY",
  "cursor",
  "zIndex",
  "boxSizing",
  "whiteSpace",
  "textAlign",
  "verticalAlign",
  "flexDirection",
  "flexWrap",
  "justifyContent",
  "alignItems",
  "alignContent",
  "alignSelf",
  "flexGrow",
  "flexShrink",
  "flexBasis",
  "order",
  "gridTemplateColumns",
  "gridTemplateRows",
  "gridColumn",
  "gridRow",
  "placeItems",
  "placeContent",
  "objectFit",
  "objectPosition",
  "backgroundSize",
  "backgroundPosition",
  "backgroundRepeat",
  "visibility",
  "pointerEvents",
] as const;

export type StyleKey = (typeof STYLE_KEYS)[number];
