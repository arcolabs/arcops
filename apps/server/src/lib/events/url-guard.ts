// SSRF discipline (design §11): endpoint URLs must not point back at arcops
// itself or at internal network ranges — "拒绝 endpoint URL 解析到 arcops
// 自身域名/内网段". Three layers, applied at BOTH write time (endpoint
// create/update) and delivery time (every transport call):
//   1. own-domain: the host itself or any subdomain of our own domains
//      (arcops.cc / configured ARCOPS_OWN_DOMAIN_SUFFIXES) — `api.arcops.cc`
//      is as much "ourselves" as the apex.
//   2. IP literals: canonical byte-level classification. Node's WHATWG URL
//      already normalizes `http://2130706433/` -> `127.0.0.1` and
//      `[::ffff:127.0.0.1]` -> `[::ffff:7f00:1]`, so we parse the canonical
//      form — including IPv4-mapped/compatible IPv6, NAT64 (64:ff9b::/96)
//      and 6to4 (2002::/16) embeddings, which otherwise smuggle a private
//      IPv4 past a naive prefix check.
//   3. DNS: non-literal hosts are resolved (A+AAAA); if ANY resolved address
//      is non-public the URL is rejected. A hostname we cannot resolve is
//      rejected too (it can never be a working endpoint).
// Remaining documented gap (TOCTOU): DNS answers can change between this
// check and the TCP connect (rebinding). Fully closing that requires
// connecting to the validated address with Host/SNI pinned — out of scope
// here; the 10s timeout + no-redirect discipline bound the blast radius.
import { lookup as dnsLookup } from 'node:dns/promises';
import { isSelfHostedMode } from '@/lib/auth-policy';

const DEFAULT_OWN_DOMAIN_SUFFIXES = ['arcops.cc', 'ops.arco.video'];
// Configured internal webhook allowlist hosts (e.g. dedicated ingest edge in
// cloud mode). SSRF safety is still enforced downstream by scheme, credential,
// and IP checks.
const DEFAULT_INTERNAL_WEBHOOK_ALLOWLIST = ['edge.arcops.cc'];

function parseCsvHosts(raw: string | undefined): string[] {
  if (!raw) return [];
  return raw
    .split(',')
    .map((s) => s.trim().toLowerCase().replace(/\.+$/g, ''))
    .filter(Boolean);
}

function getOwnDomainSuffixes(): string[] {
  const fromEnv = parseCsvHosts(process.env.ARCOPS_OWN_DOMAIN_SUFFIXES);
  const base =
    process.env.ARCOPS_OWN_DOMAIN_SUFFIXES !== undefined ? fromEnv : DEFAULT_OWN_DOMAIN_SUFFIXES;
  const set = new Set(base);
  for (const urlEnv of [
    process.env.APP_URL,
    process.env.BETTER_AUTH_URL,
    process.env.PUBLIC_APP_URL,
  ]) {
    if (!urlEnv) continue;
    try {
      const host = new URL(urlEnv).hostname.toLowerCase().replace(/\.+$/g, '');
      if (host && host !== 'localhost' && !isIpLiteral(host)) {
        set.add(host);
      }
    } catch {
      // ignore malformed URL env overrides
    }
  }
  return [...set];
}

function getInternalWebhookAllowlist(): Set<string> {
  if (process.env.ARCOPS_INTERNAL_WEBHOOK_ALLOWLIST !== undefined) {
    return new Set(parseCsvHosts(process.env.ARCOPS_INTERNAL_WEBHOOK_ALLOWLIST));
  }
  if (isSelfHostedMode()) {
    return new Set();
  }
  return new Set(DEFAULT_INTERNAL_WEBHOOK_ALLOWLIST);
}

// Injectable for tests — the guard must be exercisable without real DNS.
export type LookupFn = (host: string) => Promise<Array<{ address: string; family: number }>>;

const defaultLookup: LookupFn = async (host) => {
  const results = await dnsLookup(host, { all: true, verbatim: true });
  return results.map((r) => ({ address: r.address, family: r.family }));
};

const DNS_TIMEOUT_MS = 5_000;

async function resolveAll(host: string, lookup: LookupFn) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      lookup(host),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('dns_timeout')), DNS_TIMEOUT_MS);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

// ── IP classification (canonical bytes, no string prefix guessing) ──────

function parseIpv4(host: string): [number, number, number, number] | null {
  const m = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (!m) return null;
  const octets: [number, number, number, number] = [
    Number(m[1]),
    Number(m[2]),
    Number(m[3]),
    Number(m[4]),
  ];
  return octets.every((o) => o <= 255) ? octets : null;
}

function isNonPublicIpv4(a: number, b: number): boolean {
  if (a === 0 || a === 10 || a === 127) return true; // "this" network / RFC1918 / loopback
  if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT 100.64/10
  if (a === 169 && b === 254) return true; // link-local
  if (a === 172 && b >= 16 && b <= 31) return true; // RFC1918
  if (a === 192 && b === 168) return true; // RFC1918
  if (a === 192 && b === 0) return true; // 192.0.0/24 protocol assignments + 192.0.2/24 TEST-NET-1
  if (a === 198 && (b === 18 || b === 19)) return true; // benchmarking 198.18/15
  if (a === 198 && b === 51) return true; // TEST-NET-2
  if (a === 203 && b === 0) return true; // TEST-NET-3
  if (a >= 224) return true; // multicast 224/4 + reserved 240/4
  return false;
}

function isClashFakeIp(address: string): boolean {
  const v4 = parseIpv4(address);
  return Boolean(v4 && v4[0] === 198 && (v4[1] === 18 || v4[1] === 19));
}

// Parses an IPv6 literal (canonical or mixed) into 16 bytes. Handles '::'
// compression and an embedded dotted-quad tail. Returns null when the input
// is not an IPv6 literal.
function parseIpv6(raw: string): Uint8Array | null {
  let addr = raw.toLowerCase();
  if (!addr.includes(':')) return null;
  const v4 = addr.match(/(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (v4) {
    const octets = [Number(v4[1]), Number(v4[2]), Number(v4[3]), Number(v4[4])];
    if (octets.some((o) => o > 255)) return null;
    const hex = octets.map((o) => o.toString(16).padStart(2, '0'));
    addr = `${addr.slice(0, v4.index)}${hex[0]}${hex[1]}:${hex[2]}${hex[3]}`;
  }
  const halves = addr.split('::');
  if (halves.length > 2) return null;
  const head = halves[0] ? halves[0].split(':') : [];
  const tail = halves.length === 2 ? (halves[1] ? halves[1].split(':') : []) : null;
  if (tail === null && head.length !== 8) return null;
  if (tail !== null && head.length + tail.length > 8) return null;
  const fill = tail === null ? 0 : 8 - head.length - tail.length;
  const parts = tail === null ? head : [...head, ...Array<string>(fill).fill('0'), ...tail];
  if (parts.length !== 8) return null;
  const bytes = new Uint8Array(16);
  for (let i = 0; i < 8; i++) {
    if (!/^[0-9a-f]{1,4}$/.test(parts[i])) return null;
    const v = parseInt(parts[i], 16);
    bytes[i * 2] = v >> 8;
    bytes[i * 2 + 1] = v & 0xff;
  }
  return bytes;
}

function isNonPublicIpv6(b: Uint8Array): boolean {
  const zerosUpTo = (n: number) => b.subarray(0, n).every((x) => x === 0);
  const hasPrefix = (prefix: readonly number[], bits: number) => {
    const wholeBytes = Math.floor(bits / 8);
    const remainder = bits % 8;
    for (let i = 0; i < wholeBytes; i++) if (b[i] !== prefix[i]) return false;
    if (remainder === 0) return true;
    const mask = 0xff << (8 - remainder);
    return (b[wholeBytes]! & mask) === (prefix[wholeBytes]! & mask);
  };
  // ::/128 unspecified and ::1/128 loopback.
  if (zerosUpTo(15) && (b[15] === 0 || b[15] === 1)) return true;
  // IPv4-compatible (::a.b.c.d) and IPv4-mapped (::ffff:a.b.c.d) — classify
  // the embedded tail as IPv4. (:: and ::1 were handled above.)
  if (zerosUpTo(10) && ((b[10] === 0 && b[11] === 0) || (b[10] === 0xff && b[11] === 0xff))) {
    return isNonPublicIpv4(b[12], b[13]);
  }
  // NAT64 well-known prefix 64:ff9b::/96 — embedded IPv4 in the tail.
  if (
    b[0] === 0x00 &&
    b[1] === 0x64 &&
    b[2] === 0xff &&
    b[3] === 0x9b &&
    b.subarray(4, 12).every((x) => x === 0)
  ) {
    return isNonPublicIpv4(b[12], b[13]);
  }
  // Additional NAT64 local-use prefix (RFC 6052 / RFC 8215). It is not
  // globally routable, even when the embedded IPv4 happens to be public.
  if (hasPrefix([0x00, 0x64, 0xff, 0x9b, 0x00, 0x01], 48)) return true;
  // 6to4 2002::/16 — embedded IPv4 in bytes 2-5.
  if (b[0] === 0x20 && b[1] === 0x02) return isNonPublicIpv4(b[2], b[3]);
  if ((b[0] & 0xfe) === 0xfc) return true; // ULA fc00::/7
  if (b[0] === 0xfe && (b[1] & 0xc0) === 0x80) return true; // link-local fe80::/10
  if (b[0] === 0xff) return true; // multicast ff00::/8
  // IANA special-purpose IPv6 ranges that are not global unicast. These are
  // easy to miss with only ULA/link-local/docs checks and must be rejected
  // before a pinned connection is attempted (RFC 6666, RFC 5180, RFC 4843,
  // RFC 9637 and the IANA special-purpose registry).
  if (hasPrefix([0x01, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00], 64)) return true; // 0100::/64 discard-only
  if (hasPrefix([0x20, 0x01, 0x00, 0x02, 0x00, 0x00], 48)) return true; // 2001:2::/48 benchmarking
  if (hasPrefix([0x20, 0x01, 0x00, 0x10], 28)) return true; // 2001:10::/28 ORCHID
  if (hasPrefix([0x20, 0x01, 0x00, 0x20], 28)) return true; // 2001:20::/28 ORCHIDv2
  if (hasPrefix([0x20, 0x01, 0x0d, 0xb8], 32)) return true; // 2001:db8::/32 docs
  if (hasPrefix([0x3f, 0xff, 0x00], 20)) return true; // 3fff::/20 docs
  if (hasPrefix([0x5f, 0x00], 16)) return true; // 5f00::/16 SRv6 SID local-use space
  return false;
}

// True when the address string is a non-public IP literal (v4 or v6). Not an
// IP literal at all -> false (hostnames are the DNS layer's job).
export function isNonPublicIpLiteral(address: string): boolean {
  const bare = address.replace(/^\[|\]$/g, '').toLowerCase();
  const v4 = parseIpv4(bare);
  if (v4) return isNonPublicIpv4(v4[0], v4[1]);
  const v6 = parseIpv6(bare);
  if (v6) return isNonPublicIpv6(v6);
  return false;
}

function isIpLiteral(bareHost: string): boolean {
  return parseIpv4(bareHost) !== null || parseIpv6(bareHost) !== null;
}

function isOwnDomain(bareHost: string): boolean {
  const host = bareHost.toLowerCase().replace(/\.+$/g, '');
  if (getInternalWebhookAllowlist().has(host)) return false;
  return getOwnDomainSuffixes().some((d) => host === d || host.endsWith(`.${d}`));
}

export type ResolvedDeliveryAddress = { address: string; family: number };

export type ValidatedDeliveryTarget = {
  url: URL;
  addresses: ResolvedDeliveryAddress[];
};

// Resolves and validates a delivery URL, returning the parsed URL alongside
// the validated public IP addresses (when applicable) so callers can pin
// connections and close the DNS-rebinding TOCTOU gap.
export async function resolveValidatedDeliveryUrl(
  rawUrl: string,
  opts?: { lookup?: LookupFn; allowOwnDomain?: boolean; allowHttp?: boolean },
): Promise<ValidatedDeliveryTarget> {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new Error('invalid_url');
  }
  const bareHost = url.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  const isLocalhostName = bareHost === 'localhost';
  const devLocalhost = process.env.NODE_ENV !== 'production' && isLocalhostName;
  if (url.protocol !== 'https:' && !(opts?.allowHttp && url.protocol === 'http:')) {
    if (!(devLocalhost && url.protocol === 'http:')) {
      throw new Error('url_must_be_https');
    }
  }
  // WHATWG preserves a trailing dot in `hostname` (FQDN root label, e.g.
  // `arcops.cc.`), which is neither == `arcops.cc` nor ends with `.arcops.cc`,
  // so the raw form slips past `isOwnDomain`. Strip it for this comparison
  // only — DNS treats `<name>.` and `<name>` as the same name and IP literals
  // never end in a dot, so downstream layers are unaffected.
  if (isOwnDomain(bareHost.replace(/\.+$/g, '')) && opts?.allowOwnDomain !== true)
    throw new Error('url_points_to_arcops');
  // Dev/test carve-out: the explicit name `localhost` is allowed outside
  // production (mock consumer servers). Everything else — including every IP
  // literal form of loopback — goes through full classification.
  if (devLocalhost) return { url, addresses: [] };
  if (isIpLiteral(bareHost)) {
    if (isNonPublicIpLiteral(bareHost)) throw new Error('url_points_to_internal_network');
    const family = parseIpv4(bareHost) ? 4 : 6;
    return { url, addresses: [{ address: bareHost, family }] }; // public literal: nothing to resolve
  }
  // Hostname: resolve and require EVERY answer to be a public address.
  let addresses: Array<{ address: string; family: number }>;
  try {
    addresses = await resolveAll(bareHost, opts?.lookup ?? defaultLookup);
  } catch {
    throw new Error('url_dns_unresolvable');
  }
  if (addresses.length === 0) throw new Error('url_dns_unresolvable');
  // Clash/mihomo fake-ip DNS maps public hostnames into 198.18/15 and
  // reverses them inside its TUN. Accept that representation only for a
  // hostname in local development, and only when every DNS answer is fake-ip.
  // A user-provided 198.18.x.x literal remains blocked by the literal branch.
  const devClashFakeIp =
    process.env.NODE_ENV !== 'production' &&
    addresses.every((answer) => isClashFakeIp(answer.address));
  if (
    !devClashFakeIp &&
    addresses.some(
      (a) => isNonPublicIpLiteral(a.address) || !isIpLiteral(a.address.replace(/^\[|\]$/g, '')),
    )
  ) {
    throw new Error('url_points_to_internal_network');
  }
  return { url, addresses };
}

// Throws Error with a short reason when the URL is not an allowed delivery
// target. https-only in production; http://localhost (the NAME — literals
// like 127.0.0.1 stay rejected everywhere) is tolerated outside production
// for local dev/tests.
export async function assertDeliveryUrlAllowed(
  rawUrl: string,
  opts?: { lookup?: LookupFn; allowOwnDomain?: boolean; allowHttp?: boolean },
): Promise<URL> {
  const validated = await resolveValidatedDeliveryUrl(rawUrl, opts);
  return validated.url;
}

// For logs/errors: never print a full endpoint URL (it is a credential) —
// print the host only.
export function urlHost(rawUrl: string): string {
  try {
    return new URL(rawUrl).host;
  } catch {
    return '(unparseable)';
  }
}
