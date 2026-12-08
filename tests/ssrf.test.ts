import { describe, expect, it } from "vitest";
import { assertSafeUrl, isBlockedIp, SsrfError } from "../src/ssrf.js";

describe("isBlockedIp", () => {
  it("blocks RFC1918 and loopback IPv4", () => {
    expect(isBlockedIp("10.0.0.1")).toBe(true);
    expect(isBlockedIp("10.255.255.255")).toBe(true);
    expect(isBlockedIp("172.16.0.1")).toBe(true);
    expect(isBlockedIp("172.31.255.1")).toBe(true);
    expect(isBlockedIp("192.168.1.1")).toBe(true);
    expect(isBlockedIp("127.0.0.1")).toBe(true);
    expect(isBlockedIp("127.255.0.1")).toBe(true);
  });

  it("blocks link-local and cloud metadata", () => {
    expect(isBlockedIp("169.254.169.254")).toBe(true);
    expect(isBlockedIp("169.254.0.1")).toBe(true);
  });

  it("blocks CGNAT and documentation ranges", () => {
    expect(isBlockedIp("100.64.0.1")).toBe(true);
    expect(isBlockedIp("192.0.2.1")).toBe(true);
    expect(isBlockedIp("198.51.100.1")).toBe(true);
    expect(isBlockedIp("203.0.113.1")).toBe(true);
  });

  it("allows public IPv4", () => {
    expect(isBlockedIp("8.8.8.8")).toBe(false);
    expect(isBlockedIp("1.1.1.1")).toBe(false);
    expect(isBlockedIp("93.184.216.34")).toBe(false);
  });

  it("blocks IPv6 loopback, ULA, link-local", () => {
    expect(isBlockedIp("::1")).toBe(true);
    expect(isBlockedIp("::")).toBe(true);
    expect(isBlockedIp("fc00::1")).toBe(true);
    expect(isBlockedIp("fd12:3456:789a::1")).toBe(true);
    expect(isBlockedIp("fe80::1")).toBe(true);
  });

  it("blocks IPv4-mapped private addresses", () => {
    expect(isBlockedIp("::ffff:127.0.0.1")).toBe(true);
    expect(isBlockedIp("::ffff:192.168.0.1")).toBe(true);
    expect(isBlockedIp("::ffff:169.254.169.254")).toBe(true);
  });

  it("allows public IPv6", () => {
    expect(isBlockedIp("2001:4860:4860::8888")).toBe(false);
    expect(isBlockedIp("2606:4700:4700::1111")).toBe(false);
  });
});

describe("assertSafeUrl", () => {
  it("rejects non-http schemes", async () => {
    await expect(assertSafeUrl("file:///etc/passwd")).rejects.toBeInstanceOf(
      SsrfError,
    );
    await expect(assertSafeUrl("ftp://example.com/")).rejects.toBeInstanceOf(
      SsrfError,
    );
  });

  it("rejects URLs with credentials", async () => {
    await expect(
      assertSafeUrl("https://user:pass@example.com/"),
    ).rejects.toBeInstanceOf(SsrfError);
  });

  it("rejects literal private IPs", async () => {
    await expect(assertSafeUrl("http://127.0.0.1/")).rejects.toBeInstanceOf(
      SsrfError,
    );
    await expect(
      assertSafeUrl("http://169.254.169.254/latest/meta-data"),
    ).rejects.toBeInstanceOf(SsrfError);
    await expect(assertSafeUrl("http://192.168.0.5/")).rejects.toBeInstanceOf(
      SsrfError,
    );
  });

  it("rejects metadata hostnames", async () => {
    await expect(
      assertSafeUrl("http://metadata.google.internal/"),
    ).rejects.toBeInstanceOf(SsrfError);
  });

  it("allows public https URLs", async () => {
    const href = await assertSafeUrl("https://example.com/path");
    expect(href).toBe("https://example.com/path");
  });

  it("allows fixture host when FIXTURES_BASE_URL matches", async () => {
    const prev = process.env.FIXTURES_BASE_URL;
    process.env.FIXTURES_BASE_URL = "http://127.0.0.1:4099";
    try {
      const href = await assertSafeUrl("http://127.0.0.1:4099/showcase/");
      expect(href).toContain("127.0.0.1:4099");
    } finally {
      if (prev === undefined) delete process.env.FIXTURES_BASE_URL;
      else process.env.FIXTURES_BASE_URL = prev;
    }
  });
});
