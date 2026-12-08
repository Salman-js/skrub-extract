import { lookup } from "node:dns/promises";
import { isIP } from "node:net";

/**
 * SSRF guard: only http(s), resolve DNS, block private / loopback / link-local /
 * metadata / unique-local addresses. Call again on every redirect hop.
 */

export class SsrfError extends Error {
  readonly kind = "ssrf" as const;

  constructor(message: string) {
    super(message);
    this.name = "SsrfError";
  }
}

function parseIpv4(ip: string): number[] | null {
  const parts = ip.split(".");
  if (parts.length !== 4) return null;
  const nums = parts.map((p) => Number(p));
  if (nums.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return null;
  return nums;
}

function parseIpv6Expanded(ip: string): number[] | null {
  // Normalize IPv4-mapped / dotted tail first via URL-less expand.
  let raw = ip.toLowerCase();
  if (raw.startsWith("[") && raw.endsWith("]")) {
    raw = raw.slice(1, -1);
  }

  // Handle IPv4-mapped IPv6 (::ffff:a.b.c.d)
  const v4Tail = raw.match(/:(\d{1,3}(?:\.\d{1,3}){3})$/);
  if (v4Tail) {
    const v4 = parseIpv4(v4Tail[1]!);
    if (!v4) return null;
    const hexTail = v4.map((n) => n.toString(16).padStart(2, "0")).join("");
    raw =
      raw.slice(0, -v4Tail[1]!.length) +
      hexTail.slice(0, 4) +
      ":" +
      hexTail.slice(4);
  }

  if (raw.includes("::")) {
    const [left, right] = raw.split("::");
    const leftParts = left ? left.split(":") : [];
    const rightParts = right ? right.split(":") : [];
    const missing = 8 - leftParts.length - rightParts.length;
    if (missing < 0) return null;
    const filled = [
      ...leftParts,
      ...Array.from({ length: missing }, () => "0"),
      ...rightParts,
    ];
    if (filled.length !== 8) return null;
    raw = filled.join(":");
  }

  const groups = raw.split(":");
  if (groups.length !== 8) return null;
  const nums: number[] = [];
  for (const g of groups) {
    if (!/^[0-9a-f]{1,4}$/i.test(g)) return null;
    nums.push(parseInt(g, 16));
  }
  return nums;
}

/** True if the address must not be fetched by the capture worker. */
export function isBlockedIp(ip: string): boolean {
  const version = isIP(ip);
  if (version === 4) {
    const parts = parseIpv4(ip);
    if (!parts) return true;
    const [a, b] = parts;

    // 0.0.0.0/8
    if (a === 0) return true;
    // 10.0.0.0/8
    if (a === 10) return true;
    // 127.0.0.0/8 loopback
    if (a === 127) return true;
    // 169.254.0.0/16 link-local (includes AWS/GCP metadata 169.254.169.254)
    if (a === 169 && b === 254) return true;
    // 172.16.0.0/12
    if (a === 172 && b >= 16 && b <= 31) return true;
    // 192.168.0.0/16
    if (a === 192 && b === 168) return true;
    // 100.64.0.0/10 carrier-grade NAT
    if (a === 100 && b >= 64 && b <= 127) return true;
    // 192.0.0.0/24 IETF protocol assignments
    if (a === 192 && b === 0 && parts[2]! === 0) return true;
    // 192.0.2.0/24, 198.51.100.0/24, 203.0.113.0/24 documentation
    if (a === 192 && b === 0 && parts[2]! === 2) return true;
    if (a === 198 && b === 51 && parts[2]! === 100) return true;
    if (a === 203 && b === 0 && parts[2]! === 113) return true;
    // 198.18.0.0/15 benchmarking
    if (a === 198 && (b === 18 || b === 19)) return true;
    // 224.0.0.0/4 multicast, 240.0.0.0/4 reserved
    if (a >= 224) return true;
    return false;
  }

  if (version === 6) {
    const groups = parseIpv6Expanded(ip);
    if (!groups) return true;
    const [g0, g1] = groups;

    // :: and ::1
    if (groups.every((g) => g === 0)) return true;
    if (
      groups[0] === 0 &&
      groups[1] === 0 &&
      groups[2] === 0 &&
      groups[3] === 0 &&
      groups[4] === 0 &&
      groups[5] === 0 &&
      groups[6] === 0 &&
      groups[7] === 1
    ) {
      return true;
    }

    // IPv4-mapped ::ffff:x.x.x.x — check embedded v4
    if (
      groups[0] === 0 &&
      groups[1] === 0 &&
      groups[2] === 0 &&
      groups[3] === 0 &&
      groups[4] === 0 &&
      groups[5] === 0xffff
    ) {
      const a = (groups[6]! >> 8) & 0xff;
      const b = groups[6]! & 0xff;
      const c = (groups[7]! >> 8) & 0xff;
      const d = groups[7]! & 0xff;
      return isBlockedIp(`${a}.${b}.${c}.${d}`);
    }

    // fe80::/10 link-local
    if (g0! >= 0xfe80 && g0! <= 0xfebf) return true;
    // fc00::/7 unique local
    if (g0! >= 0xfc00 && g0! <= 0xfdff) return true;
    // ff00::/8 multicast
    if (g0! >= 0xff00 && g0! <= 0xffff) return true;
    // 2001:db8::/32 documentation
    if (g0 === 0x2001 && g1 === 0xdb8) return true;
    // 100::/64 discard-only
    if (
      g0 === 0x0100 &&
      g1 === 0 &&
      groups[2] === 0 &&
      groups[3] === 0
    ) {
      return true;
    }
    return false;
  }

  // Unparseable — treat as blocked.
  return true;
}

function assertHttpUrl(raw: string): URL {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new SsrfError(`Invalid URL: ${raw}`);
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new SsrfError(`Only http/https URLs are allowed (got ${url.protocol})`);
  }
  if (url.username || url.password) {
    throw new SsrfError("URLs with credentials are not allowed");
  }
  if (!url.hostname) {
    throw new SsrfError("URL hostname is required");
  }
  return url;
}

async function resolveHostAddresses(hostname: string): Promise<string[]> {
  // Literal IP — no DNS.
  if (isIP(hostname)) {
    return [hostname];
  }

  try {
    const results = await lookup(hostname, { all: true, verbatim: true });
    if (!results.length) {
      throw new SsrfError(`DNS lookup returned no addresses for ${hostname}`);
    }
    return results.map((r) => r.address);
  } catch (err) {
    if (err instanceof SsrfError) throw err;
    const message = err instanceof Error ? err.message : String(err);
    throw new SsrfError(`DNS lookup failed for ${hostname}: ${message}`);
  }
}

/** Options for SSRF checks (fixtures / local CLI). */
export interface SsrfOptions {
  /** Allow private/loopback addresses (dev/fixtures only). */
  allowPrivateUrls?: boolean;
  /** Extra hostnames allowed even when private (lowercase). */
  allowPrivateHosts?: string[];
  /** When set, that URL's hostname is allowlisted (e.g. fixture server). */
  fixturesBaseUrl?: string;
}

function splitHosts(raw: string | undefined): string[] {
  return (raw ?? "")
    .split(",")
    .map((h) => h.trim().toLowerCase())
    .filter(Boolean);
}

function resolveSsrfOptions(options?: SsrfOptions): Required<SsrfOptions> {
  return {
    allowPrivateUrls:
      options?.allowPrivateUrls ??
      process.env.EXTRACT_ALLOW_PRIVATE_URLS === "true",
    allowPrivateHosts:
      options?.allowPrivateHosts ??
      splitHosts(process.env.EXTRACT_ALLOW_PRIVATE_HOSTS),
    fixturesBaseUrl:
      options?.fixturesBaseUrl ?? process.env.FIXTURES_BASE_URL ?? "",
  };
}

/** Dev/test escape hatch for fixture servers (never metadata hosts). */
function isPrivateHostAllowed(
  hostname: string,
  options?: SsrfOptions,
): boolean {
  const opts = resolveSsrfOptions(options);
  const allowed = new Set(opts.allowPrivateHosts);
  if (opts.fixturesBaseUrl) {
    try {
      allowed.add(new URL(opts.fixturesBaseUrl).hostname.toLowerCase());
    } catch {
      // ignore malformed fixtures base
    }
  }
  if (opts.allowPrivateUrls || allowed.has(hostname.toLowerCase())) {
    return true;
  }
  return false;
}

/**
 * Validate URL scheme and ensure every resolved address is public.
 * Returns the normalized href.
 */
export async function assertSafeUrl(
  url: string,
  options?: SsrfOptions,
): Promise<string> {
  const parsed = assertHttpUrl(url);
  const host = parsed.hostname;

  // Block obvious metadata hostnames even if they resolve publicly somehow.
  const blockedHosts = new Set([
    "metadata.google.internal",
    "metadata",
    "kubernetes.default",
    "kubernetes.default.svc",
  ]);
  if (blockedHosts.has(host.toLowerCase())) {
    throw new SsrfError(`Blocked hostname: ${host}`);
  }

  const allowPrivate = isPrivateHostAllowed(host, options);
  const addresses = await resolveHostAddresses(host);
  for (const addr of addresses) {
    if (isBlockedIp(addr) && !allowPrivate) {
      throw new SsrfError(
        `Blocked address ${addr} for host ${host} (private/loopback/link-local)`,
      );
    }
  }

  return parsed.href;
}
