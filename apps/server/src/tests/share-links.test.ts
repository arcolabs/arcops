import { describe, expect, it } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { sql } from 'drizzle-orm';
import {
  createSiteShareLink,
  DEFAULT_SHARE_LINK_SECTIONS,
  isShareLinkExpired,
  maskCustomerEmail,
  parseShareTokenSiteId,
  parseStoredShareLinks,
  recordPublicSiteShareLinkView,
  resolvePublicSiteShareLink,
  revokeSiteShareLink,
  shareLinkAllowsSection,
  shouldMaskShareEmails,
  updateSiteShareLink,
  type ResolvedShareLink,
} from '@/lib/db/site-share-links';
import { TenantError, type RawDb, type TenantScope } from '@/lib/db/internal';
import { authorizeShareTokenRequest, requiredSectionForSharePath } from '@/lib/share-link-auth';

const SRC_ROOT = join(import.meta.dir, '..');

function readSrc(relativePath: string): string {
  return readFileSync(join(SRC_ROOT, relativePath), 'utf8');
}

function flatSrc(relativePath: string): string {
  return readSrc(relativePath).replace(/\s+/g, ' ');
}

function createFakeShareScope(opts: {
  orgSiteIds: number[];
  initialSocialBySite?: Record<number, Record<string, unknown>>;
}): { scope: TenantScope; socialBySite: Record<number, Record<string, unknown>> } {
  const orgSet = new Set(opts.orgSiteIds);
  const socialBySite: Record<number, Record<string, unknown>> = {
    ...(opts.initialSocialBySite ?? {}),
  };

  const extractSiteIdFromSql = (query: unknown): number | null => {
    const chunks = (query as { queryChunks?: unknown[] } | null)?.queryChunks;
    if (!Array.isArray(chunks)) return null;
    for (const chunk of chunks) {
      if (typeof chunk === 'number' && Number.isInteger(chunk) && chunk > 0) {
        return chunk;
      }
      if (
        chunk &&
        typeof chunk === 'object' &&
        'value' in chunk &&
        typeof (chunk as { value?: unknown }).value === 'number'
      ) {
        return (chunk as { value: number }).value;
      }
    }
    return opts.orgSiteIds[0] ?? null;
  };

  const makeTx = () => ({
    execute: async (query: unknown) => {
      const siteId = extractSiteIdFromSql(query);
      if (!siteId || !(siteId in socialBySite)) return [];
      return [{ social: socialBySite[siteId] }];
    },
    insert: () => ({
      values: (vals: { siteId: number; social: Record<string, unknown> }) => ({
        onConflictDoUpdate: async ({ set }: { set: { social: Record<string, unknown> } }) => {
          socialBySite[vals.siteId] = set.social;
        },
      }),
    }),
  });

  const dbLike = {
    select: () => ({
      from: () => ({
        where: async () => {
          const firstId = opts.orgSiteIds[0];
          if (firstId == null || !(firstId in socialBySite)) return [];
          return [{ social: socialBySite[firstId] }];
        },
      }),
    }),
    transaction: async (fn: (tx: any) => Promise<any>) => fn(makeTx()),
  };

  const scope: TenantScope = {
    orgId: 'org_test_share',
    self: {} as any,
    db: dbLike as unknown as RawDb,
    exec: async () => [],
    assertSiteInOrg: async (siteId: number) => {
      if (!orgSet.has(siteId)) {
        throw new TenantError(404, 'not_found', 'Site not found.');
      }
    },
    lockSiteInOrg: async (_tx: any, siteId: number) => {
      if (!orgSet.has(siteId)) {
        throw new TenantError(404, 'not_found', 'Site not found.');
      }
    },
  };

  return { scope, socialBySite };
}

function makeFakePublicResolveDb(opts: {
  siteId: number;
  orgId: string;
  archivedAt?: Date | null;
  social: Record<string, unknown>;
  onUpdate?: (nextSocial: Record<string, unknown>) => void;
}): RawDb {
  const siteRow =
    opts.archivedAt == null
      ? {
          siteId: opts.siteId,
          orgId: opts.orgId,
          siteName: 'Acme Product',
          siteDomain: 'acme.example',
          stripeSecretKey: null,
          social: opts.social,
          logoUrl: null,
        }
      : null;

  return {
    select: () => ({
      from: () => ({
        leftJoin: () => ({
          where: async () => (siteRow ? [siteRow] : []),
        }),
      }),
    }),
    execute: async () => [{ has_gsc: true, has_charges: true, last_event_at: null }],
    transaction: async (fn: (tx: any) => Promise<void>) => {
      let execCount = 0;
      const tx = {
        execute: async () => {
          execCount += 1;
          if (execCount === 1) return opts.archivedAt == null ? [{ id: opts.siteId }] : [];
          return [{ social: opts.social }];
        },
        update: () => ({
          set: (vals: { social: Record<string, unknown> }) => ({
            where: async () => {
              opts.onUpdate?.(vals.social);
            },
          }),
        }),
      };
      await fn(tx);
    },
  } as unknown as RawDb;
}

describe('site share links helpers', () => {
  it('masks customer emails while preserving domain visibility and handling edge cases', () => {
    expect(maskCustomerEmail('alice@example.com')).toBe('al***@example.com');
    expect(maskCustomerEmail('a@example.com')).toBe('a***@example.com');
    expect(maskCustomerEmail('ab@example.com')).toBe('a***@example.com');
    expect(maskCustomerEmail('"alice@corp"@example.com')).toBe('"a***@example.com');
    expect(maskCustomerEmail('alice@')).toBe('al***');
    expect(maskCustomerEmail('notanemail')).toBe('n***');
    expect(maskCustomerEmail('@example.com')).toBe('@***');
    expect(maskCustomerEmail(null)).toBeNull();
    expect(maskCustomerEmail('   ')).toBeNull();
  });

  it('extracts numeric siteId from valid share tokens and rejects malformed tokens', () => {
    expect(parseShareTokenSiteId('s_6_0123456789abcdefghijKLMN')).toBe(6);
    expect(parseShareTokenSiteId('s_f_0123456789abcdefghijKLMN')).toBe(15);
    expect(parseShareTokenSiteId('s_0_0123456789abcdefghijKLMN')).toBeNull();
    expect(parseShareTokenSiteId('s_6_short')).toBeNull();
    expect(parseShareTokenSiteId('invalid')).toBeNull();
  });

  it('maps analytics read endpoints to their required sections and blocks non-shared paths', () => {
    expect(requiredSectionForSharePath('/api/analytics/6/overview')).toBe('traffic');
    expect(requiredSectionForSharePath('/api/analytics/6/realtime')).toBe('traffic');
    expect(requiredSectionForSharePath('/api/analytics/6/recent-visitors')).toBe('traffic');
    expect(requiredSectionForSharePath('/api/analytics/6/visitor-journey')).toBe('traffic');
    expect(requiredSectionForSharePath('/api/analytics/6/flow')).toBe('traffic');
    expect(requiredSectionForSharePath('/api/sites/6/gsc/data')).toBe('search');
    expect(requiredSectionForSharePath('/api/sites/6/bing/data')).toBe('search');
    expect(requiredSectionForSharePath('/api/sites/6/yandex/data')).toBe('search');
    expect(requiredSectionForSharePath('/api/sites/6/yandex/doctor')).toBe('search');
    expect(requiredSectionForSharePath('/api/sites/6/authority/snapshots')).toBe('authority');
    expect(requiredSectionForSharePath('/api/sites/6/authority/placements')).toBe('authority');
    expect(requiredSectionForSharePath('/api/sites/6/campaigns')).toBe('campaigns');
    expect(requiredSectionForSharePath('/api/sites/6/funnels/12')).toBe('funnels');
    expect(requiredSectionForSharePath('/api/sites/6/analytics/revenue')).toBe('revenue');
    expect(requiredSectionForSharePath('/api/analytics/6/revenue-journey')).toBe('revenue');
    expect(requiredSectionForSharePath('/api/analytics/6/attribution-health')).toBe('revenue');

    // Never allowed via share token:
    expect(requiredSectionForSharePath('/api/sites/6/yandex/recrawl')).toBeNull();
    expect(requiredSectionForSharePath('/api/sites/6/inbox/threads')).toBeNull();
    expect(requiredSectionForSharePath('/api/sites/6/social')).toBeNull();
    expect(requiredSectionForSharePath('/api/sites/6/share-links')).toBeNull();
  });

  it('fails closed for email masking and section checks when shareLink is present', () => {
    expect(shouldMaskShareEmails(undefined)).toBe(false);
    expect(shouldMaskShareEmails(null)).toBe(false);
    expect(shouldMaskShareEmails({ maskEmails: true })).toBe(true);
    expect(shouldMaskShareEmails({ maskEmails: false })).toBe(false);
    expect(shouldMaskShareEmails({} as { maskEmails: boolean })).toBe(true);

    expect(shareLinkAllowsSection(undefined, 'revenue')).toBe(true);
    expect(shareLinkAllowsSection({ sections: ['traffic', 'search'] }, 'revenue')).toBe(false);
    expect(shareLinkAllowsSection({ sections: ['traffic', 'revenue'] }, 'revenue')).toBe(true);
    expect(shareLinkAllowsSection({ sections: undefined as any }, 'revenue')).toBe(false);
  });
});

describe('share-link defaults, expiration, and revocation', () => {
  it('defaults newly created links to maskEmails=true and safe sections without revenue', async () => {
    expect(DEFAULT_SHARE_LINK_SECTIONS).not.toContain('revenue');
    const { scope } = createFakeShareScope({ orgSiteIds: [6] });

    const created = await createSiteShareLink(scope, 6, { label: 'Partner link' });
    expect(created.link.maskEmails).toBe(true);
    expect(created.link.sections).toEqual([...DEFAULT_SHARE_LINK_SECTIONS]);
    expect(created.link.sections).not.toContain('revenue');
    expect(created.link.expiresAt).toBeUndefined();

    // Even when revenue is explicitly requested, maskEmails still defaults to true.
    const withRevenue = await createSiteShareLink(scope, 6, {
      label: 'Finance review',
      sections: ['revenue'],
    });
    expect(withRevenue.link.sections).toEqual(['revenue']);
    expect(withRevenue.link.maskEmails).toBe(true);

    // Explicitly empty sections list still fails closed.
    await expect(createSiteShareLink(scope, 6, { sections: [] })).rejects.toMatchObject({
      httpStatus: 422,
      code: 'share_link_sections_required',
    });
  });

  it('validates, updates, and enforces expiration and revocation fail-closed', async () => {
    const { scope, socialBySite } = createFakeShareScope({ orgSiteIds: [6] });

    await expect(createSiteShareLink(scope, 6, { expiresAt: 'not-a-date' })).rejects.toMatchObject({
      httpStatus: 422,
      code: 'share_link_invalid',
    });

    await expect(
      createSiteShareLink(scope, 6, { expiresAt: '2020-01-01T00:00:00.000Z' }),
    ).rejects.toMatchObject({ httpStatus: 422, code: 'share_link_invalid' });

    const futureIso = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString();
    const created = await createSiteShareLink(scope, 6, {
      label: 'Expiring report',
      expiresAt: futureIso,
    });
    expect(created.link.expiresAt).toBe(futureIso);
    expect(isShareLinkExpired(created.link)).toBe(false);

    // Clearing expiration via null removes expiresAt cleanly.
    const cleared = await updateSiteShareLink(scope, 6, {
      uid: created.link.uid,
      expiresAt: null,
    });
    expect(cleared.link.expiresAt).toBeUndefined();
    expect(cleared.link.maskEmails).toBe(true);

    // Revoking removes the link so public resolution returns null; revoking again returns 404.
    const afterRevoke = await revokeSiteShareLink(scope, 6, created.link.uid);
    expect(afterRevoke.links).toHaveLength(0);
    await expect(revokeSiteShareLink(scope, 6, created.link.uid)).rejects.toMatchObject({
      httpStatus: 404,
      code: 'share_link_not_found',
    });

    const resolvedRevoked = await resolvePublicSiteShareLink(
      makeFakePublicResolveDb({
        siteId: 6,
        orgId: 'org_test_share',
        social: socialBySite[6] ?? {},
      }),
      created.link.token,
    );
    expect(resolvedRevoked).toBeNull();
  });

  it('rejects expired and malformed-expiry stored links on public resolution and view tracking', async () => {
    const expiredToken = 's_6_0123456789abcdefghijKLMN';
    const malformedToken = 's_6_abcdefghijklmnopqrstuvwx';
    const nonStringToken = 's_6_1234567890abcdefghijklmn';
    const legacyToken = 's_6_zyxwvutsrqponmlkjihgfedc';

    const storedSocial = {
      _arcops_share_links: [
        {
          uid: 'sl_expired',
          token: expiredToken,
          label: 'Expired',
          sections: ['traffic'],
          expiresAt: '2020-01-01T00:00:00.000Z',
        },
        {
          uid: 'sl_bad_exp',
          token: malformedToken,
          label: 'Bad expiry',
          sections: ['traffic'],
          expiresAt: 'invalid-ts',
        },
        {
          uid: 'sl_non_string_exp',
          token: nonStringToken,
          label: 'Non-string expiry',
          sections: ['traffic'],
          expiresAt: 1700000000,
        },
        {
          uid: 'sl_legacy',
          token: legacyToken,
          label: 'Legacy without expiry or maskEmails',
          sections: ['traffic', 'revenue'],
        },
      ],
    };

    const parsed = parseStoredShareLinks(storedSocial);
    expect(parsed.links[0]?.expiresAt).toBe('2020-01-01T00:00:00.000Z');
    expect(isShareLinkExpired(parsed.links[0]!)).toBe(true);
    expect(isShareLinkExpired(parsed.links[1]!)).toBe(true);
    expect(parsed.links[2]?.expiresAt).toBe('__invalid_expires_at__');
    expect(isShareLinkExpired(parsed.links[2]!)).toBe(true);
    expect(isShareLinkExpired(parsed.links[3]!)).toBe(false);
    expect(parsed.links[3]?.maskEmails).toBe(true);

    let updatedCalled = false;
    const db = makeFakePublicResolveDb({
      siteId: 6,
      orgId: 'org_test_share',
      social: storedSocial,
      onUpdate: () => {
        updatedCalled = true;
      },
    });

    expect(await resolvePublicSiteShareLink(db, expiredToken)).toBeNull();
    expect(await resolvePublicSiteShareLink(db, malformedToken)).toBeNull();
    expect(await resolvePublicSiteShareLink(db, nonStringToken)).toBeNull();
    const resolvedLegacy = await resolvePublicSiteShareLink(db, legacyToken);
    expect(resolvedLegacy?.link.uid).toBe('sl_legacy');
    expect(resolvedLegacy?.link.maskEmails).toBe(true);

    await recordPublicSiteShareLinkView(db, expiredToken);
    await recordPublicSiteShareLinkView(db, malformedToken);
    await recordPublicSiteShareLinkView(db, nonStringToken);
    expect(updatedCalled).toBe(false);
  });

  it('rejects expired links and unauthorized revenue paths in authorizeShareTokenRequest', async () => {
    const token = 's_6_0123456789abcdefghijKLMN';
    const makeResolved = (
      overrides: Partial<ResolvedShareLink['link']> = {},
    ): ResolvedShareLink => ({
      siteId: 6,
      orgId: 'org_test_share',
      siteName: 'Acme',
      siteDomain: 'acme.example',
      siteLogoUrl: null,
      hasGsc: true,
      hasStripe: true,
      lastEventAt: null,
      link: {
        uid: 'sl_1',
        token,
        label: 'Default',
        sections: [...DEFAULT_SHARE_LINK_SECTIONS],
        maskEmails: true,
        defaultRange: '30d',
        createdAt: '2026-11-01T00:00:00.000Z',
        updatedAt: '2026-11-01T00:00:00.000Z',
        ...overrides,
      },
    });

    const expiredRes = await authorizeShareTokenRequest(
      {
        method: 'GET',
        url: '/api/analytics/6/overview',
        headers: { 'x-arcops-share-token': token },
      },
      6,
      { resolve: async () => makeResolved({ expiresAt: '2020-01-01T00:00:00.000Z' }) },
    );
    expect(expiredRes).toMatchObject({
      ok: false,
      httpStatus: 404,
      code: 'share_link_not_found',
    });

    for (const revenuePath of [
      '/api/analytics/6/revenue',
      '/api/analytics/6/revenue-journey',
      '/api/analytics/6/attribution-health',
      '/api/sites/6/analytics/revenue',
    ]) {
      const blocked = await authorizeShareTokenRequest(
        {
          method: 'GET',
          url: revenuePath,
          headers: { 'x-arcops-share-token': token },
        },
        6,
        { resolve: async () => makeResolved() },
      );
      expect(blocked).toMatchObject({
        ok: false,
        httpStatus: 403,
        code: 'share_link_section_forbidden',
      });
    }
  });
});

describe('share-link endpoint & UI privacy hardening contracts', () => {
  it('overview route projects publicSite instead of raw sites row and omits Stripe sums when revenue is excluded', () => {
    const overview = flatSrc('routes/api/analytics/$siteId/overview.ts');
    expect(overview).toContain(
      'const publicSite = { id: site.id, name: site.name, domain: site.domain };',
    );
    expect(overview).toContain('site: publicSite,');
    expect(overview).not.toContain('{ site,');
    expect(overview).toContain(
      "const includeRevenue = shareLinkAllowsSection(req.shareLink, 'revenue');",
    );
    expect(overview).toContain(
      '${includeRevenue ? sql`COALESCE(SUM(ch.amount_cents), 0)` : sql`0`} AS total_revenue',
    );
    expect(overview).toContain(
      '${includeRevenue ? sql`COALESCE(AVG(ch.amount_cents), 0)` : sql`0`} AS avg_value',
    );
    expect(overview).toContain(
      'ORDER BY ${includeRevenue ? sql`conversions DESC, revenue DESC` : sql`conversions DESC, name ASC`}',
    );
  });

  it('flow route and FlowView block converters=1 filtering when revenue is excluded and disable share response caching', () => {
    const flow = flatSrc('routes/api/analytics/$siteId/flow.ts');
    expect(flow).toContain(
      "if (convertersOnly && !shareLinkAllowsSection(req.shareLink, 'revenue'))",
    );
    expect(flow).toContain("code: 'share_link_section_forbidden'");
    expect(flow).toContain("res.setHeader('Vary', 'x-arcops-share-token');");
    expect(flow).toContain(
      "res.setHeader('Cache-Control', req.shareLink ? 'private, no-store' : 'private, max-age=60');",
    );

    const flowView = flatSrc('ui/site-dashboard/flow-view.tsx');
    expect(flowView).toContain(
      'const effectiveConvertersOnly = includeRevenue ? convertersOnly : false;',
    );
    expect(flowView).toContain('{includeRevenue && ( <label className="flow-check">');

    const analyticsView = flatSrc('ui/site-dashboard/analytics-view.tsx');
    expect(analyticsView).toContain(
      '<FlowView workspaceId={workspaceId} siteId={siteId} range={range} includeRevenue={includeRevenue} />',
    );
  });

  it('email-bearing and revenue analytics routes enforce fail-closed share-link helpers', () => {
    for (const rel of [
      'routes/api/analytics/$siteId/visitor-journey.ts',
      'routes/api/analytics/$siteId/revenue-journey.ts',
      'routes/api/analytics/$siteId/attribution-health.ts',
    ]) {
      const src = flatSrc(rel);
      expect(src).toContain('const maskEmails = shouldMaskShareEmails(req.shareLink);');
      expect(src).toContain('maskCustomerEmail(');
    }

    for (const rel of [
      'routes/api/analytics/$siteId/revenue-journey.ts',
      'routes/api/analytics/$siteId/attribution-health.ts',
      'routes/api/analytics/$siteId/revenue.ts',
      'routes/api/sites/$id/analytics/revenue.ts',
    ]) {
      const src = flatSrc(rel);
      expect(src).toContain("if (!shareLinkAllowsSection(req.shareLink, 'revenue'))");
    }

    const campaigns = flatSrc('routes/api/sites/$id/campaigns/index.ts');
    expect(campaigns).toContain(
      "const includeRevenue = shareLinkAllowsSection(req.shareLink, 'revenue');",
    );
    expect(campaigns).toContain(
      '${includeRevenue ? sql`COALESCE(SUM(ch.amount_cents), 0)` : sql`0`} AS revenue',
    );

    const authorityPlacements = flatSrc('routes/api/sites/$id/authority/placements.ts');
    expect(authorityPlacements).toContain(
      "const includeRevenue = shareLinkAllowsSection(req.shareLink, 'revenue');",
    );
    expect(authorityPlacements).toContain('shareLink: isReadOnlyShare');
    expect(authorityPlacements).toContain('includeInternalNotes: !isReadOnlyShare');

    const withAuth = flatSrc('lib/withAuth.ts');
    expect(withAuth).toContain('siteConstraint: requestedSiteId ?? shareAuth.resolved.siteId');
  });

  it('ShareAnalyticsModal uses safe default sections (no revenue), maskEmails=true, and expiration controls', () => {
    const modal = flatSrc('ui/site-dashboard/share-analytics-modal.tsx');
    expect(modal).toContain('DEFAULT_SHARE_LINK_SECTIONS');
    expect(modal).toContain('const [maskEmails, setMaskEmails] = useState(true);');
    expect(modal).toContain('isShareLinkExpired(link)');
    expect(modal).toContain('expiresAt: resolveExpiresAtPayload(expirationChoice)');
    expect(modal).toContain("setExpirationChoice('keep'); setMode('edit');");
    expect(modal).toContain(
      "...(mode === 'edit' ? [{ key: 'keep' as const, label: 'Keep' }] : []),",
    );
  });
});
