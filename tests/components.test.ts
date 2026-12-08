import { describe, expect, it } from "vitest";
import {
  detectComponentKind,
  extractComponents,
  styleVariantHash,
} from "../src/extract/components.js";
import type { DomElementSnapshot, StyleMap } from "../src/types.js";

function el(
  partial: Partial<DomElementSnapshot> &
    Pick<DomElementSnapshot, "id" | "tagName">,
): DomElementSnapshot {
  return {
    role: null,
    className: null,
    idAttr: null,
    type: null,
    nameAttr: null,
    href: null,
    textSample: null,
    htmlSnippet: `<${partial.tagName}>`,
    depth: 3,
    box: { x: 0, y: 0, width: 120, height: 40 },
    styles: {},
    disabled: false,
    visible: true,
    selector: partial.tagName,
    ...partial,
  };
}

const primaryBtnStyles: StyleMap = {
  color: "#ecfdf5",
  backgroundColor: "#0f766e",
  borderTopLeftRadius: "6px",
  fontSize: "14px",
  fontWeight: "600",
  paddingTop: "10px",
  paddingRight: "16px",
  paddingBottom: "10px",
  paddingLeft: "16px",
};

const secondaryBtnStyles: StyleMap = {
  ...primaryBtnStyles,
  backgroundColor: "#1e293b",
  color: "#f8fafc",
};

describe("detectComponentKind", () => {
  it("detects headings", () => {
    expect(detectComponentKind(el({ id: "h", tagName: "h1" }))).toBe(
      "heading",
    );
    expect(
      detectComponentKind(
        el({ id: "h2", tagName: "div", role: "heading", textSample: "Title" }),
      ),
    ).toBe("heading");
  });

  it("detects buttons, inputs, textarea, select", () => {
    expect(detectComponentKind(el({ id: "1", tagName: "button" }))).toBe(
      "button",
    );
    expect(
      detectComponentKind(el({ id: "2", tagName: "input", type: "email" })),
    ).toBe("input");
    expect(detectComponentKind(el({ id: "3", tagName: "textarea" }))).toBe(
      "textarea",
    );
    expect(detectComponentKind(el({ id: "4", tagName: "select" }))).toBe(
      "select",
    );
  });

  it("detects checkbox and radio", () => {
    expect(
      detectComponentKind(el({ id: "1", tagName: "input", type: "checkbox" })),
    ).toBe("checkbox");
    expect(
      detectComponentKind(el({ id: "2", tagName: "input", type: "radio" })),
    ).toBe("radio");
  });

  it("detects links, nav items, badges, cards", () => {
    expect(
      detectComponentKind(
        el({ id: "1", tagName: "a", href: "#", textSample: "Docs" }),
      ),
    ).toBe("link");
    expect(
      detectComponentKind(
        el({
          id: "2",
          tagName: "a",
          className: "nav-item",
          textSample: "Tokens",
        }),
      ),
    ).toBe("nav_item");
    expect(
      detectComponentKind(
        el({
          id: "3",
          tagName: "span",
          className: "badge badge-success",
          box: { x: 0, y: 0, width: 48, height: 20 },
          textSample: "Live",
        }),
      ),
    ).toBe("badge");
    expect(
      detectComponentKind(
        el({
          id: "4",
          tagName: "article",
          className: "card",
          box: { x: 0, y: 0, width: 280, height: 200 },
        }),
      ),
    ).toBe("card");
  });

  it("detects class-hint buttons", () => {
    expect(
      detectComponentKind(
        el({ id: "1", tagName: "div", className: "btn btn-primary", role: null }),
      ),
    ).toBe("button");
  });
});

describe("styleVariantHash + extractComponents", () => {
  it("clusters near-duplicate buttons as variants", () => {
    const a = el({
      id: "btn_a",
      tagName: "button",
      className: "btn btn-primary",
      textSample: "Primary action",
      styles: primaryBtnStyles,
    });
    const b = el({
      id: "btn_b",
      tagName: "button",
      className: "btn btn-primary",
      textSample: "Get started",
      styles: primaryBtnStyles,
    });
    const c = el({
      id: "btn_c",
      tagName: "button",
      className: "btn btn-secondary",
      textSample: "Secondary",
      styles: secondaryBtnStyles,
    });

    expect(styleVariantHash(a.styles)).toBe(styleVariantHash(b.styles));
    expect(styleVariantHash(a.styles)).not.toBe(styleVariantHash(c.styles));

    const components = extractComponents({ elements: [a, b, c] });
    const primaryCluster = components.filter((x) => x.kind === "button");
    expect(primaryCluster).toHaveLength(3);

    const canonical = primaryCluster.find((x) => x.id === "btn_a");
    const dup = primaryCluster.find((x) => x.id === "btn_b");
    const other = primaryCluster.find((x) => x.id === "btn_c");

    expect(canonical?.variantOf).toBeNull();
    expect(dup?.variantOf).toBe("btn_a");
    expect(other?.variantOf).toBeNull();
  });

  it("captures state style maps when provided", () => {
    const button = el({
      id: "btn_1",
      tagName: "button",
      styles: primaryBtnStyles,
      textSample: "Go",
    });
    const components = extractComponents({
      elements: [button],
      stateStyles: {
        btn_1: {
          hover: { ...primaryBtnStyles, backgroundColor: "#0d9488" },
          focus_visible: {
            ...primaryBtnStyles,
            outlineColor: "#2dd4bf",
            outlineWidth: "2px",
          },
          disabled: { ...primaryBtnStyles, opacity: "0.45" },
        },
      },
    });

    const states = components[0]!.states.map((s) => s.name);
    expect(states).toEqual(
      expect.arrayContaining(["default", "hover", "focus_visible", "disabled"]),
    );
    expect(
      components[0]!.states.find((s) => s.name === "hover")!.styles
        .backgroundColor,
    ).toBe("#0d9488");
  });
});
