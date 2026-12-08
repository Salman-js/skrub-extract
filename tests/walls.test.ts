import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { detectWall } from "../src/extract/walls.js";

const packageRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
);

function fixture(rel: string): string {
  return readFileSync(path.join(packageRoot, rel), "utf8");
}

function titleOf(html: string): string | null {
  return html.match(/<title>([^<]+)<\/title>/i)?.[1] ?? null;
}

function stripTags(html: string): string {
  return html
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

describe("detectWall", () => {
  it("detects cloudflare-style bot protection (strong title+text)", () => {
    const result = detectWall({
      title: "Just a moment...",
      visibleText: "Checking your browser before accessing example.com",
      passwordFieldsInViewport: 0,
      iframeMarkers: [],
      hostname: "example.com",
    });
    expect(result?.kind).toBe("bot_protection");
    expect(result?.message).toBe("example.com blocked our capture browser");
  });

  it("detects challenge iframes as a strong signal", () => {
    const result = detectWall({
      title: "Example",
      visibleText: "Loading",
      passwordFieldsInViewport: 0,
      iframeMarkers: [
        "https://challenges.cloudflare.com/cdn-cgi/challenge-platform",
      ],
      hostname: "shop.example",
    });
    expect(result?.kind).toBe("bot_protection");
  });

  it("detects Pinterest-style Access Denied from visible text", () => {
    const html = fixture("fixtures/sites/bot-block-pinterest/index.html");
    const result = detectWall({
      title: titleOf(html),
      visibleText: stripTags(html),
      passwordFieldsInViewport: 0,
      interactiveInViewport: 0,
      httpStatus: 403,
      hostname: "www.pinterest.com",
    });
    expect(result?.kind).toBe("bot_protection");
    expect(result?.message).toBe("pinterest.com blocked our capture browser");
  });

  it("detects sparse x.com-style Log in / Sign up wall", () => {
    const html = fixture("fixtures/sites/login-wall-x/index.html");
    const result = detectWall({
      title: titleOf(html),
      visibleText: stripTags(html),
      passwordFieldsInViewport: 0,
      interactiveInViewport: 2,
      httpStatus: 200,
      hostname: "x.com",
    });
    expect(result?.kind).toBe("login_wall");
    expect(result?.message).toBe("x.com requires a login to view");
  });

  it("detects login wall from strong copy + password", () => {
    const html = fixture("fixtures/sites/login-wall/index.html");
    const result = detectWall({
      title: titleOf(html),
      visibleText: "Sign in to continue Please log in to access this page.",
      passwordFieldsInViewport: 1,
      interactiveInViewport: 3,
      hostname: "app.example.com",
    });
    expect(result?.kind).toBe("login_wall");
  });

  it("FALSE POSITIVE: hidden reCAPTCHA markup must not fail content pages", () => {
    const html = fixture("fixtures/sites/fp-recaptcha-footer/index.html");
    const result = detectWall({
      title: titleOf(html),
      visibleText: stripTags(html),
      passwordFieldsInViewport: 0,
      interactiveInViewport: 6,
      // Intentionally NOT passing bodyHtml — walls must not scan it.
      httpStatus: 200,
      hostname: "acme.example",
    });
    expect(result).toBeNull();
  });

  it("FALSE POSITIVE: Forgot password in hidden modal must not fail", () => {
    const html = fixture("fixtures/sites/fp-forgot-password-modal/index.html");
    // Simulate visible text only (hidden modal not in innerText when display:none/hidden)
    const visible =
      "Docs Getting started Install the CLI authenticate with your org and push your first project. " +
      "This guide walks through configuration environments and secrets. Continue reading about deployments. " +
      "Next steps Create a project Connect a repository Deploy a preview";
    const result = detectWall({
      title: titleOf(html),
      visibleText: visible,
      passwordFieldsInViewport: 0, // hidden password not in viewport
      interactiveInViewport: 5,
      httpStatus: 200,
      hostname: "docs.example",
    });
    expect(result).toBeNull();
  });

  it("FALSE POSITIVE: title containing Login with rich content must not fail", () => {
    const html = fixture("fixtures/sites/fp-login-title-content/index.html");
    const result = detectWall({
      title: titleOf(html),
      visibleText: stripTags(html),
      passwordFieldsInViewport: 0,
      interactiveInViewport: 4,
      httpStatus: 200,
      hostname: "security.example",
    });
    expect(result).toBeNull();
  });

  it("returns null for normal showcase content", () => {
    const result = detectWall({
      title: "Skrub Fixture Showcase",
      visibleText:
        "Measured styles from a live page Buttons, inputs, cards, badges and motion. ".repeat(
          8,
        ),
      passwordFieldsInViewport: 0,
      interactiveInViewport: 12,
      httpStatus: 200,
    });
    expect(result).toBeNull();
  });

  it("403 + low content counts as two signals → bot protection", () => {
    const result = detectWall({
      title: "Error",
      visibleText: "Denied",
      passwordFieldsInViewport: 0,
      httpStatus: 403,
      hostname: "cdn.example.com",
    });
    expect(result?.kind).toBe("bot_protection");
  });
});
