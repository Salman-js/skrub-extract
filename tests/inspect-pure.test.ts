import { describe, expect, it } from "vitest";
import {
  assembleComponent,
  contentHashId,
  diffStatesAgainstBaseline,
  documentToClient,
  InspectError,
  matchTaggedElement,
  parseInspectRequest,
  scoreCandidate,
  scrollTargetForPoint,
  type InspectedElement,
} from "../src/capture/inspect.js";
import type { DomElementSnapshot } from "../src/types.js";

function snap(partial: Partial<DomElementSnapshot> = {}): DomElementSnapshot {
  return {
    id: "el_1",
    tagName: "button",
    role: null,
    className: "btn primary",
    idAttr: null,
    type: null,
    nameAttr: null,
    href: null,
    textSample: "Get started",
    htmlSnippet: "<button>Get started</button>",
    depth: 4,
    box: { x: 100, y: 200, width: 120, height: 40 },
    styles: { color: "rgb(255, 255, 255)", backgroundColor: "rgb(0, 0, 0)" },
    disabled: false,
    visible: true,
    selector: '[data-skrub-id="el_1"]',
    ...partial,
  };
}

function inspected(partial: Partial<InspectedElement> = {}): InspectedElement {
  return {
    snapshot: snap(),
    stableSelector: '[data-skrub-id="el_1"]',
    taggedId: "el_1",
    children: [],
    ...partial,
  };
}

describe("scroll / coordinate helpers", () => {
  it("centers the document point in the viewport", () => {
    expect(scrollTargetForPoint(640, 3000, { width: 1280, height: 800 })).toEqual({
      scrollX: 0,
      scrollY: 2600,
    });
    expect(scrollTargetForPoint(10, 10, { width: 1280, height: 800 })).toEqual({
      scrollX: 0,
      scrollY: 0,
    });
  });

  it("converts document coords to client coords using the real scroll", () => {
    expect(documentToClient(300, 2900, { scrollX: 0, scrollY: 2600 })).toEqual({
      clientX: 300,
      clientY: 300,
    });
  });
});

describe("parseInspectRequest", () => {
  it("accepts skrubId and validates viewport/expect", () => {
    const req = parseInspectRequest({
      key: "el_1",
      skrubId: "el_1",
      viewport: { width: 1280, height: 800 },
      expect: { tagName: "BUTTON", box: { x: 1, y: 2, width: 3, height: 4 } },
    });
    expect(req.skrubId).toBe("el_1");
    expect(req.viewport).toEqual({ width: 1280, height: 800 });
    expect(req.expect?.tagName).toBe("button");
    expect(req.expect?.box?.width).toBe(3);
  });

  it("accepts bare coordinates", () => {
    const req = parseInspectRequest({ x: 12.5, y: 99 });
    expect(req.skrubId).toBeNull();
    expect(req.x).toBe(12.5);
  });

  it("rejects requests with no target and ignores absurd viewports", () => {
    expect(() => parseInspectRequest({})).toThrow(InspectError);
    expect(() => parseInspectRequest({ x: 1 })).toThrow(InspectError);
    expect(parseInspectRequest({ skrubId: "a", viewport: { width: 5, height: 5 } }).viewport).toBeNull();
  });
});

describe("matching re-tagged elements", () => {
  const expectBtn = {
    tagName: "button",
    className: "btn primary",
    textSample: "Get started",
    box: { x: 100, y: 200, width: 120, height: 40 },
  };

  it("scores same-tag, same-text, same-position highest and rejects other tags", () => {
    expect(scoreCandidate(snap(), expectBtn)).toBe(9);
    expect(scoreCandidate(snap({ tagName: "a" }), expectBtn)).toBe(0);
  });

  it("keeps the nominal id when it still matches", () => {
    const els = [snap({ id: "el_1" }), snap({ id: "el_2", textSample: "Other", box: { x: 0, y: 900, width: 5, height: 5 } })];
    expect(matchTaggedElement(els, "el_1", expectBtn)?.id).toBe("el_1");
  });

  it("re-finds the element when ids shifted", () => {
    const els = [
      snap({ id: "el_1", tagName: "p", textSample: "Intro" }),
      snap({ id: "el_2" }),
    ];
    expect(matchTaggedElement(els, "el_1", expectBtn)?.id).toBe("el_2");
  });

  it("returns null when nothing plausible exists, nominal when no expectation", () => {
    const els = [snap({ id: "el_5", tagName: "p", textSample: "x" })];
    expect(matchTaggedElement(els, "el_1", expectBtn)).toBeNull();
    expect(matchTaggedElement(els, "el_5", null)?.id).toBe("el_5");
  });
});

describe("diffStatesAgainstBaseline", () => {
  it("drops unchanged states and keeps only changed keys", () => {
    const baseline = { color: "red", width: "100px" };
    const out = diffStatesAgainstBaseline(
      {
        hover: { color: "blue", width: "100px" },
        focus: { color: "red", width: "100px" },
        disabled: { color: "red" },
      },
      baseline,
    );
    expect(out.hover).toEqual({ color: "blue" });
    expect(out.focus).toBeUndefined();
    expect(out.disabled).toEqual({ color: "red" });
  });
});

describe("assembleComponent", () => {
  it("uses the requested skrub id and builds states from pseudo styles", () => {
    const c = assembleComponent({
      el: inspected(),
      requestedId: "el_1",
      stateStyles: { hover: { backgroundColor: "rgb(30, 30, 30)" } },
    });
    expect(c.id).toBe("el_1");
    expect(c.kind).toBe("button");
    expect(c.picked).toBe(true);
    expect(c.states.map((s) => s.name)).toEqual(["default", "hover"]);
    expect(c.states[1]?.styles.backgroundColor).toBe("rgb(30, 30, 30)");
    expect(c.selector).toBe('[data-skrub-id="el_1"]');
  });

  it("mints a stable content-hash id for untagged elements", () => {
    const el = inspected({
      taggedId: null,
      stableSelector: "main > div:nth-of-type(2)",
      snapshot: snap({ tagName: "div", className: "card", textSample: "Hi" }),
    });
    const a = assembleComponent({ el });
    const b = assembleComponent({ el });
    expect(a.id).toMatch(/^ins_[0-9a-f]{12}$/);
    expect(a.id).toBe(b.id);
    const moved = inspected({
      taggedId: null,
      stableSelector: "main > div:nth-of-type(2)",
      snapshot: snap({ tagName: "div", className: "card", textSample: "Hi", box: { x: 0, y: 0, width: 9, height: 9 } }),
    });
    expect(assembleComponent({ el: moved }).id).not.toBe(a.id);
    expect(contentHashId({ tagName: "div", selector: "x", box: { x: 0, y: 0, width: 1, height: 1 } })).toMatch(/^ins_/);
  });
});

