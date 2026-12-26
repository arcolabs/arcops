// §8.3.2 ② - per-org rate-limit isolation unit tests.
//
// Proves the core tenant-isolation property the issue acceptance asks for
// ("限流单测（org 维度隔离）"): two orgs NEVER share a rate-limit bucket, so a
// runaway agent exhausting org A's budget cannot degrade org B. Pure logic -
// no DATABASE_URL, no module mocks - so this file is safe alongside the mocked
// tenant.test.ts (bun runs every test file in one process).
import { describe, it, expect, beforeEach } from 'bun:test';
import { rateLimit, rateLimitOrg, rateLimitOrgApi, __resetRateLimiterForTests } from './rate-limit';

beforeEach(() => __resetRateLimiterForTests());

describe('rateLimitOrg: org-dimension isolation (§8.3.2 ②)', () => {
  it('shares the configured API budget across REST and MCP callers', () => {
    const previous = process.env.ORG_API_RATE_LIMIT_PER_MIN;
    process.env.ORG_API_RATE_LIMIT_PER_MIN = '1';
    try {
      expect(rateLimitOrgApi('org-a')?.allowed).toBe(true);
      expect(rateLimitOrgApi('org-a')?.allowed).toBe(false);
      expect(rateLimitOrgApi('org-b')?.allowed).toBe(true);
    } finally {
      if (previous === undefined) delete process.env.ORG_API_RATE_LIMIT_PER_MIN;
      else process.env.ORG_API_RATE_LIMIT_PER_MIN = previous;
    }
  });

  it("org A exhausting its budget does not consume org B's bucket", () => {
    const opts = { limit: 3, windowMs: 60_000 };
    // Org A burns its full budget.
    for (let i = 0; i < 3; i++) {
      expect(rateLimitOrg('org-a', 'api', opts).allowed).toBe(true);
    }
    // Org A is now rate-limited (4th request denied, 0 remaining).
    const aOver = rateLimitOrg('org-a', 'api', opts);
    expect(aOver.allowed).toBe(false);
    expect(aOver.remaining).toBe(0);

    // Org B is UNAFFECTED - its first request still succeeds with a full bucket.
    const bFirst = rateLimitOrg('org-b', 'api', opts);
    expect(bFirst.allowed).toBe(true);
    expect(bFirst.remaining).toBe(2);
  });

  it('namespaces keys by org: same bucket tag, two orgs stay separate', () => {
    const opts = { limit: 1, windowMs: 60_000 };
    expect(rateLimitOrg('org-a', 'api', opts).allowed).toBe(true);
    expect(rateLimitOrg('org-a', 'api', opts).allowed).toBe(false); // a exhausted
    expect(rateLimitOrg('org-b', 'api', opts).allowed).toBe(true); // b independent
  });

  it('different buckets under the same org are independent', () => {
    const opts = { limit: 1, windowMs: 60_000 };
    expect(rateLimitOrg('org-a', 'api', opts).allowed).toBe(true);
    expect(rateLimitOrg('org-a', 'api', opts).allowed).toBe(false);
    // A different use-case bucket (e.g. the emit storm guard) under the same
    // org has its own budget - exhausting the api bucket doesn't starve it.
    expect(rateLimitOrg('org-a', 'emit:email_sent', opts).allowed).toBe(true);
  });

  it('one org at its limit while N others remain untouched', () => {
    const opts = { limit: 2, windowMs: 60_000 };
    rateLimitOrg('org-a', 'api', opts);
    rateLimitOrg('org-a', 'api', opts);
    expect(rateLimitOrg('org-a', 'api', opts).allowed).toBe(false);
    for (const other of ['org-b', 'org-c', 'org-d', 'org-e']) {
      expect(rateLimitOrg(other, 'api', opts).allowed).toBe(true);
    }
  });
});

describe('rateLimit (core token-bucket)', () => {
  it('counts within the window and reports remaining/reset', () => {
    const r1 = rateLimit('k', { limit: 2, windowMs: 60_000 });
    expect(r1.allowed).toBe(true);
    expect(r1.remaining).toBe(1);
    const r2 = rateLimit('k', { limit: 2, windowMs: 60_000 });
    expect(r2.allowed).toBe(true);
    expect(r2.remaining).toBe(0);
    const r3 = rateLimit('k', { limit: 2, windowMs: 60_000 });
    expect(r3.allowed).toBe(false);
    expect(r3.remaining).toBe(0);
    expect(r3.resetMs).toBeGreaterThan(0);
  });

  it('distinct keys are independent buckets', () => {
    const opts = { limit: 1, windowMs: 60_000 };
    expect(rateLimit('a', opts).allowed).toBe(true);
    expect(rateLimit('a', opts).allowed).toBe(false);
    expect(rateLimit('b', opts).allowed).toBe(true);
  });
});
