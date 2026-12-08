import {
  chromium,
  type Browser,
  type CDPSession,
  type Page,
  type Response,
} from "playwright";
import { extractComponents } from "../extract/components.js";
import {
  DEFAULT_FONT_USER_AGENT,
  enrichFontInventory,
  parseFontFacesFromCss,
  resolveFontFaces,
  type FontInventory,
  type ResolveFontFacesOptions,
} from "../extract/fonts.js";
import { dismissConsentBanners } from "../extract/consent.js";
import { extractTokens } from "../extract/tokens.js";
import { detectWall } from "../extract/walls.js";
import {
  CAPTURE_EXTRA_HEADERS,
  CAPTURE_LOCALE,
} from "../locale.js";
import { assertSafeUrl, SsrfError, type SsrfOptions } from "../ssrf.js";
import {
  STYLE_KEYS,
  type CaptureOutcome,
  type CapturePayload,
  type ComponentStateName,
  type DomElementSnapshot,
  type StyleMap,
} from "../types.js";

export type CapturePageStage =
  | "opening_page"
  | "reading_styles"
  | "screenshots"
  | "extracting";

export type StageTimings = Partial<Record<CapturePageStage | "total", number>>;

export interface CapturePageOptions {
  url: string;
  settleMs?: number;
  navTimeoutMs?: number;
  /** Hard deadline for the whole capture (Date.now() ms). */
  deadlineMs?: number;
  /** AbortSignal cancels in-flight Playwright work and closes the context. */
  signal?: AbortSignal;
  viewport?: { width: number; height: number };
  /** Prefer tall clipped screenshot when true (default). Height is capped. */
  fullPageScreenshot?: boolean;
  /** Max component clusters to force-pseudo for state capture. */
  maxPseudoCandidates?: number;
  browser?: Browser;
  /** Best-effort progress hook for the capture worker. */
  onStage?: (stage: CapturePageStage) => void | Promise<void>;
  /** SSRF policy (fixtures / CLI). */
  ssrf?: SsrfOptions;
  /**
   * Download unknown font binaries (default false). Caller owns font licenses.
   * Prefer Google/Fontsource URL references when false.
   */
  downloadFonts?: boolean;
  /** User-Agent for font/stylesheet fetches. */
  fontUserAgent?: string;
  /** Injectable font file download when downloadFonts is true. */
  onFontFile?: ResolveFontFacesOptions["onFontFile"];
}

const DEFAULT_VIEWPORT = { width: 1280, height: 800 };

/** Cap screenshot height (CSS px). Prefer clipped captures over huge viewports. */
export const MAX_SCREENSHOT_HEIGHT_PX = 4_500;

const STAGE_BUDGET_MS: Record<CapturePageStage, number> = {
  opening_page: 45_000,
  reading_styles: 35_000,
  screenshots: 25_000,
  extracting: 40_000,
};
/** Cap overlay / inspector boxes (click-to-pick). */
const MAX_ELEMENTS = 1_500;
const MAX_PREVIEW_HTML = 6_000;
const MAX_PREVIEW_DEPTH = 5;
const MAX_RICH_PREVIEWS = 80;
const MAX_ELEMENT_SHOTS = 8;

/** Lean style set for descendant preview HTML (keeps budget for real text/SVG). */
const PREVIEW_STYLE_KEYS = [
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
  "gap",
  "opacity",
  "display",
  "width",
  "height",
  "minWidth",
  "minHeight",
  "maxWidth",
  "boxSizing",
  "whiteSpace",
  "textAlign",
  "flexDirection",
  "justifyContent",
  "alignItems",
  "flexGrow",
  "flexShrink",
  "overflow",
  "visibility",
] as const;

const PSEUDO_MAP: Array<{ name: ComponentStateName; cdp: string }> = [
  { name: "hover", cdp: "hover" },
  { name: "focus", cdp: "focus" },
  { name: "focus_visible", cdp: "focus-visible" },
  { name: "active", cdp: "active" },
];

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export type CollectedPageData = {
  title: string;
  visibleText: string;
  bodyHtml: string;
  passwordFieldsInViewport: number;
  interactiveInViewport: number;
  iframeMarkers: string[];
  stylesheets: string[];
  elements: DomElementSnapshot[];
  pageSize: { width: number; height: number };
  fontMeta: {
    stylesheetUrls: string[];
    usedFamilies: string[];
    documentFonts: FontInventory["documentFonts"];
  };
};

export async function collectPageData(page: Page): Promise<CollectedPageData> {
  const styleKeys = [...STYLE_KEYS];
  return page.evaluate(
    ({
      keys,
      previewKeys,
      maxElements,
      maxPreviewHtml,
      maxPreviewDepth,
      maxRichPreviews,
    }) => {
      // tsx/esbuild may inject __name() into serialized fns; stub it for the browser.
      const g = globalThis as typeof globalThis & {
        __name?: (fn: unknown) => unknown;
      };
      if (typeof g.__name !== "function") {
        g.__name = (fn) => fn;
      }

      const vw = window.innerWidth;
      const vh = window.innerHeight;

      function isRenderable(el: Element): boolean {
        const style = window.getComputedStyle(el);
        if (style.display === "none" || style.visibility === "hidden") return false;
        const opacity = Number(style.opacity);
        // Keep scroll-reveal elements that are still at opacity 0 but animating/transformed.
        if (
          opacity === 0 &&
          style.transform === "none" &&
          (style.animationName === "none" || !style.animationName) &&
          (style.transitionProperty === "none" || !style.transitionProperty || style.transitionProperty === "all" && style.transitionDuration === "0s")
        ) {
          // Truly invisible and static — skip. If transition/animation likely, keep.
          const hasMotion =
            (style.transitionDuration && style.transitionDuration !== "0s") ||
            (style.animationDuration && style.animationDuration !== "0s");
          if (!hasMotion) return false;
        }
        const rect = el.getBoundingClientRect();
        if (rect.width < 1 || rect.height < 1) return false;
        return true;
      }

      function isInFirstViewport(el: Element): boolean {
        const rect = el.getBoundingClientRect();
        if (rect.bottom < -20 || rect.top > vh + 20) return false;
        if (rect.right < -20 || rect.left > vw + 20) return false;
        return true;
      }

      function shortText(el: Element): string | null {
        const text = (el.textContent ?? "").replace(/\s+/g, " ").trim();
        if (!text) return null;
        return text.slice(0, 120);
      }

      function cssEscapeIdent(value: string): string {
        if (typeof CSS !== "undefined" && typeof CSS.escape === "function") {
          return CSS.escape(value);
        }
        return value.replace(/[^a-zA-Z0-9_-]/g, (ch) => `\\${ch}`);
      }

      function buildSelector(el: Element): string {
        if (el.id) return `#${cssEscapeIdent(el.id)}`;
        const parts: string[] = [];
        let cur: Element | null = el;
        let depth = 0;
        while (cur && cur.nodeType === 1 && depth < 5) {
          const tag = cur.tagName.toLowerCase();
          let part = tag;
          const parent: Element | null = cur.parentElement;
          if (parent) {
            const siblings = Array.from(parent.children).filter(
              (c) => (c as Element).tagName === cur!.tagName,
            );
            if (siblings.length > 1) {
              const idx = siblings.indexOf(cur) + 1;
              part += `:nth-of-type(${idx})`;
            }
          }
          parts.unshift(part);
          cur = parent;
          depth += 1;
          if (cur?.id) {
            parts.unshift(`#${cssEscapeIdent(cur.id)}`);
            break;
          }
        }
        return parts.join(" > ");
      }

      function readStyles(
        el: Element,
        keyList: string[] = keys,
      ): Record<string, string> {
        const computed = window.getComputedStyle(el);
        const out: Record<string, string> = {};
        for (const key of keyList) {
          const cssKey = key.replace(/[A-Z]/g, (m) => `-${m.toLowerCase()}`);
          const val =
            (computed as unknown as Record<string, string>)[key] ??
            computed.getPropertyValue(cssKey);
          if (val) out[key] = val;
        }
        return out;
      }

      function stylesToInline(styles: Record<string, string>): string {
        const SKIP_VAL = new Set([
          "normal",
          "none",
          "auto",
          "static",
          "visible",
          "0s",
          "0px",
          "ease",
          "rgba(0, 0, 0, 0)",
          "transparent",
        ]);
        return Object.entries(styles)
          .map(([k, v]) => {
            const css = k.replace(/[A-Z]/g, (m) => `-${m.toLowerCase()}`);
            // Drop absolute positioning so previews don't fly off-canvas.
            if (css === "position" && (v === "fixed" || v === "absolute" || v === "sticky")) {
              return "position:relative";
            }
            if (
              css === "inset" ||
              css === "top" ||
              css === "right" ||
              css === "bottom" ||
              css === "left"
            ) {
              return "";
            }
            if (css === "transform" && v && v !== "none") {
              return "";
            }
            // Skip noisy defaults to keep HTML budget for text/SVG children.
            if (SKIP_VAL.has(v)) return "";
            if (css.startsWith("animation") || css.startsWith("transition")) return "";
            if (css.startsWith("outline") && v !== "auto") return "";
            return `${css}:${v}`;
          })
          .filter(Boolean)
          .join(";");
      }

      const VOID = new Set([
        "area",
        "base",
        "br",
        "col",
        "embed",
        "hr",
        "img",
        "input",
        "link",
        "meta",
        "param",
        "source",
        "track",
        "wbr",
      ]);
      const SKIP = new Set(["script", "style", "noscript", "template", "iframe"]);

      function serializePreview(
        root: Element,
        budget: number,
        maxDepth: number,
      ): string {
        let used = 0;

        function walk(node: Node, depth: number): string {
          if (used >= budget) return "";
          if (node.nodeType === Node.TEXT_NODE) {
            const t = node.textContent ?? "";
            if (!t) return "";
            used += t.length;
            return t
              .replace(/&/g, "&amp;")
              .replace(/</g, "&lt;")
              .replace(/>/g, "&gt;");
          }
          if (node.nodeType !== Node.ELEMENT_NODE) return "";
          if (depth > maxDepth) {
            // Collapse deep trees to text so labels still show.
            const t = ((node as Element).textContent ?? "")
              .replace(/\s+/g, " ")
              .trim()
              .slice(0, 80);
            if (!t) return "";
            used += t.length;
            return t
              .replace(/&/g, "&amp;")
              .replace(/</g, "&lt;")
              .replace(/>/g, "&gt;");
          }
          const el = node as Element;
          const tag = el.tagName.toLowerCase();
          if (SKIP.has(tag)) return "";

          // Root uses full token styles; descendants use the lean preview set.
          // When budget is tight, skip descendant styles so text still fits.
          const remaining = budget - used;
          const styles =
            depth === 0
              ? readStyles(el, keys)
              : remaining > 800
                ? readStyles(el, previewKeys)
                : {};
          const styleAttr = stylesToInline(styles);
          const attrs: string[] = [];
          if (styleAttr && (depth === 0 || remaining > 400)) {
            attrs.push(`style="${styleAttr.replace(/"/g, "&quot;")}"`);
          }

          if (tag === "img") {
            const w = el.getAttribute("width");
            const h = el.getAttribute("height");
            const alt = el.getAttribute("alt") ?? "";
            if (w) attrs.push(`width="${w}"`);
            if (h) attrs.push(`height="${h}"`);
            attrs.push(`alt="${alt.replace(/"/g, "&quot;")}"`);
            attrs.push(
              `src="data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw=="`,
            );
          }
          if (tag === "a") {
            attrs.push(`href="#"`);
          }
          if (tag === "svg") {
            const w = el.getAttribute("width");
            const h = el.getAttribute("height");
            const viewBox = el.getAttribute("viewBox");
            const fill = el.getAttribute("fill");
            const ariaHidden = el.getAttribute("aria-hidden");
            if (w) attrs.push(`width="${w}"`);
            if (h) attrs.push(`height="${h}"`);
            if (viewBox) attrs.push(`viewBox="${viewBox.replace(/"/g, "&quot;")}"`);
            if (fill) attrs.push(`fill="${fill.replace(/"/g, "&quot;")}"`);
            if (ariaHidden) attrs.push(`aria-hidden="${ariaHidden}"`);
            attrs.push(`xmlns="http://www.w3.org/2000/svg"`);
          }
          if (
            tag === "path" ||
            tag === "circle" ||
            tag === "rect" ||
            tag === "line" ||
            tag === "polyline" ||
            tag === "polygon"
          ) {
            for (const name of [
              "d",
              "fill",
              "stroke",
              "stroke-width",
              "stroke-linecap",
              "stroke-linejoin",
              "cx",
              "cy",
              "r",
              "x",
              "y",
              "width",
              "height",
              "points",
              "x1",
              "y1",
              "x2",
              "y2",
            ]) {
              const val = el.getAttribute(name);
              if (val) attrs.push(`${name}="${val.replace(/"/g, "&quot;")}"`);
            }
          }
          if (tag === "input" || tag === "textarea" || tag === "button") {
            const type = el.getAttribute("type");
            const placeholder = el.getAttribute("placeholder");
            const value = (el as HTMLInputElement).value;
            if (type) attrs.push(`type="${type}"`);
            if (placeholder) {
              attrs.push(`placeholder="${placeholder.replace(/"/g, "&quot;")}"`);
            }
            if (value && tag === "input") {
              attrs.push(`value="${value.replace(/"/g, "&quot;")}"`);
            }
          }

          const open = `<${tag}${attrs.length ? " " + attrs.join(" ") : ""}>`;
          used += open.length;
          if (VOID.has(tag)) return open;

          let inner = "";
          for (const child of Array.from(el.childNodes)) {
            if (used >= budget) break;
            inner += walk(child, depth + 1);
          }
          const close = `</${tag}>`;
          used += close.length;
          return open + inner + close;
        }

        return walk(root, 0).slice(0, budget);
      }

      function wantsRichPreview(el: Element): boolean {
        const tag = el.tagName.toLowerCase();
        if (["h1", "h2", "h3", "h4", "button", "input", "textarea", "select", "img", "svg"].includes(tag)) {
          return true;
        }
        const role = (el.getAttribute("role") ?? "").toLowerCase();
        if (role === "button" || role === "heading" || role === "img") return true;
        const cls = typeof (el as HTMLElement).className === "string"
          ? (el as HTMLElement).className.toLowerCase()
          : "";
        if (cls.includes("btn") || cls.includes("button")) return true;
        if (tag === "a" && (cls.includes("btn") || role === "button")) return true;
        return tag === "a";
      }

      /** True when the element has its own visual paint (not just layout). */
      function hasOwnVisual(el: Element, style: CSSStyleDeclaration): boolean {
        const tag = el.tagName.toLowerCase();
        if (["img", "svg", "canvas", "video", "picture"].includes(tag)) return true;
        if (["h1", "h2", "h3", "h4", "h5", "h6", "p", "li", "label", "span"].includes(tag)) {
          const text = (el.textContent ?? "").replace(/\s+/g, " ").trim();
          if (text.length >= 2) return true;
        }
        const bg = style.backgroundColor;
        if (
          bg &&
          bg !== "transparent" &&
          bg !== "rgba(0, 0, 0, 0)" &&
          !/^rgba\(\s*0\s*,\s*0\s*,\s*0\s*,\s*0\s*\)$/i.test(bg)
        ) {
          return true;
        }
        if (style.backgroundImage && style.backgroundImage !== "none") return true;
        const bw = [
          style.borderTopWidth,
          style.borderRightWidth,
          style.borderBottomWidth,
          style.borderLeftWidth,
        ];
        if (bw.some((w) => w && w !== "0px" && w !== "0")) return true;
        if (style.boxShadow && style.boxShadow !== "none") return true;
        const radii = [
          style.borderTopLeftRadius,
          style.borderTopRightRadius,
          style.borderBottomRightRadius,
          style.borderBottomLeftRadius,
        ];
        if (radii.some((r) => r && r !== "0px" && r !== "0%")) return true;
        return false;
      }

      // Broad walk — filter to visually styled / interactive / media / text blocks.
      const interestingSelector = [
        "a",
        "button",
        "input",
        "textarea",
        "select",
        "img",
        "svg",
        "canvas",
        "video",
        "picture",
        "section",
        "article",
        "aside",
        "header",
        "footer",
        "main",
        "nav",
        "li",
        "div",
        "span",
        "p",
        "h1",
        "h2",
        "h3",
        "h4",
        "h5",
        "h6",
        "label",
        "[role]",
        "[class*='btn']",
        "[class*='button']",
        "[class*='card']",
        "[class*='badge']",
      ].join(",");

      const nodes = Array.from(document.querySelectorAll(interestingSelector));
      const seen = new Set<Element>();
      const elements: DomElementSnapshot[] = [];

      let seq = 0;
      let richCount = 0;
      for (const el of nodes) {
        if (seen.has(el)) continue;
        seen.add(el);
        if (!isRenderable(el)) continue;
        if (elements.length >= maxElements) break;

        const style = window.getComputedStyle(el);
        const tag = el.tagName.toLowerCase();
        const interactive =
          ["a", "button", "input", "textarea", "select"].includes(tag) ||
          !!el.getAttribute("role");
        if (!interactive && !hasOwnVisual(el, style)) continue;

        const rect = el.getBoundingClientRect();
        const absX = rect.x + window.scrollX;
        const absY = rect.y + window.scrollY;
        let depth = 0;
        let p: Element | null = el;
        while (p) {
          depth += 1;
          p = p.parentElement;
        }

        const htmlEl = el as HTMLElement;
        const disabled =
          (el as HTMLInputElement).disabled === true ||
          el.getAttribute("aria-disabled") === "true" ||
          htmlEl.hasAttribute("disabled");

        let htmlSnippet: string;
        if (wantsRichPreview(el) && richCount < maxRichPreviews) {
          htmlSnippet = serializePreview(el, maxPreviewHtml, maxPreviewDepth);
          richCount += 1;
        } else {
          // Lightweight: root styles + text only (still beats a "Preview" stub).
          const rootStyles = stylesToInline(readStyles(el));
          const tag = el.tagName.toLowerCase();
          const text = shortText(el) ?? "";
          const escaped = text
            .replace(/&/g, "&amp;")
            .replace(/</g, "&lt;")
            .replace(/>/g, "&gt;");
          htmlSnippet = `<${tag}${rootStyles ? ` style="${rootStyles.replace(/"/g, "&quot;")}"` : ""}>${escaped}</${tag}>`;
        }

        const skrubId = `el_${seq++}`;
        let selector = `[data-skrub-id="${skrubId}"]`;
        try {
          el.setAttribute("data-skrub-id", skrubId);
        } catch {
          selector = buildSelector(el);
        }
        elements.push({
          id: skrubId,
          tagName: el.tagName.toLowerCase(),
          role: el.getAttribute("role"),
          className: typeof htmlEl.className === "string" ? htmlEl.className : null,
          idAttr: el.id || null,
          type: el.getAttribute("type"),
          nameAttr: el.getAttribute("name"),
          href: el.getAttribute("href"),
          textSample: shortText(el),
          htmlSnippet,
          depth,
          box: {
            x: Number(absX.toFixed(2)),
            y: Number(absY.toFixed(2)),
            width: Number(rect.width.toFixed(2)),
            height: Number(rect.height.toFixed(2)),
          },
          styles: readStyles(el),
          disabled,
          visible: true,
          selector,
        });
      }

      const passwordFields = Array.from(
        document.querySelectorAll('input[type="password"]'),
      ).filter((el) => isRenderable(el) && isInFirstViewport(el));

      const interactive = Array.from(
        document.querySelectorAll(
          'a, button, input, textarea, select, [role="button"], [role="link"]',
        ),
      ).filter((el) => isRenderable(el) && isInFirstViewport(el));

      const iframeMarkers = Array.from(document.querySelectorAll("iframe"))
        .filter((frame) => {
          const style = window.getComputedStyle(frame);
          if (style.display === "none" || style.visibility === "hidden") return false;
          const rect = frame.getBoundingClientRect();
          return rect.width > 2 && rect.height > 2;
        })
        .map((frame) =>
          [
            frame.getAttribute("src") ?? "",
            frame.getAttribute("title") ?? "",
            frame.getAttribute("name") ?? "",
            frame.id ?? "",
            frame.className ?? "",
          ].join(" "),
        );

      const stylesheets: string[] = [];
      const stylesheetUrls: string[] = [];

      for (const link of Array.from(
        document.querySelectorAll('link[rel~="stylesheet"][href]'),
      )) {
        const href = (link as HTMLLinkElement).href;
        if (href) stylesheetUrls.push(href);
      }

      for (const sheet of Array.from(document.styleSheets)) {
        try {
          const href = (sheet as CSSStyleSheet).href;
          if (href) stylesheetUrls.push(href);
          const rules = sheet.cssRules;
          if (!rules) continue;
          const chunks: string[] = [];
          for (let i = 0; i < rules.length; i++) {
            chunks.push(rules[i]!.cssText);
          }
          stylesheets.push(chunks.join("\n"));
        } catch {
          // Cross-origin stylesheet — record href for Node-side fetch.
          try {
            const href = (sheet as CSSStyleSheet).href;
            if (href) stylesheetUrls.push(href);
          } catch {
            // ignore
          }
        }
      }

      // Inline <style> blocks (often host @font-face for self-hosted fonts).
      for (const styleEl of Array.from(document.querySelectorAll("style"))) {
        const text = styleEl.textContent ?? "";
        if (text) stylesheets.push(text.slice(0, 100_000));
      }

      const usedFamilies = new Set<string>();
      for (const el of elements) {
        const ff = el.styles.fontFamily;
        if (!ff) continue;
        for (const part of ff.split(",")) {
          const name = part.replace(/^["']|["']$/g, "").trim();
          if (
            name &&
            !["serif", "sans-serif", "monospace", "cursive", "fantasy", "system-ui", "ui-sans-serif", "ui-serif", "ui-monospace", "ui-rounded", "emoji", "math", "fangsong", "inherit", "initial", "unset"].includes(
              name.toLowerCase(),
            )
          ) {
            usedFamilies.add(name.toLowerCase());
          }
        }
      }

      const documentFonts: Array<{
        family: string;
        weight: string;
        style: string;
        status: string;
      }> = [];
      try {
        let n = 0;
        document.fonts.forEach((f) => {
          if (n >= 200) return;
          n += 1;
          const family = String(f.family ?? "").replace(/^["']|["']$/g, "");
          if (!family) return;
          documentFonts.push({
            family,
            weight: String(f.weight ?? "400"),
            style: String(f.style ?? "normal"),
            status: String(f.status ?? ""),
          });
          if (f.status === "loaded") {
            usedFamilies.add(family.toLowerCase());
          }
        });
      } catch {
        // document.fonts unavailable
      }

      const pageWidth = Math.max(
        document.documentElement.scrollWidth,
        document.body?.scrollWidth ?? 0,
        document.documentElement.clientWidth,
      );
      const pageHeight = Math.max(
        document.documentElement.scrollHeight,
        document.body?.scrollHeight ?? 0,
        document.documentElement.clientHeight,
      );

      return {
        title: document.title,
        visibleText: (document.body?.innerText ?? "").slice(0, 8000),
        bodyHtml: (document.body?.innerHTML ?? "").slice(0, 12_000),
        passwordFieldsInViewport: passwordFields.length,
        interactiveInViewport: interactive.length,
        iframeMarkers,
        stylesheets,
        elements,
        pageSize: {
          width: Math.round(pageWidth),
          height: Math.round(pageHeight),
        },
        fontMeta: {
          stylesheetUrls: Array.from(new Set(stylesheetUrls)),
          usedFamilies: Array.from(usedFamilies),
          documentFonts,
        },
      };
    },
    {
      keys: styleKeys,
      previewKeys: [...PREVIEW_STYLE_KEYS],
      maxElements: MAX_ELEMENTS,
      maxPreviewHtml: MAX_PREVIEW_HTML,
      maxPreviewDepth: MAX_PREVIEW_DEPTH,
      maxRichPreviews: MAX_RICH_PREVIEWS,
    },
  );
}

/** Scroll the document to force lazy/reveal-on-scroll content to paint. */
export async function awakenLazyContent(page: Page): Promise<void> {
  try {
    await page.evaluate(async () => {
      const maxY = Math.min(
        Math.max(
          document.documentElement.scrollHeight,
          document.body?.scrollHeight ?? 0,
        ),
        14_000,
      );
      const step = Math.max(600, Math.floor(window.innerHeight * 0.85));
      // Longer pause so lazy loaders / intersection observers can fire.
      for (let y = 0; y < maxY; y += step) {
        window.scrollTo(0, y);
        await new Promise((r) => setTimeout(r, 120));
      }
      window.scrollTo(0, 0);
      await new Promise((r) => setTimeout(r, 150));
    });
  } catch {
    // Best-effort — capture still proceeds.
  }
}

export async function resolveBackendNodeId(
  client: CDPSession,
  selector: string,
): Promise<number | null> {
  try {
    const { root } = await client.send("DOM.getDocument", { depth: 0 });
    const { nodeId } = await client.send("DOM.querySelector", {
      nodeId: root.nodeId,
      selector,
    });
    if (!nodeId) return null;
    const desc = await client.send("DOM.describeNode", { nodeId });
    return desc.node.backendNodeId ?? null;
  } catch {
    return null;
  }
}

function focusOutlineMeaningful(styles: StyleMap): boolean {
  const outlineStyle = (styles.outlineStyle ?? "").toLowerCase();
  if (!outlineStyle || outlineStyle === "none") return false;
  const width = styles.outlineWidth ?? "0px";
  if (width === "0px" || width === "0") return false;
  return true;
}

function stripNonMeaningfulFocus(styles: StyleMap, baseline: StyleMap): StyleMap {
  const out: StyleMap = { ...styles };
  // Drop outline-* when outline-style is none (common false "focus" signal).
  if (!focusOutlineMeaningful(out)) {
    delete out.outlineColor;
    delete out.outlineWidth;
    delete out.outlineStyle;
    delete out.outlineOffset;
  }
  // If the only diffs vs default are outline-none leftovers, treat as empty.
  const changed = Object.entries(out).some(
    ([k, v]) => (baseline[k] ?? "") !== v,
  );
  return changed ? out : {};
}

export async function readComputedViaCdp(
  client: CDPSession,
  nodeId: number,
  keys: readonly string[],
): Promise<StyleMap> {
  try {
    await client.send("CSS.getMatchedStylesForNode", { nodeId });
  } catch {
    // Best-effort.
  }

  try {
    const { computedStyle } = await client.send("CSS.getComputedStyleForNode", {
      nodeId,
    });
    const map = new Map(
      computedStyle.map((e: { name: string; value: string }) => [
        e.name,
        e.value,
      ]),
    );
    const out: StyleMap = {};
    for (const key of keys) {
      const cssKey = key.replace(/[A-Z]/g, (m) => `-${m.toLowerCase()}`);
      const val = map.get(cssKey);
      if (val) out[key] = val;
    }
    return out;
  } catch {
    return {};
  }
}

export async function capturePseudoStates(
  page: Page,
  client: CDPSession,
  /** Canonical cluster representatives to probe. */
  candidates: DomElementSnapshot[],
  budgetMs: number,
): Promise<Record<string, Partial<Record<ComponentStateName, StyleMap>>>> {
  const stateStyles: Record<
    string,
    Partial<Record<ComponentStateName, StyleMap>>
  > = {};
  const deadline = Date.now() + budgetMs;

  // Disable transitions/animations so forced pseudos apply immediately.
  await page.addStyleTag({
    content:
      "*,*::before,*::after{transition:none!important;animation:none!important;}",
  }).catch(() => undefined);

  for (const el of candidates) {
    if (Date.now() > deadline) break;

    let nodeId: number | null = null;
    try {
      const doc = await client.send("DOM.getDocument", { depth: 0 });
      const q = await client.send("DOM.querySelector", {
        nodeId: doc.root.nodeId,
        selector: el.selector,
      });
      nodeId = q.nodeId || null;
    } catch {
      nodeId = null;
    }
    if (!nodeId) continue;

    const perState: Partial<Record<ComponentStateName, StyleMap>> = {};
    const baseline = el.styles;

    for (const pseudo of PSEUDO_MAP) {
      if (Date.now() > deadline) break;
      try {
        await client.send("CSS.forcePseudoState", {
          nodeId,
          forcedPseudoClasses: [pseudo.cdp],
        });
        // Transitions disabled — short settle is enough.
        await sleep(16);
        let styles = await readComputedViaCdp(client, nodeId, STYLE_KEYS);
        if (pseudo.name === "focus" || pseudo.name === "focus_visible") {
          styles = stripNonMeaningfulFocus(styles, baseline);
          // Don't record hover-like background-only changes as focus when outline is none.
          const bgOnly =
            Object.keys(styles).length > 0 &&
            Object.keys(styles).every((k) =>
              ["backgroundColor", "backgroundImage", "color"].includes(k),
            ) &&
            !focusOutlineMeaningful(styles);
          if (bgOnly) {
            const bgChanged =
              (styles.backgroundColor ?? "") !== (baseline.backgroundColor ?? "");
            // Linear nav "Product" hover bleed — skip as focus.
            if (bgChanged && !focusOutlineMeaningful(styles)) {
              styles = {};
            }
          }
        }
        if (Object.keys(styles).length) {
          perState[pseudo.name] = styles;
        }
      } catch {
        // Pseudo not supported for this node — skip.
      } finally {
        try {
          await client.send("CSS.forcePseudoState", {
            nodeId,
            forcedPseudoClasses: [],
          });
        } catch {
          // ignore
        }
      }
    }

    if (el.disabled) {
      perState.disabled = { ...el.styles };
    }

    if (Object.keys(perState).length) {
      stateStyles[el.id] = perState;
    }
  }

  return stateStyles;
}

export async function assertRedirectSafe(response: Response | null, ssrf?: SsrfOptions): Promise<void> {
  if (!response) return;
  const urls: string[] = [response.url()];
  let cur = response.request().redirectedFrom();
  while (cur) {
    urls.push(cur.url());
    cur = cur.redirectedFrom();
  }
  for (const u of urls.reverse()) {
    await assertSafeUrl(u, ssrf);
  }
}

/**
 * Capture a height-capped JPEG via clip (no giant viewport resize).
 */
async function capturePageScreenshot(
  page: Page,
  _client: CDPSession,
  pageSize: { width: number; height: number },
  viewport: { width: number; height: number },
  preferFullPage: boolean,
  timeoutMs: number,
): Promise<{ buffer: Buffer; contentType: string; size: { width: number; height: number } }> {
  const cappedH = Math.min(
    Math.max(pageSize.height, viewport.height),
    MAX_SCREENSHOT_HEIGHT_PX,
  );
  const width = Math.min(pageSize.width || viewport.width, viewport.width);

  if (preferFullPage && cappedH > viewport.height + 8) {
    try {
      await page.evaluate(() => window.scrollTo(0, 0));
      await sleep(50);
      const buffer = Buffer.from(
        await page.screenshot({
          type: "jpeg",
          quality: 62,
          clip: { x: 0, y: 0, width, height: cappedH },
          timeout: Math.min(timeoutMs, 20_000),
        }),
      );
      return {
        buffer,
        contentType: "image/jpeg",
        size: { width, height: cappedH },
      };
    } catch {
      // Fall through to viewport shot.
    }
  }

  const buffer = Buffer.from(
    await page.screenshot({
      type: "jpeg",
      quality: 80,
      fullPage: false,
      timeout: Math.min(timeoutMs, 15_000),
    }),
  );
  return {
    buffer,
    contentType: "image/jpeg",
    size: { width: viewport.width, height: viewport.height },
  };
}

async function captureElementShots(
  page: Page,
  elements: DomElementSnapshot[],
  maxShots: number,
): Promise<Record<string, Buffer>> {
  const shots: Record<string, Buffer> = {};
  // Prefer interactive + headings that appear in the gallery.
  const ranked = [...elements].sort((a, b) => {
    const score = (el: DomElementSnapshot) => {
      const tag = el.tagName;
      if (["button", "h1", "h2"].includes(tag)) return 0;
      if ((el.className ?? "").toLowerCase().includes("btn")) return 1;
      if (tag === "a" || tag === "h3") return 2;
      return 5;
    };
    return score(a) - score(b);
  });

  let count = 0;
  for (const el of ranked) {
    if (count >= maxShots) break;
    if (el.box.width < 8 || el.box.height < 8) continue;
    if (el.box.width * el.box.height > 800_000) continue;
    // Skip far-down elements if we didn't expand viewport that far.
    if (el.box.y > MAX_SCREENSHOT_HEIGHT_PX) continue;
    try {
      const handle = await page.$(el.selector);
      if (!handle) continue;
      const buf = await handle.screenshot({
        type: "jpeg",
        quality: 65,
        timeout: 2_000,
      });
      shots[el.id] = Buffer.from(buf);
      count += 1;
      await handle.dispose();
    } catch {
      // Element may be off-screen / detached — skip.
    }
  }
  return shots;
}

/**
 * Full Playwright capture flow for a single URL.
 */
class CaptureAbortedError extends Error {
  constructor(message = "capture aborted") {
    super(message);
    this.name = "CaptureAbortedError";
  }
}

export async function capturePage(
  options: CapturePageOptions,
): Promise<CaptureOutcome> {
  const settleMs = options.settleMs ?? Number(process.env.EXTRACT_SETTLE_MS ?? 1500);
  const navTimeoutMs =
    options.navTimeoutMs ?? Number(process.env.EXTRACT_NAV_TIMEOUT_MS ?? 30_000);
  const viewport = options.viewport ?? DEFAULT_VIEWPORT;
  const maxPseudo = options.maxPseudoCandidates ?? 60;
  const preferFullPage = options.fullPageScreenshot ?? true;
  const deadlineMs =
    options.deadlineMs ??
    Date.now() + Number(process.env.EXTRACT_JOB_TIMEOUT_MS ?? 120_000);
  const signal = options.signal;
  const ssrf = options.ssrf;
  const fontOpts: ResolveFontFacesOptions = {
    downloadFonts: options.downloadFonts === true,
    userAgent: options.fontUserAgent ?? DEFAULT_FONT_USER_AGENT,
    onFontFile: options.onFontFile,
  };
  const stageTimings: StageTimings = {};
  const captureStarted = Date.now();
  let degraded = false;

  const throwIfAborted = (): void => {
    if (signal?.aborted) throw new CaptureAbortedError();
    if (Date.now() > deadlineMs) {
      throw new CaptureAbortedError("capture deadline exceeded");
    }
  };
  const remaining = (): number => Math.max(0, deadlineMs - Date.now());

  let stageStarted = Date.now();
  const beginStage = async (stage: CapturePageStage): Promise<void> => {
    stageStarted = Date.now();
    try {
      await options.onStage?.(stage);
    } catch {
      // ignore
    }
  };
  const endStage = (stage: CapturePageStage): void => {
    stageTimings[stage] = (stageTimings[stage] ?? 0) + (Date.now() - stageStarted);
  };

  let safeUrl: string;
  try {
    safeUrl = await assertSafeUrl(options.url, options.ssrf);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return {
      ok: false,
      failure: {
        kind: err instanceof SsrfError ? "ssrf" : "internal",
        message,
      },
    };
  }

  const ownsBrowser = !options.browser;
  const browser =
    options.browser ??
    (await chromium.launch({
      headless: true,
      args: ["--disable-dev-shm-usage", "--no-sandbox"],
    }));

  let ssrfViolation: string | null = null;
  let context: Awaited<ReturnType<Browser["newContext"]>> | null = null;

  const onAbort = (): void => {
    void context?.close().catch(() => undefined);
  };
  signal?.addEventListener("abort", onAbort, { once: true });

  try {
    await beginStage("opening_page");
    throwIfAborted();

    context = await browser.newContext({
      viewport,
      deviceScaleFactor: 1,
      javaScriptEnabled: true,
      reducedMotion: "reduce",
      locale: CAPTURE_LOCALE,
      extraHTTPHeaders: CAPTURE_EXTRA_HEADERS,
    });
    const page = await context.newPage();
    page.setDefaultNavigationTimeout(
      Math.min(navTimeoutMs, STAGE_BUDGET_MS.opening_page),
    );
    page.setDefaultTimeout(Math.min(navTimeoutMs, 20_000));

    await page.route("**/*", async (route) => {
      const req = route.request();
      if (req.isNavigationRequest() && req.frame() === page.mainFrame()) {
        try {
          await assertSafeUrl(req.url(), ssrf);
          await route.continue();
        } catch (err) {
          ssrfViolation =
            err instanceof Error ? err.message : "Blocked navigation URL";
          await route.abort("blockedbyclient");
        }
        return;
      }
      await route.continue();
    });

    let response: Response | null = null;
    try {
      response = await page.goto(safeUrl, {
        waitUntil: "domcontentloaded",
        timeout: Math.min(navTimeoutMs, remaining(), STAGE_BUDGET_MS.opening_page),
      });
    } catch (err) {
      if (ssrfViolation) {
        return { ok: false, failure: { kind: "ssrf", message: ssrfViolation } };
      }
      const message = err instanceof Error ? err.message : String(err);
      if (/timeout/i.test(message) || err instanceof CaptureAbortedError) {
        return { ok: false, failure: { kind: "timeout", message } };
      }
      return { ok: false, failure: { kind: "navigation", message } };
    }

    if (ssrfViolation) {
      await context.close();
      return { ok: false, failure: { kind: "ssrf", message: ssrfViolation } };
    }

    try {
      await assertRedirectSafe(response, ssrf);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      await context.close();
      return { ok: false, failure: { kind: "ssrf", message } };
    }

    const postNavBudget = Math.min(settleMs + 4_000, remaining());
    if (postNavBudget > 200) {
      await Promise.race([
        page.waitForLoadState("load", { timeout: postNavBudget }).catch(() => undefined),
        sleep(postNavBudget),
      ]);
    }
    const idleBudget = Math.min(2_000, remaining());
    if (idleBudget > 200) {
      await Promise.race([
        page
          .waitForLoadState("networkidle", { timeout: idleBudget })
          .catch(() => undefined),
        sleep(idleBudget),
      ]);
    }
    const fontBudget = Math.min(2_500, remaining());
    if (fontBudget > 100) {
      await Promise.race([
        page
          .evaluate(() => document.fonts?.ready ?? Promise.resolve())
          .catch(() => undefined),
        sleep(fontBudget),
      ]);
    }

    const finalUrl = page.url();
    try {
      await assertSafeUrl(finalUrl, ssrf);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      await context.close();
      return { ok: false, failure: { kind: "ssrf", message } };
    }

    await dismissConsentBanners(page, Math.min(2_500, remaining()));
    await awakenLazyContent(page);
    endStage("opening_page");

    throwIfAborted();
    await beginStage("reading_styles");
    const collected = await collectPageData(page);

    let wallHostname: string | null = null;
    try {
      wallHostname = new URL(finalUrl).hostname;
    } catch {
      try {
        wallHostname = new URL(safeUrl).hostname;
      } catch {
        wallHostname = null;
      }
    }

    const wall = detectWall({
      title: collected.title,
      visibleText: collected.visibleText,
      passwordFieldsInViewport: collected.passwordFieldsInViewport,
      interactiveInViewport: collected.interactiveInViewport,
      iframeMarkers: collected.iframeMarkers,
      httpStatus: response?.status() ?? null,
      hostname: wallHostname,
    });

    if (wall) {
      await context.close();
      return {
        ok: false,
        failure: { kind: wall.kind, message: wall.message },
      };
    }

    const tokens = extractTokens({
      styles: collected.elements.map((e) => e.styles),
      stylesheets: collected.stylesheets,
    });
    const draftComponents = extractComponents({ elements: collected.elements });

    const client = await context.newCDPSession(page);
    await client.send("DOM.enable");
    await client.send("CSS.enable");

    const interactiveKinds = new Set([
      "button",
      "link",
      "nav_item",
      "input",
      "textarea",
      "select",
      "checkbox",
      "radio",
    ]);
    const clusterCanon = draftComponents
      .filter((c) => !c.variantOf && interactiveKinds.has(c.kind))
      .map((c) => collected.elements.find((e) => e.id === c.id))
      .filter((e): e is DomElementSnapshot => !!e)
      .slice(0, maxPseudo);

    const pseudoTargets =
      clusterCanon.length > 0
        ? clusterCanon
        : collected.elements
            .filter(
              (el) =>
                ["button", "a", "input", "textarea", "select"].includes(
                  el.tagName,
                ) || (el.className ?? "").toLowerCase().includes("btn"),
            )
            .slice(0, maxPseudo);

    for (const el of pseudoTargets) {
      const backendNodeId = await resolveBackendNodeId(client, el.selector);
      if (backendNodeId) el.backendNodeId = backendNodeId;
    }

    const pseudoBudget = Math.min(
      STAGE_BUDGET_MS.reading_styles,
      Math.max(0, remaining() - 15_000),
      25_000,
    );
    let stateStyles: Record<
      string,
      Partial<Record<ComponentStateName, StyleMap>>
    > = {};
    if (pseudoBudget > 500) {
      stateStyles = await capturePseudoStates(
        page,
        client,
        pseudoTargets,
        pseudoBudget,
      );
    } else {
      degraded = true;
    }
    endStage("reading_styles");

    let shot: Awaited<ReturnType<typeof capturePageScreenshot>> = {
      buffer: Buffer.alloc(0) as Buffer,
      contentType: "image/jpeg",
      size: { width: viewport.width, height: viewport.height },
    };
    let elementShots: Record<string, Buffer> = {};

    throwIfAborted();
    if (remaining() > 8_000) {
      await beginStage("screenshots");
      shot = await capturePageScreenshot(
        page,
        client,
        collected.pageSize,
        viewport,
        preferFullPage,
        Math.min(20_000, remaining()),
      );
      if (remaining() > 5_000) {
        elementShots = await captureElementShots(
          page,
          collected.elements,
          MAX_ELEMENT_SHOTS,
        );
      } else {
        degraded = true;
      }
      endStage("screenshots");
    } else {
      degraded = true;
    }

    await beginStage("extracting");
    // If time is nearly gone, return tokens-only (degraded success).
    if (remaining() < 3_000) {
      degraded = true;
      endStage("extracting");
      await context.close();
      context = null;
      stageTimings.total = Date.now() - captureStarted;
      return {
        ok: true,
        payload: {
          finalUrl,
          pageTitle: collected.title || null,
          tokens,
          components: [],
          inspector: [],
          viewport,
          pageSize: collected.pageSize,
          screenshotSize: shot.size,
          screenshot: shot.buffer,
          screenshotContentType: shot.contentType,
          elementShots: {},
          fontAssets: [],
          stageTimings: stageTimings as Record<string, number>,
          degraded: true,
        },
      };
    }

    const components = extractComponents({
      elements: collected.elements,
      stateStyles,
    });

    let fontAssets: NonNullable<CapturePayload["fontAssets"]> = [];
    if (remaining() > 6_000) {
      const facesFromPage = collected.stylesheets.flatMap((css) =>
        parseFontFacesFromCss(css, finalUrl),
      );
      const inventory = await enrichFontInventory(
        {
          faces: facesFromPage,
          stylesheetUrls: collected.fontMeta.stylesheetUrls,
          usedFamilies: collected.fontMeta.usedFamilies,
          documentFonts: collected.fontMeta.documentFonts,
        },
        finalUrl,
        fontOpts,
      );
      fontAssets = await resolveFontFaces(inventory, fontOpts);
    } else {
      degraded = true;
    }
    endStage("extracting");

    const inspector = collected.elements.map((el) => ({
      id: el.id,
      tagName: el.tagName,
      box: el.box,
      role: el.role,
      className: el.className,
      textSample: el.textSample,
      depth: el.depth,
      styles: el.styles,
      htmlSnippet: el.htmlSnippet,
    }));

    await context.close();
    context = null;
    stageTimings.total = Date.now() - captureStarted;

    return {
      ok: true,
      payload: {
        finalUrl,
        pageTitle: collected.title || null,
        tokens,
        components,
        inspector,
        viewport,
        pageSize: collected.pageSize,
        screenshotSize: shot.size,
        screenshot: shot.buffer,
        screenshotContentType: shot.contentType,
        elementShots,
        fontAssets,
        stageTimings: stageTimings as Record<string, number>,
        degraded,
      },
    };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (err instanceof CaptureAbortedError || signal?.aborted) {
      return { ok: false, failure: { kind: "timeout", message } };
    }
    if (err instanceof SsrfError || ssrfViolation) {
      return {
        ok: false,
        failure: { kind: "ssrf", message: ssrfViolation ?? message },
      };
    }
    return { ok: false, failure: { kind: "internal", message } };
  } finally {
    signal?.removeEventListener("abort", onAbort);
    if (context) {
      try {
        await context.close();
      } catch {
        // ignore
      }
    }
    if (ownsBrowser) {
      await browser.close();
    }
  }
}

