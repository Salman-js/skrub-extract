import { createHash } from "node:crypto";
import type {
  BoxRect,
  Component,
  ComponentKind,
  ComponentState,
  ComponentStateName,
  DomElementSnapshot,
  StyleMap,
} from "../types.js";

export interface ComponentDetectionInput {
  elements: DomElementSnapshot[];
  /** Optional per-element state style maps keyed by element id. */
  stateStyles?: Record<string, Partial<Record<ComponentStateName, StyleMap>>>;
}

const STYLE_HASH_KEYS = [
  "color",
  "backgroundColor",
  "borderTopColor",
  "borderTopWidth",
  "borderTopStyle",
  "borderTopLeftRadius",
  "boxShadow",
  "fontFamily",
  "fontSize",
  "fontWeight",
  "lineHeight",
  "letterSpacing",
  "paddingTop",
  "paddingRight",
  "paddingBottom",
  "paddingLeft",
  "textTransform",
  "opacity",
] as const;

function normalizeClassName(className: string | null | undefined): string {
  return (className ?? "").toLowerCase();
}

function hasClassHint(className: string, hints: string[]): boolean {
  return hints.some((h) => className.includes(h));
}

function area(box: BoxRect): number {
  return Math.max(0, box.width) * Math.max(0, box.height);
}

/**
 * Heuristic component kind detection from tag/role/class/size.
 */
export function detectComponentKind(el: DomElementSnapshot): ComponentKind | null {
  const tag = el.tagName.toLowerCase();
  const role = (el.role ?? "").toLowerCase();
  const cls = normalizeClassName(el.className);
  const type = (el.type ?? "").toLowerCase();

  if (["h1", "h2", "h3", "h4", "h5", "h6"].includes(tag) || role === "heading") {
    return "heading";
  }
  if (tag === "button" || role === "button" || type === "button" || type === "submit") {
    return "button";
  }
  if (tag === "input") {
    if (type === "checkbox") return "checkbox";
    if (type === "radio") return "radio";
    if (type === "submit" || type === "button" || type === "reset") return "button";
    if (["hidden", "file"].includes(type)) return null;
    return "input";
  }
  if (tag === "textarea") return "textarea";
  if (tag === "select" || role === "listbox") return "select";
  if (role === "combobox" && tag !== "input" && tag !== "button") return "select";
  if (tag === "a" || role === "link") {
    if (
      hasClassHint(cls, ["nav-item", "navitem", "menu-item", "menuitem"]) ||
      role === "menuitem"
    ) {
      return "nav_item";
    }
    return "link";
  }
  if (role === "menuitem" || hasClassHint(cls, ["nav-item", "navitem", "menu-item"])) {
    return "nav_item";
  }
  if (
    role === "badge" ||
    hasClassHint(cls, ["badge", "chip", "tag", "pill"]) &&
      el.box.height > 0 &&
      el.box.height <= 40 &&
      el.box.width <= 220
  ) {
    return "badge";
  }
  if (
    tag === "article" ||
    role === "article" ||
    hasClassHint(cls, ["card", "panel", "tile"]) &&
      area(el.box) >= 12_000
  ) {
    return "card";
  }

  // Class-hint buttons (div/span with btn class)
  if (hasClassHint(cls, ["btn", "button"]) && role !== "link") {
    return "button";
  }
  if (hasClassHint(cls, ["input", "form-control", "textfield"]) && tag !== "button") {
    return "input";
  }

  return null;
}

export function defaultName(kind: ComponentKind, el: DomElementSnapshot): string {
  const text = (el.textSample ?? "").trim().replace(/\s+/g, " ").slice(0, 40);
  if (text) return `${kind}: ${text}`;
  if (el.idAttr) return `${kind}: #${el.idAttr}`;
  const cls = (el.className ?? "").split(/\s+/).filter(Boolean)[0];
  if (cls) return `${kind}: .${cls}`;
  return kind;
}

/** Stable content identity for a component (independent of layout box). */
export function componentContentHash(parts: {
  kind: ComponentKind;
  tagName: string;
  className?: string | null;
  styleVariantHash: string;
  textSample?: string | null;
}): string {
  const text = (parts.textSample ?? "").trim().replace(/\s+/g, " ").slice(0, 200);
  const h = createHash("sha1")
    .update(
      [
        parts.kind,
        parts.tagName.toLowerCase(),
        normalizeClassName(parts.className),
        parts.styleVariantHash,
        text,
      ].join("|"),
    )
    .digest("hex")
    .slice(0, 12);
  return `cmp_${h}`;
}

/** Stable hash of normalized style keys for near-duplicate clustering. */
export function styleVariantHash(styles: StyleMap): string {
  const parts: string[] = [];
  for (const key of STYLE_HASH_KEYS) {
    const raw = styles[key] ?? "";
    const normalized = raw.trim().toLowerCase().replace(/\s+/g, " ");
    parts.push(`${key}=${normalized}`);
  }
  return createHash("sha1").update(parts.join("|")).digest("hex").slice(0, 12);
}

export function buildStates(
  el: DomElementSnapshot,
  stateStyles?: Partial<Record<ComponentStateName, StyleMap>>,
): ComponentState[] {
  const states: ComponentState[] = [
    { name: "default", styles: { ...el.styles } },
  ];

  const order: ComponentStateName[] = [
    "hover",
    "focus",
    "focus_visible",
    "active",
    "disabled",
  ];

  for (const name of order) {
    const styles = stateStyles?.[name];
    if (!styles || Object.keys(styles).length === 0) continue;
    // Skip if identical to default (no meaningful pseudo styles).
    const changed = Object.entries(styles).some(
      ([k, v]) => (el.styles[k] ?? "") !== v,
    );
    if (!changed && name !== "disabled") continue;
    states.push({ name, styles: { ...el.styles, ...styles } });
  }

  if (el.disabled && !states.some((s) => s.name === "disabled")) {
    states.push({ name: "disabled", styles: { ...el.styles } });
  }

  return states;
}

/**
 * Detect components, cluster near-duplicates into variants, attach state maps.
 */
export function extractComponents(input: ComponentDetectionInput): Component[] {
  const candidates: Array<{
    el: DomElementSnapshot;
    kind: ComponentKind;
    hash: string;
  }> = [];

  for (const el of input.elements) {
    if (!el.visible) continue;
    if (el.box.width < 4 || el.box.height < 4) continue;
    const kind = detectComponentKind(el);
    if (!kind) continue;
    candidates.push({
      el,
      kind,
      hash: styleVariantHash(el.styles),
    });
  }

  // Cluster by kind + style hash; first seen is canonical.
  const canonicalByCluster = new Map<string, string>();
  const components: Component[] = [];

  for (const { el, kind, hash } of candidates) {
    const clusterKey = `${kind}:${hash}`;
    const existingCanonical = canonicalByCluster.get(clusterKey);
    const isCanonical = !existingCanonical;
    if (isCanonical) {
      canonicalByCluster.set(clusterKey, el.id);
    }

    const states = buildStates(el, input.stateStyles?.[el.id]);

    const variantHash = hash;
    components.push({
      id: el.id,
      contentHash: componentContentHash({
        kind,
        tagName: el.tagName.toLowerCase(),
        className: el.className,
        styleVariantHash: variantHash,
        textSample: el.textSample,
      }),
      kind,
      name: defaultName(kind, el),
      tagName: el.tagName.toLowerCase(),
      selector: el.selector,
      variantOf: isCanonical ? null : existingCanonical!,
      states,
      box: el.box,
      htmlSnippet: el.htmlSnippet.slice(0, 8_000),
      className: el.className,
      textSample: el.textSample,
      picked: false,
    });
  }

  return components;
}
