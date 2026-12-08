import { describe, expect, it } from "vitest";
import {
  canonicalizeColor,
  extractBreakpointsFromCss,
  extractTokens,
  splitCssList,
} from "../src/extract/tokens.js";
import type { StyleMap } from "../src/types.js";

const buttonPrimary: StyleMap = {
  color: "rgb(236, 253, 245)",
  backgroundColor: "rgb(15, 118, 110)",
  borderTopColor: "rgba(0, 0, 0, 0)",
  borderTopWidth: "1px",
  borderTopStyle: "solid",
  borderTopLeftRadius: "6px",
  borderTopRightRadius: "6px",
  borderBottomRightRadius: "6px",
  borderBottomLeftRadius: "6px",
  boxShadow: "rgba(15, 118, 110, 0.35) 0px 1px 0px 0px",
  fontFamily: '"IBM Plex Sans", "Segoe UI", sans-serif',
  fontSize: "14px",
  fontWeight: "600",
  lineHeight: "20px",
  letterSpacing: "normal",
  paddingTop: "10px",
  paddingRight: "16px",
  paddingBottom: "10px",
  paddingLeft: "16px",
  marginTop: "0px",
  transitionDuration: "0.18s",
  transitionTimingFunction: "cubic-bezier(0.22, 1, 0.36, 1)",
  transitionDelay: "0s",
};

const card: StyleMap = {
  color: "rgb(28, 25, 23)",
  backgroundColor: "rgb(255, 255, 255)",
  borderTopColor: "rgb(231, 229, 228)",
  borderTopWidth: "1px",
  borderTopStyle: "solid",
  borderTopLeftRadius: "12px",
  boxShadow: "rgba(28, 25, 23, 0.06) 0px 1px 2px 0px",
  fontFamily: '"IBM Plex Sans", "Segoe UI", sans-serif',
  fontSize: "15px",
  fontWeight: "400",
  lineHeight: "22.5px",
  letterSpacing: "normal",
  paddingTop: "24px",
  paddingRight: "24px",
  paddingBottom: "24px",
  paddingLeft: "24px",
};

/** Computed "medium" (3px) with border-style none — must not count. */
const noBorderMedium: StyleMap = {
  color: "rgb(28, 25, 23)",
  backgroundColor: "rgb(255, 255, 255)",
  borderTopWidth: "3px",
  borderRightWidth: "3px",
  borderBottomWidth: "3px",
  borderLeftWidth: "3px",
  borderTopStyle: "none",
  borderRightStyle: "none",
  borderBottomStyle: "none",
  borderLeftStyle: "none",
  outlineWidth: "3px",
  outlineStyle: "none",
};

const display: StyleMap = {
  color: "rgb(28, 25, 23)",
  backgroundColor: "rgba(0, 0, 0, 0)",
  fontFamily: "Fraunces, Georgia, serif",
  fontSize: "56px",
  fontWeight: "600",
  lineHeight: "58.8px",
  letterSpacing: "-0.02em",
  paddingTop: "0px",
};

describe("canonicalizeColor", () => {
  it("normalizes rgb to hex", () => {
    expect(canonicalizeColor("rgb(15, 118, 110)")).toBe("#0f766e");
    expect(canonicalizeColor("#0F766E")).toBe("#0f766e");
    expect(canonicalizeColor("#abc")).toBe("#aabbcc");
  });

  it("drops transparent", () => {
    expect(canonicalizeColor("transparent")).toBeNull();
    expect(canonicalizeColor("rgba(0, 0, 0, 0)")).toBeNull();
  });
});

describe("extractTokens", () => {
  it("extracts colors with usage share and roles", () => {
    const tokens = extractTokens({ styles: [buttonPrimary, card, display] });
    expect(tokens.colors.length).toBeGreaterThan(0);

    const teal = tokens.colors.find((c) => c.value === "#0f766e");
    expect(teal).toBeDefined();
    expect(teal!.roles).toContain("background");
    expect(teal!.usageShare).toBeGreaterThan(0);
    expect(teal!.usageShare).toBeLessThanOrEqual(1);

    const ink = tokens.colors.find((c) => c.value === "#1c1917");
    expect(ink).toBeDefined();
    expect(ink!.roles).toEqual(expect.arrayContaining(["text"]));
  });

  it("extracts typography scale and fonts", () => {
    const tokens = extractTokens({ styles: [buttonPrimary, card, display] });
    expect(tokens.fonts).toEqual(
      expect.arrayContaining(["IBM Plex Sans", "Fraunces"]),
    );
    expect(tokens.typography.some((t) => t.fontSize === "56px")).toBe(true);
    expect(tokens.typography.some((t) => t.fontSize === "14px")).toBe(true);
  });

  it("extracts spacing, radii, shadows, borders, motion", () => {
    const tokens = extractTokens({ styles: [buttonPrimary, card] });
    expect(tokens.spacing.map((s) => s.value)).toEqual(
      expect.arrayContaining(["10px", "16px", "24px"]),
    );
    expect(tokens.radii.map((r) => r.value)).toEqual(
      expect.arrayContaining(["6px", "12px"]),
    );
    expect(tokens.shadows.length).toBeGreaterThan(0);
    expect(tokens.borders.some((b) => b.value === "1px")).toBe(true);
    expect(
      tokens.motion.some(
        (m) => m.property === "duration" && m.value === "0.18s",
      ),
    ).toBe(true);
    expect(
      tokens.motion.some(
        (m) =>
          m.property === "timingFunction" &&
          m.value.includes("cubic-bezier"),
      ),
    ).toBe(true);
  });

  it("ignores border widths when border-style is none/hidden (medium artifact)", () => {
    const tokens = extractTokens({
      styles: [buttonPrimary, card, noBorderMedium, noBorderMedium],
    });
    expect(tokens.borders.some((b) => b.value === "1px")).toBe(true);
    expect(tokens.borders.some((b) => b.value === "3px")).toBe(false);
  });

  it("extracts breakpoints from stylesheet CSS", () => {
    const css = `
      @media (max-width: 768px) { .a { color: red; } }
      @media (max-width: 480px) { .b { color: blue; } }
      @container (min-width: 400px) { .c { color: green; } }
    `;
    const tokens = extractTokens({ styles: [card], stylesheets: [css] });
    expect(tokens.breakpoints).toEqual(
      expect.arrayContaining([
        { value: "768px", source: "media_query" },
        { value: "480px", source: "media_query" },
        { value: "400px", source: "container" },
      ]),
    );
  });
});

describe("extractBreakpointsFromCss", () => {
  it("dedupes identical breakpoints", () => {
    const bps = extractBreakpointsFromCss([
      "@media (max-width: 768px) {}",
      "@media (min-width: 768px) {}",
    ]);
    expect(bps.filter((b) => b.value === "768px")).toHaveLength(1);
  });
});

describe("splitCssList", () => {
  it("keeps cubic-bezier() as one value", () => {
    expect(
      splitCssList("cubic-bezier(0.25, 0.1, 0.25, 1), ease-in, steps(4, jump-end)"),
    ).toEqual(["cubic-bezier(0.25, 0.1, 0.25, 1)", "ease-in", "steps(4, jump-end)"]);
    expect(splitCssList("0.2s, 0.3s")).toEqual(["0.2s", "0.3s"]);
    expect(splitCssList(undefined)).toEqual([]);
  });
});

describe("motion tokens", () => {
  it("does not split cubic-bezier timing functions across commas", () => {
    const tokens = extractTokens({
      styles: [
        {
          transitionDuration: "0.2s, 0.3s",
          transitionTimingFunction:
            "cubic-bezier(0.25, 0.1, 0.25, 1), ease-out",
        },
      ],
    });
    const timings = tokens.motion
      .filter((m) => m.property === "timingFunction")
      .map((m) => m.value)
      .sort();
    expect(timings).toEqual(["cubic-bezier(0.25, 0.1, 0.25, 1)", "ease-out"]);
    expect(
      tokens.motion.filter((m) => m.property === "duration").map((m) => m.value).sort(),
    ).toEqual(["0.2s", "0.3s"]);
  });
});

describe("border color roles", () => {
  const invisible: StyleMap = {
    borderTopColor: "rgb(255, 0, 0)",
    borderTopWidth: "0px",
    borderTopStyle: "solid",
    borderRightColor: "rgb(0, 255, 0)",
    borderRightWidth: "3px",
    borderRightStyle: "none",
    outlineColor: "rgb(0, 0, 255)",
    outlineWidth: "0px",
    outlineStyle: "none",
  };

  it("ignores border colors when width is 0 or style is none", () => {
    const tokens = extractTokens({ styles: [invisible] });
    expect(tokens.colors.find((c) => c.value === "#ff0000")).toBeUndefined();
    expect(tokens.colors.find((c) => c.value === "#00ff00")).toBeUndefined();
    expect(tokens.colors.find((c) => c.value === "#0000ff")).toBeUndefined();
  });

  it("counts border colors for painted sides", () => {
    const tokens = extractTokens({ styles: [card] });
    const c = tokens.colors.find((x) => x.value === "#e7e5e4");
    expect(c?.roles).toContain("border");
  });
});
