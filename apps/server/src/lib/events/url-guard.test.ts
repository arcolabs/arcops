// SSRF guard tests (design §11; gate round-1 finding #1). Covers the bypass
// vectors the naive prefix check missed: IPv4-mapped/compatible IPv6, NAT64 /
// 6to4 embeddings, own-domain subdomains, and DNS names resolving (fully or
// partially) to non-public addresses. DNS is injected — no real lookups.
import { describe, expect, test, beforeEach, afterEach } from 'bun:test';

import { assertDeliveryUrlAllowed, type LookupFn } from './url-guard';

const PUBLIC_A = { address: '93.184.216.34', family: 4 };
const PUBLIC_AAAA = { address: '2606:4700:4700::1111', family: 6 };

const lookupWith =
  (answers: Array<{ address: string; family: number }>): LookupFn =>
  async () =>
    answers;
const failingLookup: LookupFn = async () => {
  throw new Error('ENOTFOUND');
};

async function reason(url: string, lookup?: LookupFn): Promise<string | null> {
  try {
    await assertDeliveryUrlAllowed(url, lookup ? { lookup } : undefined);
    return null;
  } catch (err) {
    return (err as Error).message;
  }
}

const savedEnv = process.env.NODE_ENV;
const savedOwnSuffixes = process.env.ARCOPS_OWN_DOMAIN_SUFFIXES;
const savedAllowlist = process.env.ARCOPS_INTERNAL_WEBHOOK_ALLOWLIST;
const savedSelfHosted = process.env.ARCOPS_SELF_HOSTED;
// Object.assign: process.env.NODE_ENV is typed read-only.
const setEnv = (value: string) => Object.assign(process.env, { NODE_ENV: value });
beforeEach(() => {
  setEnv('production'); // strictest mode; dev carve-out tested explicitly
  delete process.env.ARCOPS_OWN_DOMAIN_SUFFIXES;
  delete process.env.ARCOPS_INTERNAL_WEBHOOK_ALLOWLIST;
  delete process.env.ARCOPS_SELF_HOSTED;
});
afterEach(() => {
  setEnv(savedEnv ?? 'test');
  if (savedOwnSuffixes === undefined) delete process.env.ARCOPS_OWN_DOMAIN_SUFFIXES;
  else process.env.ARCOPS_OWN_DOMAIN_SUFFIXES = savedOwnSuffixes;
  if (savedAllowlist === undefined) delete process.env.ARCOPS_INTERNAL_WEBHOOK_ALLOWLIST;
  else process.env.ARCOPS_INTERNAL_WEBHOOK_ALLOWLIST = savedAllowlist;
  if (savedSelfHosted === undefined) delete process.env.ARCOPS_SELF_HOSTED;
  else process.env.ARCOPS_SELF_HOSTED = savedSelfHosted;
});

describe('own-domain rule (exact + subdomains)', () => {
  test('apex and configured alias domains rejected', async () => {
    process.env.ARCOPS_OWN_DOMAIN_SUFFIXES = 'arcops.cc,legacy-alias.example.test,ops.arco.video';
    expect(await reason('https://arcops.cc/hook')).toBe('url_points_to_arcops');
    expect(await reason('https://legacy-alias.example.test/hook')).toBe('url_points_to_arcops');
  });

  test('subdomains of our domains rejected (gate finding: api.arcops.cc)', async () => {
    process.env.ARCOPS_OWN_DOMAIN_SUFFIXES = 'arcops.cc,legacy-alias.example.test,ops.arco.video';
    expect(await reason('https://api.arcops.cc/hook')).toBe('url_points_to_arcops');
    expect(await reason('https://deep.sub.legacy-alias.example.test/hook')).toBe(
      'url_points_to_arcops',
    );
  });

  test('lookalikes are NOT ours — pass to the DNS layer', async () => {
    expect(await reason('https://evil-arcops.cc/hook', lookupWith([PUBLIC_A]))).toBeNull();
    expect(await reason('https://arcops.cc.evil.com/hook', lookupWith([PUBLIC_A]))).toBeNull();
  });

  test('trailing-dot FQDN root form is still own-domain (gate finding: arcops.cc.)', async () => {
    process.env.ARCOPS_OWN_DOMAIN_SUFFIXES = 'arcops.cc,legacy-alias.example.test,ops.arco.video';
    // WHATWG preserves the trailing dot in `hostname` (`arcops.cc.`), which is
    // neither == `arcops.cc` nor ends with `.arcops.cc`. Without normalization
    // the own-domain layer is bypassed and the request reaches DNS, which
    // resolves the FQDN-root form identically to the apex.
    expect(await reason('https://arcops.cc./hook')).toBe('url_points_to_arcops');
    expect(await reason('https://api.arcops.cc./hook')).toBe('url_points_to_arcops');
    expect(await reason('https://legacy-alias.example.test./hook')).toBe('url_points_to_arcops');
    expect(await reason('https://ops.arco.video./hook')).toBe('url_points_to_arcops');
    // Multiple trailing dots are not a real hostname form, but stripping is
    // idempotent and must still classify as own-domain rather than pass.
    expect(await reason('https://arcops.cc../hook')).toBe('url_points_to_arcops');
  });

  test('trailing-dot lookalikes are NOT ours — pass to the DNS layer', async () => {
    // Stripping the trailing dot must not turn a lookalike into an own-domain
    // hit; the trailing-dot form behaves identically to the dotless form above.
    expect(await reason('https://evil-arcops.cc./hook', lookupWith([PUBLIC_A]))).toBeNull();
    expect(await reason('https://arcops.cc.evil.com./hook', lookupWith([PUBLIC_A]))).toBeNull();
    // A legitimate external apex registered with a trailing dot still resolves
    // and is allowed: DNS treats `example.com.` and `example.com` as the same
    // name, and `isOwnDomain('example.com')` is false.
    expect(await reason('https://example.com./hook', lookupWith([PUBLIC_A]))).toBeNull();
  });
});

describe('allowOwnDomain bypass (github-publish production readback)', () => {
  test('own-domain trailing-dot form still bypasses when explicitly permitted', async () => {
    // github-publish.ts passes allowOwnDomain:true for the production readback
    // URL, which may be arcops itself; the trailing-dot form must NOT throw
    // url_points_to_arcops, and the returned URL must be passed through
    // verbatim (normalization is comparison-only, not mutating the URL).
    const url = await assertDeliveryUrlAllowed('https://arcops.cc./hook', {
      allowOwnDomain: true,
      lookup: lookupWith([PUBLIC_A]),
    });
    expect(url.hostname).toBe('arcops.cc.');
  });
});

describe('IP literal classification', () => {
  test('private/loopback/link-local IPv4 rejected', async () => {
    expect(await reason('https://10.1.2.3/hook')).toBe('url_points_to_internal_network');
    expect(await reason('https://127.0.0.1/hook')).toBe('url_points_to_internal_network');
    expect(await reason('https://172.16.0.9/hook')).toBe('url_points_to_internal_network');
    expect(await reason('https://192.168.1.1/hook')).toBe('url_points_to_internal_network');
    expect(await reason('https://169.254.169.254/latest/meta-data')).toBe(
      'url_points_to_internal_network',
    );
    expect(await reason('https://100.64.0.1/hook')).toBe('url_points_to_internal_network');
    expect(await reason('https://0.0.0.0/hook')).toBe('url_points_to_internal_network');
  });

  test('WHATWG URL canonicalization cannot smuggle IPv4 (decimal/short forms)', async () => {
    // Node normalizes 2130706433 -> 127.0.0.1 and 127.1 -> 127.0.0.1 before we see the host.
    expect(await reason('https://2130706433/hook')).toBe('url_points_to_internal_network');
    expect(await reason('https://127.1/hook')).toBe('url_points_to_internal_network');
  });

  test('IPv4-mapped IPv6 rejected (gate finding: [::ffff:127.0.0.1] -> [::ffff:7f00:1])', async () => {
    expect(await reason('https://[::ffff:127.0.0.1]/hook')).toBe('url_points_to_internal_network');
    expect(await reason('https://[::ffff:7f00:1]/hook')).toBe('url_points_to_internal_network');
    expect(await reason('https://[::ffff:a00:1]/hook')).toBe('url_points_to_internal_network'); // 10.0.0.1
    expect(await reason('https://[::ffff:c0a8:101]/hook')).toBe('url_points_to_internal_network'); // 192.168.1.1
  });

  test('IPv4-compatible, NAT64 and 6to4 embeddings classified by their embedded IPv4', async () => {
    expect(await reason('https://[::7f00:1]/hook')).toBe('url_points_to_internal_network'); // compat 127.0.0.1
    expect(await reason('https://[64:ff9b::7f00:1]/hook')).toBe('url_points_to_internal_network'); // NAT64
    expect(await reason('https://[64:ff9b::a9fe:a9fe]/hook')).toBe(
      'url_points_to_internal_network',
    ); // NAT64 169.254.169.254
    expect(await reason('https://[2002:7f00:1::]/hook')).toBe('url_points_to_internal_network'); // 6to4
    expect(await reason('https://[2002:a00:1::]/hook')).toBe('url_points_to_internal_network'); // 6to4 10.0.0.1
  });

  test('plain IPv6 non-public ranges rejected', async () => {
    expect(await reason('https://[::1]/hook')).toBe('url_points_to_internal_network');
    expect(await reason('https://[::]/hook')).toBe('url_points_to_internal_network');
    expect(await reason('https://[fd00::1]/hook')).toBe('url_points_to_internal_network');
    expect(await reason('https://[fe80::1]/hook')).toBe('url_points_to_internal_network');
    expect(await reason('https://[ff02::1]/hook')).toBe('url_points_to_internal_network');
    expect(await reason('https://[2001:db8::1]/hook')).toBe('url_points_to_internal_network');
  });

  test('IANA reserved and documentation IPv6 ranges rejected', async () => {
    for (const address of [
      '100::1',
      '2001:2::1',
      '2001:10::1',
      '2001:20::1',
      '3fff::1',
      '64:ff9b:1::1',
      '5f00::1',
    ]) {
      expect(await reason(`https://[${address}]/hook`)).toBe('url_points_to_internal_network');
    }
  });

  test('public IP literals allowed without any DNS lookup', async () => {
    // failing lookup proves literals never touch DNS.
    expect(await reason('https://93.184.216.34/hook', failingLookup)).toBeNull();
    expect(await reason('https://[2606:4700:4700::1111]/hook', failingLookup)).toBeNull();
    expect(await reason('https://[::ffff:5db8:d822]/hook', failingLookup)).toBeNull(); // mapped public 93.184.216.34
  });
});

describe('DNS layer', () => {
  test('hostname resolving to a private address rejected (gate finding)', async () => {
    expect(
      await reason(
        'https://rebind.example.com/hook',
        lookupWith([{ address: '10.0.0.5', family: 4 }]),
      ),
    ).toBe('url_points_to_internal_network');
    expect(
      await reason(
        'https://rebind6.example.com/hook',
        lookupWith([{ address: 'fd00::1', family: 6 }]),
      ),
    ).toBe('url_points_to_internal_network');
  });

  test('ANY non-public answer poisons the whole set', async () => {
    expect(
      await reason(
        'https://mixed.example.com/hook',
        lookupWith([PUBLIC_A, { address: '127.0.0.1', family: 4 }]),
      ),
    ).toBe('url_points_to_internal_network');
    expect(
      await reason(
        'https://mixed6.example.com/hook',
        lookupWith([PUBLIC_AAAA, { address: '::1', family: 6 }]),
      ),
    ).toBe('url_points_to_internal_network');
  });

  test('all-public answers allowed', async () => {
    expect(
      await reason('https://good.example.com/hook', lookupWith([PUBLIC_A, PUBLIC_AAAA])),
    ).toBeNull();
  });

  test('unresolvable hostname rejected (never a working endpoint)', async () => {
    expect(await reason('https://no-such-host.invalid/hook', failingLookup)).toBe(
      'url_dns_unresolvable',
    );
    expect(await reason('https://empty.example.com/hook', lookupWith([]))).toBe(
      'url_dns_unresolvable',
    );
  });

  test('localhost the NAME resolves to loopback -> rejected in production', async () => {
    expect(
      await reason('https://localhost/hook', lookupWith([{ address: '127.0.0.1', family: 4 }])),
    ).toBe('url_points_to_internal_network');
  });
});

describe('protocol + dev carve-out', () => {
  test('non-https rejected in production', async () => {
    expect(await reason('http://good.example.com/hook', lookupWith([PUBLIC_A]))).toBe(
      'url_must_be_https',
    );
    expect(await reason('http://localhost:8080/hook')).toBe('url_must_be_https');
  });

  test('outside production, http://localhost (the name) is tolerated for mocks', async () => {
    setEnv('test');
    expect(await reason('http://localhost:8080/hook')).toBeNull();
    // …but literal loopback stays rejected even in dev (http literal dies at
    // the protocol layer; https reaches the classifier).
    expect(await reason('https://127.0.0.1:8080/hook')).toBe('url_points_to_internal_network');
  });

  test('outside production, Clash fake-ip DNS is allowed for hostnames only', async () => {
    setEnv('development');
    expect(
      await reason(
        'https://open.feishu.cn/hook',
        lookupWith([{ address: '198.18.0.34', family: 4 }]),
      ),
    ).toBeNull();
    expect(await reason('https://198.18.0.34/hook')).toBe('url_points_to_internal_network');

    setEnv('production');
    expect(
      await reason(
        'https://open.feishu.cn/hook',
        lookupWith([{ address: '198.18.0.34', family: 4 }]),
      ),
    ).toBe('url_points_to_internal_network');
  });

  test('garbage input', async () => {
    expect(await reason('not a url')).toBe('invalid_url');
  });

  test('edge.arcops.cc ingest host is explicitly allowlisted without weakening other arcops.cc hosts', async () => {
    expect(await reason('https://edge.arcops.cc/v1/events', lookupWith([PUBLIC_A]))).toBeNull();
    expect(await reason('https://edge.arcops.cc./v1/events', lookupWith([PUBLIC_A]))).toBeNull();
    // Still obeys private/loopback IP protection even when hostname is allowlisted.
    expect(
      await reason(
        'https://edge.arcops.cc/v1/events',
        lookupWith([{ address: '127.0.0.1', family: 4 }]),
      ),
    ).toBe('url_points_to_internal_network');
    // Apex and other subdomains stay blocked.
    expect(await reason('https://arcops.cc/v1/events')).toBe('url_points_to_arcops');
    expect(await reason('https://evil.arcops.cc/v1/events')).toBe('url_points_to_arcops');
    expect(await reason('https://sub.edge.arcops.cc/v1/events')).toBe('url_points_to_arcops');
  });

  test('ARCOPS_INTERNAL_WEBHOOK_ALLOWLIST and ARCOPS_SELF_HOSTED control internal webhook host allowlist', async () => {
    process.env.ARCOPS_SELF_HOSTED = '1';
    expect(await reason('https://edge.arcops.cc/v1/events')).toBe('url_points_to_arcops');

    process.env.ARCOPS_INTERNAL_WEBHOOK_ALLOWLIST = 'ingest.arcops.cc';
    expect(await reason('https://ingest.arcops.cc/v1/events', lookupWith([PUBLIC_A]))).toBeNull();
    expect(await reason('https://edge.arcops.cc/v1/events')).toBe('url_points_to_arcops');
  });
});
