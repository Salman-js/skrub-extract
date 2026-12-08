import type { CaptureFailureKind } from "../types.js";

export interface WallDetectionInput {
  title: string | null | undefined;
  /** Visible text only (innerText) — do NOT pass full innerHTML. */
  visibleText: string;
  passwordFieldsInViewport: number;
  interactiveInViewport?: number;
  /** Only visible challenge iframes should be listed. */
  iframeMarkers?: string[];
  httpStatus?: number | null;
  hostname?: string | null;
}

export interface WallDetectionResult {
  kind: Extract<CaptureFailureKind, "bot_protection" | "login_wall">;
  message: string;
}

export const LOW_CONTENT_CHARS = 480;

/** Single strong signal is enough to fail. */
const STRONG_BOT_TITLE = [
  /just a moment/i,
  /attention required/i,
  /access denied/i,
  /\bforbidden\b/i,
  /uh oh!?\s*access denied/i,
  /checking your browser/i,
  /verify you are (?:a )?human/i,
  /are you a (human|robot)/i,
  /cf-browser-verification/i,
  /ddos protection/i,
];

const STRONG_BOT_TEXT = [
  /checking your browser before accessing/i,
  /enable javascript and cookies to continue/i,
  /verify you are (?:a )?human/i,
  /complete the security check/i,
  /why have i been blocked/i,
  /performing security verification/i,
  /access denied/i,
  /don'?t have permission to access/i,
  /do not have permission to access/i,
  /permission to access this page/i,
  /your (?:\w+\s+)?request id\s*:/i,
  /ray id\s*[#:]/i,
];

const STRONG_BOT_IFRAME = [
  "challenges.cloudflare.com",
  "cf-challenge",
  "newassets.hcaptcha.com",
  "google.com/recaptcha",
  "recaptcha/api",
  "geo.captcha-delivery.com",
  "datadome",
  "funcaptcha",
  "arkoselabs",
];

/** Soft signals — need a second independent signal. */
const SOFT_BOT_TITLE = [/security check/i, /captcha/i, /please wait/i, /bot detection/i];
const SOFT_BOT_TEXT = [
  /hcaptcha/i,
  /recaptcha/i,
  /datadome/i,
  /perimeter[\s_-]?x/i,
  /kasada/i,
  /akamai\s*bot/i,
  /cdn-cgi\/challenge/i,
];

const STRONG_LOGIN_TITLE = [
  /sign\s*in\s+to\s+continue/i,
  /log\s*in\s+to\s+(?:continue|access|view)/i,
  /authentication\s+required/i,
  /auth\s+required/i,
];

const STRONG_LOGIN_TEXT = [
  /sign in to continue/i,
  /log in to (?:continue|access|view)/i,
  /please (?:log|sign) in/i,
  /enter your (?:password|credentials)/i,
];

/** Soft login — require second signal (sparse page / password UI). */
const SOFT_LOGIN_TITLE = [/^\s*(log\s*in|sign\s*in|login|welcome back)\s*$/i];
const SOFT_LOGIN_TEXT = [
  /\blog\s*in\b/i,
  /\bsign\s*up\b/i,
  /\bsign\s*in\b/i,
  /create (?:an )?account/i,
  /forgot (?:your )?password/i,
];

function matchesAny(text: string, patterns: RegExp[]): boolean {
  return patterns.some((re) => re.test(text));
}

function countMatches(text: string, patterns: RegExp[]): number {
  return patterns.reduce((n, re) => n + (re.test(text) ? 1 : 0), 0);
}

function hasIframeMarker(markers: string[] | undefined, list: string[]): boolean {
  if (!markers?.length) return false;
  const joined = markers.join(" ").toLowerCase();
  return list.some((m) => joined.includes(m.toLowerCase()));
}

function displayHost(hostname: string | null | undefined): string {
  const h = (hostname ?? "").trim().toLowerCase().replace(/^www\./, "");
  return h || "This site";
}

function isBlockStatus(status: number | null | undefined): boolean {
  return status === 403 || status === 429 || status === 503;
}

function isLowContent(text: string): boolean {
  return text.trim().length < LOW_CONTENT_CHARS;
}

/**
 * Detect bot-protection / login walls from visible signals only.
 * Require two independent signals, or one strong known-challenge signal.
 */
export function detectWall(
  input: WallDetectionInput,
): WallDetectionResult | null {
  const title = input.title ?? "";
  const text = input.visibleText ?? "";
  const lowContent = isLowContent(text);
  const blockStatus = isBlockStatus(input.httpStatus);

  // --- Bot protection ---
  const strongBot =
    matchesAny(title, STRONG_BOT_TITLE) ||
    matchesAny(text, STRONG_BOT_TEXT) ||
    hasIframeMarker(input.iframeMarkers, STRONG_BOT_IFRAME);

  if (strongBot) {
    return {
      kind: "bot_protection",
      message: `${displayHost(input.hostname)} blocked our capture browser`,
    };
  }

  let botSignals = 0;
  if (blockStatus) botSignals += 1;
  if (matchesAny(title, SOFT_BOT_TITLE)) botSignals += 1;
  botSignals += Math.min(1, countMatches(text, SOFT_BOT_TEXT));
  if (hasIframeMarker(input.iframeMarkers, ["hcaptcha.com", "recaptcha", "geetest"])) {
    botSignals += 1;
  }
  if (blockStatus && lowContent) botSignals += 1;
  if (
    blockStatus &&
    matchesAny(title, [/\bforbidden\b/i, /denied/i, /blocked/i, /error/i])
  ) {
    botSignals += 1;
  }

  if (botSignals >= 2) {
    return {
      kind: "bot_protection",
      message: `${displayHost(input.hostname)} blocked our capture browser`,
    };
  }

  // --- Login wall ---
  const passwordCount = input.passwordFieldsInViewport;
  const interactive = input.interactiveInViewport ?? passwordCount;
  const passwordDominates =
    passwordCount >= 1 &&
    (passwordCount >= interactive || text.length < 800);

  const strongLogin =
    matchesAny(title, STRONG_LOGIN_TITLE) ||
    matchesAny(text, STRONG_LOGIN_TEXT) ||
    passwordDominates;

  if (strongLogin) {
    return {
      kind: "login_wall",
      message: `${displayHost(input.hostname)} requires a login to view`,
    };
  }

  let loginSignals = 0;
  if (matchesAny(title, SOFT_LOGIN_TITLE)) loginSignals += 1;
  if (lowContent && matchesAny(text, SOFT_LOGIN_TEXT)) loginSignals += 1;
  if (passwordCount >= 1 && lowContent) loginSignals += 1;
  if (
    lowContent &&
    (input.interactiveInViewport ?? 0) <= 4 &&
    matchesAny(text, [/\blog\s*in\b/i, /\bsign\s*(?:in|up)\b/i])
  ) {
    loginSignals += 1;
  }

  if (loginSignals >= 2) {
    return {
      kind: "login_wall",
      message: `${displayHost(input.hostname)} requires a login to view`,
    };
  }

  return null;
}
