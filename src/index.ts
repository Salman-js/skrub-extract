/**
 * @skrub/extract — Playwright design-token / component capture engine.
 *
 * No Postgres, object storage, or product domains. Font binaries are never
 * downloaded unless you opt in (you own the licenses).
 */

export {
  capturePage,
  assertRedirectSafe,
  awakenLazyContent,
  capturePseudoStates,
  collectPageData,
  readComputedViaCdp,
  resolveBackendNodeId,
  sleep,
  MAX_SCREENSHOT_HEIGHT_PX,
  type CapturePageOptions,
  type CapturePageStage,
  type CollectedPageData,
  type StageTimings,
} from "./capture/page.js";

export {
  inspectElement,
  assembleComponent,
  contentHashId,
  diffStatesAgainstBaseline,
  documentToClient,
  matchTaggedElement,
  parseInspectRequest,
  scoreCandidate,
  scrollTargetForPoint,
  InspectError,
  CHILD_STYLE_KEYS,
  INSPECT_EXTRA_HEADERS,
  INSPECT_LOCALE,
  type InspectExpectation,
  type InspectOptions,
  type InspectRequest,
  type InspectResult,
  type InspectedElement,
  type InspectFailureKind,
} from "./capture/inspect.js";

export {
  extractComponents,
  detectComponentKind,
  defaultName,
  componentContentHash,
  styleVariantHash,
  buildStates,
  type ComponentDetectionInput,
} from "./extract/components.js";

export {
  extractTokens,
  extractBreakpointsFromCss,
  canonicalizeColor,
  isBorderSideInvisible,
  splitCssList,
  type TokenExtractionInput,
} from "./extract/tokens.js";

export {
  parseFontFacesFromCss,
  lookupFontsourceId,
  enrichFontInventory,
  resolveFontFaces,
  DEFAULT_FONT_USER_AGENT,
  type FontFetchOptions,
  type FontInventory,
  type RawFontFace,
  type ResolveFontFacesOptions,
  type ResolvedFontAsset,
} from "./extract/fonts.js";

export { detectWall, LOW_CONTENT_CHARS, type WallDetectionInput, type WallDetectionResult } from "./extract/walls.js";

export { dismissConsentBanners } from "./extract/consent.js";

export {
  assertSafeUrl,
  isBlockedIp,
  SsrfError,
  type SsrfOptions,
} from "./ssrf.js";

export {
  CAPTURE_ACCEPT_LANGUAGE,
  CAPTURE_EXTRA_HEADERS,
  CAPTURE_LOCALE,
} from "./locale.js";

export { BrowserPool } from "./browser.js";

export type {
  BoxRect,
  BreakpointToken,
  CaptureFailure,
  CaptureFailureKind,
  CaptureOutcome,
  CapturePayload,
  CaptureResult,
  CaptureStatus,
  ColorRole,
  ColorToken,
  Component,
  ComponentChild,
  ComponentKind,
  ComponentState,
  ComponentStateName,
  DesignTokens,
  DomElementSnapshot,
  FontFace,
  FontFaceSource,
  InspectorElement,
  MotionToken,
  ScaleToken,
  ShadowToken,
  StyleKey,
  StyleMap,
  TypographyToken,
} from "./types.js";

export { STYLE_KEYS } from "./types.js";
