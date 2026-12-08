import { describe, expect, it } from "vitest";
import {
  lookupFontsourceId,
  parseFontFacesFromCss,
  resolveFontFaces,
} from "../src/extract/fonts.js";

describe("parseFontFacesFromCss", () => {
  it("parses family, weight, style, unicode-range, and ranked src urls", () => {
    const css = `
      @font-face {
        font-family: "Inter";
        font-style: normal;
        font-weight: 400;
        unicode-range: U+0000-00FF;
        src: url(https://example.com/inter.ttf) format("truetype"),
             url(https://example.com/inter.woff2) format("woff2");
      }
    `;
    const faces = parseFontFacesFromCss(css);
    expect(faces).toHaveLength(1);
    expect(faces[0]!.family).toBe("Inter");
    expect(faces[0]!.weight).toBe("400");
    expect(faces[0]!.style).toBe("normal");
    expect(faces[0]!.unicodeRange).toBe("U+0000-00FF");
    expect(faces[0]!.srcUrls[0]).toContain("inter.woff2");
  });

  it("preserves variable font-weight ranges", () => {
    const css = `@font-face{font-family:"Inter Variable";font-weight:100 900;src:url(https://example.com/inter.woff2) format("woff2");}`;
    const faces = parseFontFacesFromCss(css);
    expect(faces[0]!.weight).toBe("100 900");
  });

  it("resolves relative urls against a base", () => {
    const css = `@font-face{font-family:Foo;src:url(/fonts/foo.woff2) format("woff2");}`;
    const faces = parseFontFacesFromCss(css, "https://worklist.in/app/");
    expect(faces[0]!.srcUrls[0]).toBe("https://worklist.in/fonts/foo.woff2");
  });

  it("skips data: urls", () => {
    const css = `@font-face{font-family:X;src:url(data:font/woff2;base64,AAAA);}`;
    expect(parseFontFacesFromCss(css)).toHaveLength(0);
  });
});

describe("lookupFontsourceId", () => {
  it("maps Inter Variable and Geist aliases to Fontsource ids", () => {
    expect(lookupFontsourceId("Inter")).toBe("inter");
    expect(lookupFontsourceId("Inter Variable")).toBe("inter");
    expect(lookupFontsourceId("Geist")).toBe("geist-sans");
    expect(lookupFontsourceId("Geist Mono")).toBe("geist-mono");
  });
});

describe("resolveFontFaces", () => {
  it("references Fontsource for Inter Variable instead of storing", async () => {
    const resolved = await resolveFontFaces({
      faces: [
        {
          family: "Inter Variable",
          weight: "100 900",
          style: "normal",
          unicodeRange: null,
          srcUrls: ["https://linear.app/cdn-cgi/fonts/inter-var.woff2"],
        },
      ],
      stylesheetUrls: [],
      usedFamilies: ["Inter Variable"],
      documentFonts: [],
    });
    expect(resolved).toHaveLength(1);
    expect(resolved[0]!.face.source).toBe("fontsource");
    expect(resolved[0]!.face.url).toContain(
      "cdn.jsdelivr.net/fontsource/fonts/inter@latest/latin-400-normal.woff2",
    );
    expect(resolved[0]!.buffer).toBeUndefined();
  });

  it("references Google CDN urls without downloading", async () => {
    const g =
      "https://fonts.gstatic.com/s/inter/v18/UcCO3FwrK3iLTeHuS_nVMrMxCp50SjIw2boKoduKmMEVuLyfAZ9hiA.woff2";
    const resolved = await resolveFontFaces({
      faces: [
        {
          family: "Inter",
          weight: "400",
          style: "normal",
          unicodeRange: "U+0000-00FF",
          srcUrls: [g],
        },
      ],
      stylesheetUrls: [],
      usedFamilies: ["Inter"],
      documentFonts: [],
    });
    expect(resolved[0]!.face.source).toBe("google");
    expect(resolved[0]!.face.url).toBe(g);
  });
});
