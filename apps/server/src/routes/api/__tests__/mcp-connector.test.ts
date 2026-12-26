import { describe, expect, mock, test } from 'bun:test';

// Match repo unit-test convention so importing routes never requires DATABASE_URL.
mock.module('@/db/client', () => ({ db: {} }));

const { FORBIDDEN_MONETIZATION_PATTERN } = await import('@/lib/mcp');
const { createMcpConnectorHandler } = await import('@/routes/api/mcp/connector');
const { createMcpHandler } = await import('@/routes/api/mcp');
const { OPS_PULSE_APP_URI, OPS_PULSE_MIME_TYPE } = await import('@/lib/mcp-app');
const { TenantError } = await import('@/lib/db/tenant');

const EXPECTED_CURATED_TOOLS = [
  'get_ops_pulse',
  'get_product_metrics',
  'get_search_health',
  'get_product_context',
  'list_support_threads',
  'get_support_thread',
  'draft_support_reply',
  'list_authority_placements',
  'check_integration_health',
  'site_memory_rules',
  'manage_ops_issues',
  'get_growth_attribution',
  'draft_social_post',
  'manage_product_setup',
] as const;

async function callJsonRpc(
  handler: (req: Request) => Promise<Response>,
  url: string,
  token: string,
  payload: Record<string, unknown>,
) {
  const response = await handler(
    new Request(url, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${token}`,
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify(payload),
    }),
  );
  const text = await response.text();
  const dataLine = text.split('\n').find((line) => line.startsWith('data: '));
  const json = dataLine ? JSON.parse(dataLine.slice(6)) : JSON.parse(text);
  return { status: response.status, headers: response.headers, json };
}

function makeFakePortfolioOverview() {
  return {
    summary: {
      total_products: 1,
      net_revenue_30d_cents: 125000,
      gross_revenue_30d_cents: 130000,
      mrr_cents: 49000,
      charge_count_30d: 12,
      unread_threads: 1,
      open_threads: 2,
      pending_approvals_count: 1,
      open_issues_count: 1,
      critical_issues_count: 0,
      in_progress_issues_count: 0,
      verifying_issues_count: 0,
      online_runtimes: 1,
      total_runtimes: 1,
    },
    products: [
      {
        id: 10,
        name: 'ClipForge',
        domain: 'clipforge.app',
        logo_url: null,
        net_revenue_30d_cents: 125000,
        gross_revenue_30d_cents: 130000,
        mrr_cents: 49000,
        charge_count_30d: 12,
        has_payments: true,
        visitors_7d: 420,
        pageviews_7d: 980,
        gsc_clicks_30d: 150,
        gsc_impressions_30d: 4200,
        has_tracker: true,
        has_gsc: true,
        open_threads: 2,
        unread_threads: 1,
        pending_approvals: 1,
        open_issues_count: 1,
        critical_issues_count: 0,
        warning_issues_count: 1,
        oauth_health: 'ok' as const,
        email_health: 'ok' as const,
        telegram_health: 'unconfigured' as const,
        daemon_health: 'online' as const,
        fact_sheet_health: 'ok' as const,
        setup_completed: 4,
        setup_total: 4 as const,
        auto_draft_enabled: false,
      },
    ],
    pending_approvals: [
      {
        draft_id: 77,
        thread_id: 301,
        site_id: 10,
        site_name: 'ClipForge',
        site_domain: 'clipforge.app',
        site_logo_url: null,
        channel: 'email' as const,
        visibility: 'private' as const,
        subject: 'Export question',
        customer_label: 'Alex',
        customer_email: 'alex@example.com',
        draft_preview: 'Hi Alex, your export is ready.',
        draft_body: 'Hi Alex, your export is ready.',
        investigation_summary: 'Checked job log.',
        latest_inbound_text: 'Where is my export?',
        draft_source: 'cli',
        safety_flags: [],
        created_at: '2026-12-25T10:00:00.000Z',
      },
    ],
  };
}

function makeFakeTenantDb(overrides: Record<string, any> = {}) {
  const calls: Array<{ method: string; args: unknown[] }> = [];
  const tdb = {
    orgId: 'org-test',
    assertSiteInOrg: async (siteId: number) => {
      calls.push({ method: 'assertSiteInOrg', args: [siteId] });
      if (siteId === 999) {
        throw new TenantError(404, 'not_found', 'Site not found.');
      }
    },
    recordMcpToolCall: async (entry: unknown) => {
      calls.push({ method: 'recordMcpToolCall', args: [entry] });
    },
    getWorkspacePortfolioOverview: async () => {
      calls.push({ method: 'getWorkspacePortfolioOverview', args: [] });
      return makeFakePortfolioOverview();
    },
    siteWithSignals: async (siteId: number) => ({
      id: siteId,
      name: 'ClipForge',
      domain: 'clipforge.app',
      has_stripe: true,
      has_gsc: true,
    }),
    sessionAggregatesByRange: async () => [
      {
        visitors_now: 420,
        visitors_prev: 380,
        sessions_now: 610,
        sessions_prev: 540,
        pageviews_now: 980,
        pageviews_prev: 900,
        engaged_sessions_now: 400,
        avg_duration_now: 72.4,
        last_at: '2026-12-25T12:00:00.000Z',
      },
    ],
    visitorSparklineByRange: async () => [{ d: '2026-12-25', v: 65 }],
    mrrBySite: async () => [
      { committed_cents: 49000, past_due_cents: 0, trialing_cents: 0, active_subs: 10 },
    ],
    mtdChargesBySite: async () => [{ gross_cents: 130000, charge_count: 12 }],
    mtdRefundsBySite: async () => [
      { refund_cents: 5000, dispute_withdrawn_cents: 0, dispute_reversed_cents: 0 },
    ],
    churnBySite: async () => [{ active_at_start: 10, canceled_this_month: 1 }],
    lastChargeBySite: async () => [{ last_charge_at: '2026-12-25T09:00:00.000Z' }],
    gscEvidenceOverview30d: async () => ({
      gsc_property: 'sc-domain:clipforge.app',
      clicks: 150,
      impressions: 4200,
    }),
    seoAudit: () => ({
      get: async () => ({
        fetchedAt: '2026-12-25T00:00:00.000Z',
        rankedKeywordsTotal: 42,
        referringDomains: 18,
        backlinks: 95,
        brokenBacklinks: 1,
        domainRank: 28,
        findings: [],
        technical: { aiCrawlers: [{ bot: 'OAI-SearchBot', allowed: true }] },
      }),
    }),
    listOrganicOpportunities: async () => [],
    listSiteLearnedRules: async () => [{ uid: 'slr_1', text: 'Keep replies concise.' }],
    createSiteLearnedRule: async (_siteId: number, text: string) => ({ uid: 'slr_2', text }),
    deleteSiteLearnedRule: async (_siteId: number, uid: string) => ({ uid }),
    inboxQueue: async () => ({
      rows: [{ id: 301, site_id: 10, subject: 'Export question' }],
      hasMore: false,
      counts: { open: 1, waiting: 0, snoozed: 0, closed: 0 },
    }),
    listSiteAuthorityPlacements: async () => ({
      siteDomain: 'clipforge.app',
      placements: [],
      unclaimedChannels: [],
      summary: {
        total: 0,
        live: 0,
        dofollowLive: 0,
        submitted: 0,
        lost: 0,
        rejected: 0,
        unclaimed: 0,
        referralSessions28d: 0,
      },
    }),
    listOpsIssues: async (opts: any = {}) => {
      calls.push({ method: 'listOpsIssues', args: [opts] });
      return {
        issues: [
          {
            id: 501,
            issue_uid: 'iss_501',
            site_id: opts.siteId ?? 10,
            site_name: 'ClipForge',
            site_domain: 'clipforge.app',
            site_logo_url: null,
            kind: 'manual',
            severity: opts.severity ?? 'warning',
            status: 'open',
            fingerprint: 'manual:501',
            title: 'Check checkout latency',
            summary: 'Elevated p95 latency observed on checkout API.',
            evidence_json: {},
            verification_mode: 'manual',
            verification_result_json: null,
            claimed_by_type: null,
            claimed_by_label: null,
            claimed_at: null,
            pr_url: null,
            resolution_note: null,
            verifying_since: null,
            verify_after: null,
            snoozed_until: null,
            first_seen_at: '2026-12-25T10:00:00.000Z',
            last_seen_at: '2026-12-25T10:00:00.000Z',
            resolved_at: null,
            created_at: '2026-12-25T10:00:00.000Z',
            updated_at: '2026-12-25T10:00:00.000Z',
          },
        ],
        counts: { attention: 1, in_progress: 0, verifying: 0, resolved: 0 },
      };
    },
    createOpsIssue: async (input: any) => {
      calls.push({ method: 'createOpsIssue', args: [input] });
      return {
        created: true,
        issue: {
          id: 502,
          issue_uid: 'iss_502',
          site_id: input.siteId,
          site_name: 'ClipForge',
          site_domain: 'clipforge.app',
          kind: input.kind,
          severity: input.severity,
          status: 'open',
          title: input.title,
          summary: input.summary,
          evidence_json: input.evidenceJson ?? {},
        },
      };
    },
    createSiteSocialDraft: async (siteId: number, input: any) => {
      calls.push({ method: 'createSiteSocialDraft', args: [siteId, input] });
      return {
        state: {},
        post: {
          uid: 'sp_101',
          platform: input.platform ?? 'x',
          status: 'draft',
          tweets: input.tweets,
          campaignSlug: input.campaignSlug ?? null,
          createdAt: '2026-12-25T12:00:00.000Z',
        },
      };
    },
    listSiteShareLinks: async (siteId: number) => {
      calls.push({ method: 'listSiteShareLinks', args: [siteId] });
      return {
        links: [
          {
            uid: 'sl_existing',
            token: 's_b_existingtoken',
            label: 'Investor Snapshot',
            sections: ['traffic', 'revenue'],
            maskEmails: true,
            defaultRange: '30d',
            createdAt: '2026-12-20T00:00:00.000Z',
            updatedAt: '2026-12-20T00:00:00.000Z',
          },
        ],
      };
    },
    createSiteShareLink: async (siteId: number, input: any) => {
      calls.push({ method: 'createSiteShareLink', args: [siteId, input] });
      const link = {
        uid: 'sl_created',
        token: 's_b_newtoken123',
        label: input?.label || 'Shared report #2',
        sections: ['traffic', 'revenue', 'search'],
        maskEmails: true,
        defaultRange: '30d',
        createdAt: '2026-12-25T12:00:00.000Z',
        updatedAt: '2026-12-25T12:00:00.000Z',
      };
      return { link, links: [link] };
    },
    createSite: async (input: any) => {
      calls.push({ method: 'createSite', args: [input] });
      return {
        id: 25,
        name: input.name,
        domain: input.domain,
        orgId: 'org-test',
        userId: input.userId,
      };
    },
    ...overrides,
  };
  return { tdb, calls };
}

function makeFakeDraftDb(initial: {
  siteDomain?: string;
  channel?: 'email' | 'telegram';
  visibility?: 'private' | 'public_group';
  draftBody?: string;
  draftApprovalStatus?: string;
}) {
  const inserted: any[] = [];
  const updated: any[] = [];
  const siteRow = { id: 10, domain: initial.siteDomain ?? 'clipforge.app' };
  const threadRow = {
    id: 301,
    channel: initial.channel ?? 'email',
    visibility: initial.visibility ?? 'private',
    tgBotId: null,
    tgUsername: initial.channel === 'telegram' ? 'customer_tg' : null,
  };
  const draftRow = {
    id: 77,
    siteId: 10,
    threadId: 301,
    bodyText: initial.draftBody ?? 'Hi Alex, your export is ready.',
    approvalStatus: initial.draftApprovalStatus ?? 'pending_approval',
    source: 'cli',
    sentAt: null,
    createdAt: new Date('2026-12-25T10:00:00.000Z'),
  };
  let selectCall = 0;

  const fakeDb = {
    select: () => ({
      from: () => ({
        where: () => ({
          limit: async () => {
            selectCall += 1;
            if (selectCall === 1) return [siteRow];
            if (selectCall === 2) return [threadRow];
            return [draftRow];
          },
        }),
      }),
    }),
    insert: () => ({
      values: (val: any) => {
        inserted.push(val);
        return {
          returning: async () => [
            {
              id: 88,
              ...val,
              createdAt: new Date('2026-12-25T11:00:00.000Z'),
            },
          ],
        };
      },
    }),
    update: () => ({
      set: (patch: any) => {
        updated.push(patch);
        return {
          where: () => ({
            returning: async () => [{ id: draftRow.id }],
          }),
        };
      },
    }),
  };

  return { fakeDb, inserted, updated };
}

function oauthReadOk(orgRole: string | null = 'member') {
  return async () => ({
    ok: true as const,
    orgId: 'org-test',
    baUserId: 'ba-user-1',
    legacyUserId: 42,
    email: 'ops@clipforge.app',
    clientId: 'client-claude',
    tokenId: 'tok-read-1',
    orgRole,
    scopes: ['arcops:read', 'openid', 'email'],
    scope: 'read' as const,
    resource: 'https://arcops.cc/api/mcp/connector',
    expiresAt: new Date(Date.now() + 3600_000),
  });
}

function oauthWriteOk(orgRole: string | null = 'owner') {
  return async () => ({
    ok: true as const,
    orgId: 'org-test',
    baUserId: 'ba-user-1',
    legacyUserId: 42,
    email: 'ops@clipforge.app',
    clientId: 'client-claude',
    tokenId: 'tok-1',
    orgRole,
    scopes: ['arcops:read', 'arcops:write', 'openid', 'email'],
    scope: 'write' as const,
    resource: 'https://arcops.cc/api/mcp/connector',
    expiresAt: new Date(Date.now() + 3600_000),
  });
}

function oauthManageOk(orgRole: string | null = 'owner') {
  return async () => ({
    ok: true as const,
    orgId: 'org-test',
    baUserId: 'ba-user-1',
    legacyUserId: 42,
    email: 'ops@clipforge.app',
    clientId: 'client-claude',
    tokenId: 'tok-manage-1',
    orgRole,
    scopes: ['arcops:read', 'arcops:write', 'arcops:manage', 'openid', 'email'],
    scope: 'write' as const,
    resource: 'https://arcops.cc/api/mcp/connector',
    expiresAt: new Date(Date.now() + 3600_000),
  });
}

describe('Remote MCP Connector (/api/mcp/connector)', () => {
  test('GET and HEAD return 200 JSON discovery metadata; OPTIONS returns 204', async () => {
    const handler = createMcpConnectorHandler();
    const getRes = await handler(
      new Request('https://arcops.cc/api/mcp/connector', { method: 'GET' }),
    );
    expect(getRes.status).toBe(200);
    const meta = await getRes.json();
    expect(meta.auth).toBe('oauth2.1');
    expect(meta.resource_metadata).toBe(
      'https://arcops.cc/.well-known/oauth-protected-resource/api/mcp/connector',
    );
    expect(meta.docs).toBe('https://arcops.cc/docs/connector');

    const headRes = await handler(
      new Request('https://arcops.cc/api/mcp/connector', { method: 'HEAD' }),
    );
    expect(headRes.status).toBe(200);

    const optRes = await handler(
      new Request('https://arcops.cc/api/mcp/connector', { method: 'OPTIONS' }),
    );
    expect(optRes.status).toBe(204);
  });

  test('unauthenticated POST returns 401 with WWW-Authenticate resource_metadata header', async () => {
    const handler = createMcpConnectorHandler({
      resolveOAuthTokenFn: async () => ({
        ok: false,
        status: 401,
        error: 'invalid_token',
        errorDescription: 'Missing Bearer access token',
        wwwAuthenticate:
          'Bearer resource_metadata="https://arcops.cc/.well-known/oauth-protected-resource/api/mcp/connector"',
      }),
    });

    const res = await handler(
      new Request('https://arcops.cc/api/mcp/connector', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
      }),
    );
    expect(res.status).toBe(401);
    expect(res.headers.get('www-authenticate')).toContain('resource_metadata=');
    expect(res.headers.get('www-authenticate')).toContain(
      '/.well-known/oauth-protected-resource/api/mcp/connector',
    );
    expect(res.headers.get('cache-control')).toBe('no-store');
  });

  test('exposes exact 14 zero-destructive curated tools + 1 app-only tool, full annotations, zero monetization copy, and no mika_memory_rules', async () => {
    const { tdb } = makeFakeTenantDb();
    const handler = createMcpConnectorHandler({
      resolveOAuthTokenFn: oauthWriteOk(),
      forOrgFn: () => tdb as any,
      featureAllowedForOrgIdFn: async () => true,
      rateLimitOrgApiFn: () => null,
      logAuditFn: async () => ({}) as any,
    });

    const listRes = await callJsonRpc(handler, 'https://arcops.cc/api/mcp/connector', 'tok', {
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/list',
      params: {},
    });
    expect(listRes.status).toBe(200);
    const tools: any[] = listRes.json.result.tools;
    const names = tools.map((t) => t.name);

    for (const expected of EXPECTED_CURATED_TOOLS) {
      expect(names).toContain(expected);
    }
    expect(names).toContain('app_manage_pending_draft');
    expect(names).toHaveLength(15);
    expect(names).not.toContain('mika_memory_rules');
    expect(names).not.toContain('upsert_authority_placements');

    for (const tool of tools) {
      expect(typeof tool.title).toBe('string');
      expect(tool.title.length).toBeGreaterThan(0);
      expect(tool.title.length).toBeLessThanOrEqual(64);
      expect(tool.annotations?.title).toBe(tool.title);
      expect(typeof tool.annotations?.readOnlyHint).toBe('boolean');
      expect(tool.annotations?.destructiveHint).toBe(false);
      expect(typeof tool.annotations?.idempotentHint).toBe('boolean');
      expect(tool.annotations?.openWorldHint).toBe(false);
      expect(tool.description).not.toMatch(FORBIDDEN_MONETIZATION_PATTERN);
      expect(tool.description).not.toMatch(/use this first/i);
      expect(tool.description).not.toContain('—');
    }

    const memoryRulesTool = tools.find((t) => t.name === 'site_memory_rules');
    expect(memoryRulesTool.inputSchema?.properties?.action?.enum).toEqual(['list', 'add']);
    expect(memoryRulesTool.inputSchema?.properties?.ruleUid).toBeUndefined();

    const appOnlyTool = tools.find((t) => t.name === 'app_manage_pending_draft');
    expect(appOnlyTool._meta?.ui?.visibility).toEqual(['app']);

    const opsPulseTool = tools.find((t) => t.name === 'get_ops_pulse');
    expect(opsPulseTool._meta?.ui?.resourceUri).toBe(OPS_PULSE_APP_URI);
  });

  test('site_memory_rules rejects delete in connector mode while preserving delete on legacy /api/mcp', async () => {
    const { tdb, calls } = makeFakeTenantDb();
    const connectorHandler = createMcpConnectorHandler({
      resolveOAuthTokenFn: oauthWriteOk(),
      forOrgFn: () => tdb as any,
      featureAllowedForOrgIdFn: async () => true,
      rateLimitOrgApiFn: () => null,
      logAuditFn: async () => ({}) as any,
    });

    const delConnector = await callJsonRpc(
      connectorHandler,
      'https://arcops.cc/api/mcp/connector',
      'tok',
      {
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: {
          name: 'site_memory_rules',
          arguments: { siteId: 10, action: 'delete', ruleUid: 'slr_1' },
        },
      },
    );
    expect(delConnector.json.error || delConnector.json.result?.isError).toBeTruthy();

    const addConnector = await callJsonRpc(
      connectorHandler,
      'https://arcops.cc/api/mcp/connector',
      'tok',
      {
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: {
          name: 'site_memory_rules',
          arguments: { siteId: 10, action: 'add', text: 'Keep tone factual.' },
        },
      },
    );
    expect(addConnector.json.result.isError).toBeUndefined();
    expect(JSON.parse(addConnector.json.result.content[0].text).ok).toBe(true);

    const legacyHandler = createMcpHandler({
      resolveApiKeyFn: async () => ({
        orgId: 'org-test',
        userId: 42,
        email: 'ops@clipforge.app',
        keyId: 'key-write',
        scope: 'write',
        source: 'ba-key',
        viaToken: 1,
        siteConstraint: null,
        siteConstraints: null,
      }),
      forOrgFn: () => tdb as any,
      featureAllowedForOrgIdFn: async () => true,
      rateLimitOrgApiFn: () => null,
      logAuditFn: async () => ({}) as any,
    });

    const delLegacy = await callJsonRpc(legacyHandler, 'https://arcops.cc/api/mcp', 'tok', {
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: {
        name: 'site_memory_rules',
        arguments: { siteId: 10, action: 'delete', ruleUid: 'slr_1' },
      },
    });
    expect(delLegacy.json.result.isError).toBeUndefined();
    expect(JSON.parse(delLegacy.json.result.content[0].text).deletedRuleUid).toBe('slr_1');
    expect(calls.some((c) => c.method === 'recordMcpToolCall')).toBe(true);
  });

  test('get_search_health includes cached Yandex snapshot and org/site-scoped GEO citation gaps', async () => {
    const { tdb } = makeFakeTenantDb();
    let yandexArgs: unknown[] = [];
    const fakeGeoDb = {
      select: (fields: Record<string, unknown>) => ({
        from: () => ({
          where: () => {
            if ('count' in fields) {
              return Promise.resolve([{ count: 23 }]);
            }
            return {
              orderBy: () => ({
                limit: async () => [
                  {
                    id: 901,
                    citedUrl: 'https://directory.example/clipforge-vs-x',
                    sourceDomain: 'directory.example',
                    urlClass: 'comparison_editorial',
                    actionHint: 'editorial_outreach',
                    citations30d: 14,
                    enginesCount: 3,
                    competitorsPresentJson: ['OtherTool'],
                    brandPresentInAnswer: false,
                    dsAuthority: 62,
                    priorityScore: 91.5,
                    status: 'open',
                  },
                ],
              }),
            };
          },
        }),
      }),
    };

    const handler = createMcpConnectorHandler({
      resolveOAuthTokenFn: oauthReadOk(),
      forOrgFn: () => tdb as any,
      featureAllowedForOrgIdFn: async () => true,
      rateLimitOrgApiFn: () => null,
      logAuditFn: async () => ({}) as any,
      opsDeps: {
        db: fakeGeoDb as any,
        getBingSearchSnapshotFn: async () => ({ connected: true, clicks: 44 }) as any,
        getYandexSearchSnapshotFn: async (...args) => {
          yandexArgs = args;
          return {
            connected: true,
            cached: true,
            currentTotals: { clicks: 27, impressions: 640 },
          } as any;
        },
      },
    });

    const res = await callJsonRpc(handler, 'https://arcops.cc/api/mcp/connector', 'tok', {
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'get_search_health', arguments: { siteId: 10, days: 30 } },
    });
    expect(res.json.result.isError).toBeUndefined();
    const payload = JSON.parse(res.json.result.content[0].text);
    expect(payload.yandex.cached).toBe(true);
    expect(payload.yandex.currentTotals.clicks).toBe(27);
    expect(yandexArgs[0]).toBe(10);
    expect(yandexArgs[1]).toBe('org-test');
    expect(yandexArgs[3]).toEqual({ cacheOnly: true });
    expect(payload.geo_ai_search.open_citation_gaps_count).toBe(23);
    expect(payload.geo_ai_search.citation_gaps).toHaveLength(1);
    expect(payload.geo_ai_search.citation_gaps[0].sourceDomain).toBe('directory.example');
  });

  test('manage_ops_issues lists on read scope, filters siteConstraints, and audits create on write scope', async () => {
    const audits: any[] = [];
    const { tdb, calls } = makeFakeTenantDb();

    const readHandler = createMcpConnectorHandler({
      resolveOAuthTokenFn: oauthReadOk(),
      forOrgFn: () => tdb as any,
      featureAllowedForOrgIdFn: async () => true,
      rateLimitOrgApiFn: () => null,
      logAuditFn: async () => ({}) as any,
    });

    const listRes = await callJsonRpc(readHandler, 'https://arcops.cc/api/mcp/connector', 'tok', {
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'manage_ops_issues', arguments: { action: 'list', status: 'open' } },
    });
    expect(listRes.json.result.isError).toBeUndefined();
    expect(JSON.parse(listRes.json.result.content[0].text).issues).toHaveLength(1);

    const createOnRead = await callJsonRpc(
      readHandler,
      'https://arcops.cc/api/mcp/connector',
      'tok',
      {
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: {
          name: 'manage_ops_issues',
          arguments: {
            action: 'create',
            siteId: 10,
            title: 'Sitemap 500 error',
            summary: 'Returning HTTP 500 on /sitemap.xml',
          },
        },
      },
    );
    expect(createOnRead.json.result.isError).toBe(true);
    expect(JSON.parse(createOnRead.json.result.content[0].text).error.code).toBe(
      'insufficient_scope',
    );

    const writeHandler = createMcpConnectorHandler({
      resolveOAuthTokenFn: oauthWriteOk(),
      forOrgFn: () => tdb as any,
      featureAllowedForOrgIdFn: async () => true,
      rateLimitOrgApiFn: () => null,
      logAuditFn: async (entry: any) => {
        audits.push(entry);
        return {} as any;
      },
    });

    const createRes = await callJsonRpc(
      writeHandler,
      'https://arcops.cc/api/mcp/connector',
      'tok',
      {
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: {
          name: 'manage_ops_issues',
          arguments: {
            action: 'create',
            siteId: 10,
            severity: 'critical',
            title: 'Sitemap 500 error',
            summary: 'Returning HTTP 500 on /sitemap.xml',
            category: 'technical_seo',
          },
        },
      },
    );
    expect(createRes.json.result.isError).toBeUndefined();
    const createdBody = JSON.parse(createRes.json.result.content[0].text);
    expect(createdBody.ok).toBe(true);
    expect(createdBody.issue.id).toBe(502);
    expect(audits[0].action).toBe('ops_issue.created');

    // Site-constrained key listing across portfolio only queries allowed sites.
    const constrainedLegacy = createMcpHandler({
      resolveApiKeyFn: async () => ({
        orgId: 'org-test',
        userId: 42,
        email: 'ops@clipforge.app',
        keyId: 'key-constrained',
        scope: 'read',
        source: 'ba-key',
        viaToken: 1,
        siteConstraint: null,
        siteConstraints: [10, 12],
      }),
      forOrgFn: () => tdb as any,
      featureAllowedForOrgIdFn: async () => true,
      rateLimitOrgApiFn: () => null,
      logAuditFn: async () => ({}) as any,
    });
    const constrainedList = await callJsonRpc(
      constrainedLegacy,
      'https://arcops.cc/api/mcp',
      'tok',
      {
        jsonrpc: '2.0',
        id: 4,
        method: 'tools/call',
        params: { name: 'manage_ops_issues', arguments: { action: 'list' } },
      },
    );
    expect(constrainedList.json.result.isError).toBeUndefined();
    const listedSites = calls
      .filter((c) => c.method === 'listOpsIssues')
      .map((c) => (c.args[0] as any)?.siteId)
      .filter((id) => id != null);
    expect(listedSites).toEqual([10, 12]);
  });

  test('get_growth_attribution returns compact campaigns, funnels, and attribution_health', async () => {
    const { tdb } = makeFakeTenantDb();
    let selectIdx = 0;
    let execIdx = 0;
    const fakeAttrDb = {
      select: () => ({
        from: () => ({
          where: () => ({
            orderBy: () => ({
              limit: async () => {
                selectIdx += 1;
                if (selectIdx === 1) {
                  return [
                    {
                      id: 71,
                      siteId: 10,
                      label: 'Launch HN',
                      destination: 'https://clipforge.app/',
                      utmSource: 'hackernews',
                      utmMedium: 'social',
                      utmCampaign: 'launch',
                      utmTerm: null,
                      utmContent: null,
                    },
                  ];
                }
                return [
                  {
                    id: 81,
                    siteId: 10,
                    label: 'Signup Funnel',
                    steps: [
                      { type: 'pageview', value: '/' },
                      { type: 'event', value: 'signup_completed' },
                    ],
                  },
                ];
              },
            }),
          }),
        }),
      }),
      execute: async (query: any) => {
        execIdx += 1;
        if (execIdx === 1) {
          return [{ domain: 'clipforge.app', allowed_origins: 'https://clipforge.app' }];
        }
        if (execIdx === 2) {
          // Verify campaign visitors are deduplicated per campaign_id in SQL
          // (never summed across separate UTM buckets where a visitor can repeat).
          const sqlText = JSON.stringify(query);
          expect(sqlText).toContain('COUNT(DISTINCT s.visitor_id)');
          expect(sqlText).toContain('GROUP BY c.id');
          return [
            {
              campaign_id: 71,
              visitors: 180,
              sessions: 210,
            },
          ];
        }
        if (execIdx === 3) {
          return [
            {
              utm_source: 'hackernews',
              utm_medium: 'social',
              utm_campaign: 'launch',
              conversions: 12,
              revenue: 58800,
            },
          ];
        }
        return [
          {
            customers_total: 100,
            with_first_visitor: 84,
            with_first_utm: 41,
            with_clean_first_referrer: 32,
            sessions_with_referrer: 500,
            sessions_polluted_referrer: 25,
            visitor_emails_total: 92,
            matchable_unattributed: 6,
          },
        ];
      },
    };

    const handler = createMcpConnectorHandler({
      resolveOAuthTokenFn: oauthReadOk(),
      forOrgFn: () => tdb as any,
      featureAllowedForOrgIdFn: async () => true,
      rateLimitOrgApiFn: () => null,
      logAuditFn: async () => ({}) as any,
      opsDeps: {
        db: fakeAttrDb as any,
        computeFunnelFn: async () => ({
          truncated: false,
          results: [
            {
              index: 0,
              type: 'pageview',
              value: '/',
              visitors: 400,
              conv_from_first: 1,
              conv_from_prev: 1,
              drop_off: 0,
            },
            {
              index: 1,
              type: 'event',
              value: 'signup_completed',
              visitors: 60,
              conv_from_first: 0.15,
              conv_from_prev: 0.15,
              drop_off: 0.85,
            },
          ],
        }),
      },
    });

    const res = await callJsonRpc(handler, 'https://arcops.cc/api/mcp/connector', 'tok', {
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'get_growth_attribution', arguments: { siteId: 10, days: 30 } },
    });
    expect(res.json.result.isError).toBeUndefined();
    const body = JSON.parse(res.json.result.content[0].text);
    expect(body.campaigns).toHaveLength(1);
    expect(body.campaigns[0].visitors).toBe(180);
    expect(body.campaigns[0].revenue_cents).toBe(58800);
    expect(body.funnels).toHaveLength(1);
    expect(body.funnels[0].entry_visitors).toBe(400);
    expect(body.funnels[0].final_visitors).toBe(60);
    expect(body.attribution_health).toEqual({
      customers_total: 100,
      with_first_visitor: 84,
      with_first_utm: 41,
      with_clean_first_referrer: 32,
      polluted_self_referrer_pct: 5,
      visitor_emails_total: 92,
      matchable_unattributed: 6,
    });
  });

  test('draft_social_post blocks secrets and PII, saves draft only, and logs audit', async () => {
    const audits: any[] = [];
    const { tdb, calls } = makeFakeTenantDb();

    // Hidden on read scope.
    const readHandler = createMcpConnectorHandler({
      resolveOAuthTokenFn: oauthReadOk(),
      forOrgFn: () => tdb as any,
      featureAllowedForOrgIdFn: async () => true,
      rateLimitOrgApiFn: () => null,
      logAuditFn: async () => ({}) as any,
    });
    const readList = await callJsonRpc(readHandler, 'https://arcops.cc/api/mcp/connector', 'tok', {
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/list',
      params: {},
    });
    expect(readList.json.result.tools.map((t: any) => t.name)).not.toContain('draft_social_post');

    const writeHandler = createMcpConnectorHandler({
      resolveOAuthTokenFn: oauthWriteOk(),
      forOrgFn: () => tdb as any,
      featureAllowedForOrgIdFn: async () => true,
      rateLimitOrgApiFn: () => null,
      logAuditFn: async (entry: any) => {
        audits.push(entry);
        return {} as any;
      },
      opsDeps: {
        resolveSiteForbiddenTermsFn: async () => ['secret-codename'],
      },
    });

    const blockedRes = await callJsonRpc(
      writeHandler,
      'https://arcops.cc/api/mcp/connector',
      'tok',
      {
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: {
          name: 'draft_social_post',
          arguments: {
            siteId: 10,
            platform: 'x',
            tweets: [
              'Shipping a fresh release today.',
              'Oops key sk_live_1234567890abcdef and secret-codename.',
            ],
          },
        },
      },
    );
    expect(blockedRes.json.result.isError).toBe(true);
    const blockedErr = JSON.parse(blockedRes.json.result.content[0].text);
    expect(blockedErr.error.code).toBe('outbound_safety_blocked');
    expect(blockedErr.error.safetyFlags).toContain('secret_pattern');
    expect(blockedErr.error.safetyFlags).toContain('forbidden_term');
    expect(calls.filter((c) => c.method === 'createSiteSocialDraft')).toHaveLength(0);

    const okRes = await callJsonRpc(writeHandler, 'https://arcops.cc/api/mcp/connector', 'tok', {
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: {
        name: 'draft_social_post',
        arguments: {
          siteId: 10,
          platform: 'x',
          tweets: ['ClipForge now supports faster MP4 exports for teams.'],
          campaignSlug: 'spring-release',
        },
      },
    });
    expect(okRes.json.result.isError).toBeUndefined();
    const okBody = JSON.parse(okRes.json.result.content[0].text);
    expect(okBody.ok).toBe(true);
    expect(okBody.published).toBe(false);
    expect(okBody.status).toBe('draft');
    expect(okBody.post.uid).toBe('sp_101');
    expect(calls.filter((c) => c.method === 'createSiteSocialDraft')).toHaveLength(1);
    expect(audits[0].action).toBe('site.social.draft.create');

    // Fails closed if forbidden-terms lookup errors (never saves draft).
    const failClosedHandler = createMcpConnectorHandler({
      resolveOAuthTokenFn: oauthWriteOk(),
      forOrgFn: () => tdb as any,
      featureAllowedForOrgIdFn: async () => true,
      rateLimitOrgApiFn: () => null,
      logAuditFn: async () => ({}) as any,
      opsDeps: {
        resolveSiteForbiddenTermsFn: async () => {
          throw new Error('db unavailable');
        },
      },
    });
    const failClosedRes = await callJsonRpc(
      failClosedHandler,
      'https://arcops.cc/api/mcp/connector',
      'tok',
      {
        jsonrpc: '2.0',
        id: 4,
        method: 'tools/call',
        params: {
          name: 'draft_social_post',
          arguments: {
            siteId: 10,
            platform: 'x',
            tweets: ['Clean update text'],
          },
        },
      },
    );
    expect(failClosedRes.json.result.isError).toBe(true);
    expect(calls.filter((c) => c.method === 'createSiteSocialDraft')).toHaveLength(1);
  });

  test('manage_product_setup supports all 4 actions, enforces capability limits, and rejects site-constrained create_product', async () => {
    const audits: any[] = [];
    const { tdb } = makeFakeTenantDb();

    const readHandler = createMcpConnectorHandler({
      resolveOAuthTokenFn: oauthReadOk(),
      forOrgFn: () => tdb as any,
      featureAllowedForOrgIdFn: async () => true,
      rateLimitOrgApiFn: () => null,
      logAuditFn: async () => ({}) as any,
    });

    const snippetRes = await callJsonRpc(
      readHandler,
      'https://arcops.cc/api/mcp/connector',
      'tok',
      {
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: {
          name: 'manage_product_setup',
          arguments: { action: 'get_snippet', siteId: 10 },
        },
      },
    );
    expect(snippetRes.json.result.isError).toBeUndefined();
    const snippetBody = JSON.parse(snippetRes.json.result.content[0].text);
    expect(snippetBody.trackingSnippet).toContain('data-site="10"');

    // Read-only OAuth token cannot list or create share links (requires arcops:manage + admin).
    const listLinksOnRead = await callJsonRpc(
      readHandler,
      'https://arcops.cc/api/mcp/connector',
      'tok',
      {
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: {
          name: 'manage_product_setup',
          arguments: { action: 'list_share_links', siteId: 10 },
        },
      },
    );
    expect(listLinksOnRead.json.result.isError).toBe(true);
    expect(JSON.parse(listLinksOnRead.json.result.content[0].text).error.code).toBe(
      'insufficient_scope',
    );

    const createLinkOnRead = await callJsonRpc(
      readHandler,
      'https://arcops.cc/api/mcp/connector',
      'tok',
      {
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: {
          name: 'manage_product_setup',
          arguments: { action: 'create_share_link', siteId: 10, label: 'Board update' },
        },
      },
    );
    expect(createLinkOnRead.json.result.isError).toBe(true);
    expect(JSON.parse(createLinkOnRead.json.result.content[0].text).error.code).toBe(
      'insufficient_scope',
    );

    // Existing arcops:write token WITHOUT arcops:manage cannot create products or manage share links.
    const writeOnlyHandler = createMcpConnectorHandler({
      resolveOAuthTokenFn: oauthWriteOk('owner'),
      forOrgFn: () => tdb as any,
      featureAllowedForOrgIdFn: async () => true,
      rateLimitOrgApiFn: () => null,
      logAuditFn: async () => ({}) as any,
    });
    for (const args of [
      { action: 'list_share_links', siteId: 10 },
      { action: 'create_share_link', siteId: 10, label: 'No manage scope' },
      { action: 'create_product', name: 'NoManage', domain: 'nomanage.app' },
    ]) {
      const denied = await callJsonRpc(
        writeOnlyHandler,
        'https://arcops.cc/api/mcp/connector',
        'tok',
        {
          jsonrpc: '2.0',
          id: 31,
          method: 'tools/call',
          params: { name: 'manage_product_setup', arguments: args },
        },
      );
      expect(denied.json.result.isError).toBe(true);
      expect(JSON.parse(denied.json.result.content[0].text).error.code).toBe('insufficient_scope');
    }

    // Non-admin member with arcops:manage cannot list or create share links.
    const memberManageHandler = createMcpConnectorHandler({
      resolveOAuthTokenFn: oauthManageOk('member'),
      forOrgFn: () => tdb as any,
      featureAllowedForOrgIdFn: async () => true,
      rateLimitOrgApiFn: () => null,
      logAuditFn: async () => ({}) as any,
    });
    for (const args of [
      { action: 'list_share_links', siteId: 10 },
      { action: 'create_share_link', siteId: 10, label: 'Member blocked' },
    ]) {
      const memberDenied = await callJsonRpc(
        memberManageHandler,
        'https://arcops.cc/api/mcp/connector',
        'tok',
        {
          jsonrpc: '2.0',
          id: 32,
          method: 'tools/call',
          params: { name: 'manage_product_setup', arguments: args },
        },
      );
      expect(memberDenied.json.result.isError).toBe(true);
      expect(JSON.parse(memberDenied.json.result.content[0].text).error.code).toBe(
        'insufficient_scope',
      );
    }

    // Owner/admin with explicit arcops:manage can list/create share links and create products.
    const manageHandler = createMcpConnectorHandler({
      resolveOAuthTokenFn: oauthManageOk('owner'),
      forOrgFn: () => tdb as any,
      featureAllowedForOrgIdFn: async () => true,
      rateLimitOrgApiFn: () => null,
      logAuditFn: async (entry: any) => {
        audits.push(entry);
        return {} as any;
      },
      assertWorkspaceCapabilityFn: async () => ({
        allowed: true,
        usage: { product_limit: 5, products_used: 1 } as any,
      }),
    });

    const listLinksRes = await callJsonRpc(
      manageHandler,
      'https://arcops.cc/api/mcp/connector',
      'tok',
      {
        jsonrpc: '2.0',
        id: 33,
        method: 'tools/call',
        params: {
          name: 'manage_product_setup',
          arguments: { action: 'list_share_links', siteId: 10 },
        },
      },
    );
    expect(listLinksRes.json.result.isError).toBeUndefined();
    expect(JSON.parse(listLinksRes.json.result.content[0].text).links).toHaveLength(1);

    const createLinkRes = await callJsonRpc(
      manageHandler,
      'https://arcops.cc/api/mcp/connector',
      'tok',
      {
        jsonrpc: '2.0',
        id: 4,
        method: 'tools/call',
        params: {
          name: 'manage_product_setup',
          arguments: { action: 'create_share_link', siteId: 10, label: 'Q4 Snapshot' },
        },
      },
    );
    expect(createLinkRes.json.result.isError).toBeUndefined();
    const createdLink = JSON.parse(createLinkRes.json.result.content[0].text);
    expect(createdLink.ok).toBe(true);
    expect(createdLink.shareUrl).toContain('/s/s_b_newtoken123');
    expect(audits[0].action).toBe('site.share_link_created');

    const createProductRes = await callJsonRpc(
      manageHandler,
      'https://arcops.cc/api/mcp/connector',
      'tok',
      {
        jsonrpc: '2.0',
        id: 5,
        method: 'tools/call',
        params: {
          name: 'manage_product_setup',
          arguments: {
            action: 'create_product',
            name: 'NotePulse',
            domain: 'https://notepulse.app/',
          },
        },
      },
    );
    expect(createProductRes.json.result.isError).toBeUndefined();
    const createdProd = JSON.parse(createProductRes.json.result.content[0].text);
    expect(createdProd.ok).toBe(true);
    expect(createdProd.site.domain).toBe('notepulse.app');
    expect(createdProd.trackingSnippet).toContain('data-site="25"');
    expect(audits[1].action).toBe('site.created');

    // Plan limit enforcement (connector sanitizes monetization copy in error message).
    const limitedHandler = createMcpConnectorHandler({
      resolveOAuthTokenFn: oauthManageOk('owner'),
      forOrgFn: () => tdb as any,
      featureAllowedForOrgIdFn: async () => true,
      rateLimitOrgApiFn: () => null,
      logAuditFn: async () => ({}) as any,
      assertWorkspaceCapabilityFn: async () => ({
        allowed: false,
        httpStatus: 402,
        code: 'product_limit_reached',
        message: 'Your Cloud Free plan includes up to 1 active product. Upgrade to Pro ($99/mo).',
        usage: { product_limit: 1, products_used: 1 } as any,
      }),
    });
    const limitRes = await callJsonRpc(
      limitedHandler,
      'https://arcops.cc/api/mcp/connector',
      'tok',
      {
        jsonrpc: '2.0',
        id: 6,
        method: 'tools/call',
        params: {
          name: 'manage_product_setup',
          arguments: { action: 'create_product', name: 'ExtraApp', domain: 'extra.app' },
        },
      },
    );
    expect(limitRes.json.result.isError).toBe(true);
    const limitErr = JSON.parse(limitRes.json.result.content[0].text);
    expect(limitErr.error.code).toBe('product_limit_reached');
    expect(limitErr.error.message).toBe('Workspace active product limit reached.');
    expect(limitErr.error.message).not.toMatch(FORBIDDEN_MONETIZATION_PATTERN);

    // Org-wide BA API keys carry no attributable human admin identity -> refused on share links.
    const baKeyLegacy = createMcpHandler({
      resolveApiKeyFn: async () => ({
        orgId: 'org-test',
        userId: null,
        email: null,
        keyId: 'ba-key-write',
        scope: 'write',
        source: 'ba-key',
        viaToken: 1,
        siteConstraint: null,
        siteConstraints: null,
      }),
      forOrgFn: () => tdb as any,
      featureAllowedForOrgIdFn: async () => true,
      rateLimitOrgApiFn: () => null,
      logAuditFn: async () => ({}) as any,
    });
    for (const args of [
      { action: 'list_share_links', siteId: 10 },
      { action: 'create_share_link', siteId: 10, label: 'BA key blocked' },
    ]) {
      const baDenied = await callJsonRpc(baKeyLegacy, 'https://arcops.cc/api/mcp', 'tok', {
        jsonrpc: '2.0',
        id: 61,
        method: 'tools/call',
        params: { name: 'manage_product_setup', arguments: args },
      });
      expect(baDenied.json.result.isError).toBe(true);
      expect(JSON.parse(baDenied.json.result.content[0].text).error.code).toBe(
        'insufficient_scope',
      );
    }

    // Site-constrained human admin ts-token hides multi-site share links that cover an unauthorized site.
    const multiLinkDb = {
      ...tdb,
      listSiteShareLinks: async () => ({
        links: [
          {
            uid: 'sl_single_10',
            token: 's_a_only10',
            label: 'Site 10 only',
            sections: ['traffic'],
            siteIds: [10],
            maskEmails: true,
            expiresAt: null,
            createdAt: '2026-12-20T00:00:00.000Z',
          },
          {
            uid: 'sl_multi_10_12',
            token: 's_a_secret_multi_10_12',
            label: 'Portfolio 10 + 12',
            sections: ['traffic'],
            siteIds: [10, 12],
            maskEmails: true,
            expiresAt: null,
            createdAt: '2026-12-20T00:00:00.000Z',
          },
        ],
      }),
    };
    const constrainedHumanAdmin = createMcpHandler({
      resolveApiKeyFn: async () => ({
        orgId: 'org-test',
        userId: 42,
        email: 'ops@clipforge.app',
        keyId: 'ts-site-10',
        scope: 'write',
        source: 'ts-token',
        viaToken: 1,
        siteConstraint: 10,
        siteConstraints: [10],
      }),
      forOrgFn: () => multiLinkDb as any,
      featureAllowedForOrgIdFn: async () => true,
      rateLimitOrgApiFn: () => null,
      logAuditFn: async () => ({}) as any,
      requireAdminActorFn: async () => true,
    });
    const filteredLinksRes = await callJsonRpc(
      constrainedHumanAdmin,
      'https://arcops.cc/api/mcp',
      'tok',
      {
        jsonrpc: '2.0',
        id: 62,
        method: 'tools/call',
        params: {
          name: 'manage_product_setup',
          arguments: { action: 'list_share_links', siteId: 10 },
        },
      },
    );
    expect(filteredLinksRes.json.result.isError).toBeUndefined();
    const filteredText = filteredLinksRes.json.result.content[0].text as string;
    expect(filteredText).not.toContain('s_a_secret_multi_10_12');
    const filteredBody = JSON.parse(filteredText);
    expect(filteredBody.links.map((l: any) => l.uid)).toEqual(['sl_single_10']);

    // Site-constrained credential cannot create_product.
    const constrainedLegacy = createMcpHandler({
      resolveApiKeyFn: async () => ({
        orgId: 'org-test',
        userId: 42,
        email: 'ops@clipforge.app',
        keyId: 'key-site-10',
        scope: 'write',
        source: 'ba-key',
        viaToken: 1,
        siteConstraint: 10,
        siteConstraints: [10],
      }),
      forOrgFn: () => tdb as any,
      featureAllowedForOrgIdFn: async () => true,
      rateLimitOrgApiFn: () => null,
      logAuditFn: async () => ({}) as any,
    });
    const constrainedCreate = await callJsonRpc(
      constrainedLegacy,
      'https://arcops.cc/api/mcp',
      'tok',
      {
        jsonrpc: '2.0',
        id: 7,
        method: 'tools/call',
        params: {
          name: 'manage_product_setup',
          arguments: { action: 'create_product', name: 'BlockedApp', domain: 'blocked.app' },
        },
      },
    );
    expect(constrainedCreate.json.result.isError).toBe(true);
    expect(JSON.parse(constrainedCreate.json.result.content[0].text).error.code).toBe(
      'site_constraint_violation',
    );
  });

  test('serves ui://arcops/ops-pulse.html MCP App resource with text/html;profile=mcp-app', async () => {
    const { tdb } = makeFakeTenantDb();
    const handler = createMcpConnectorHandler({
      resolveOAuthTokenFn: oauthWriteOk(),
      forOrgFn: () => tdb as any,
      featureAllowedForOrgIdFn: async () => true,
      rateLimitOrgApiFn: () => null,
      logAuditFn: async () => ({}) as any,
    });

    const listRes = await callJsonRpc(handler, 'https://arcops.cc/api/mcp/connector', 'tok', {
      jsonrpc: '2.0',
      id: 1,
      method: 'resources/list',
      params: {},
    });
    expect(listRes.json.result.resources.some((r: any) => r.uri === OPS_PULSE_APP_URI)).toBe(true);

    const readRes = await callJsonRpc(handler, 'https://arcops.cc/api/mcp/connector', 'tok', {
      jsonrpc: '2.0',
      id: 2,
      method: 'resources/read',
      params: { uri: OPS_PULSE_APP_URI },
    });
    const content = readRes.json.result.contents[0];
    expect(content.mimeType).toBe(OPS_PULSE_MIME_TYPE);
    expect(content.text).toContain('ui/initialize');
    expect(content.text.length).toBeLessThan(1_048_576);
  });

  test('draft_support_reply blocks secret leaks and saves clean drafts as pending_approval with source cli', async () => {
    const audits: any[] = [];
    const { tdb } = makeFakeTenantDb();
    const { fakeDb: blockedDb, inserted: blockedInserted } = makeFakeDraftDb({});
    const blockedHandler = createMcpConnectorHandler({
      resolveOAuthTokenFn: oauthWriteOk(),
      forOrgFn: () => tdb as any,
      featureAllowedForOrgIdFn: async () => true,
      rateLimitOrgApiFn: () => null,
      logAuditFn: async (entry: any) => {
        audits.push(entry);
        return {} as any;
      },
      opsDeps: {
        db: blockedDb as any,
        resolveSiteForbiddenTermsFn: async () => [],
      },
    });

    const blockedRes = await callJsonRpc(
      blockedHandler,
      'https://arcops.cc/api/mcp/connector',
      'tok',
      {
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: {
          name: 'draft_support_reply',
          arguments: {
            siteId: 10,
            threadId: 301,
            bodyText: 'Here is our key sk_live_1234567890abcdef for testing.',
          },
        },
      },
    );
    expect(blockedRes.json.result.isError).toBe(true);
    const blockedErr = JSON.parse(blockedRes.json.result.content[0].text);
    expect(blockedErr.error.code).toBe('outbound_safety_blocked');
    expect(blockedErr.error.safetyFlags).toContain('secret_pattern');
    expect(blockedInserted).toHaveLength(0);

    const { fakeDb: okDb, inserted: okInserted } = makeFakeDraftDb({});
    const okHandler = createMcpConnectorHandler({
      resolveOAuthTokenFn: oauthWriteOk(),
      forOrgFn: () => tdb as any,
      featureAllowedForOrgIdFn: async () => true,
      rateLimitOrgApiFn: () => null,
      logAuditFn: async (entry: any) => {
        audits.push(entry);
        return {} as any;
      },
      opsDeps: {
        db: okDb as any,
        resolveSiteForbiddenTermsFn: async () => [],
      },
    });

    const okRes = await callJsonRpc(okHandler, 'https://arcops.cc/api/mcp/connector', 'tok', {
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: {
        name: 'draft_support_reply',
        arguments: {
          siteId: 10,
          threadId: 301,
          bodyText: 'Thanks for reaching out. Your export is ready in your dashboard.',
          investigationSummary: 'Verified export completed successfully.',
        },
      },
    });
    expect(okRes.json.result.isError).toBeUndefined();
    expect(okInserted).toHaveLength(1);
    expect(okInserted[0].source).toBe('cli');
    expect(okInserted[0].approvalStatus).toBe('pending_approval');
    expect(okInserted[0].safetyFlagsJson).toEqual([]);
    expect(audits[0].action).toBe('inbox.draft.create');
  });

  test('get_ops_pulse returns structuredContent and enforces cross-org isolation on get_product_metrics', async () => {
    const { tdb } = makeFakeTenantDb();
    const handler = createMcpConnectorHandler({
      resolveOAuthTokenFn: oauthWriteOk(),
      forOrgFn: () => tdb as any,
      featureAllowedForOrgIdFn: async () => true,
      rateLimitOrgApiFn: () => null,
      logAuditFn: async () => ({}) as any,
      opsDeps: {
        getBingSearchSnapshotFn: async () => null,
      },
    });

    const pulseRes = await callJsonRpc(handler, 'https://arcops.cc/api/mcp/connector', 'tok', {
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'get_ops_pulse', arguments: {} },
    });
    expect(pulseRes.json.result.structuredContent.summary.total_products).toBe(1);
    expect(pulseRes.json.result.structuredContent.products[0].name).toBe('ClipForge');

    const crossOrgRes = await callJsonRpc(handler, 'https://arcops.cc/api/mcp/connector', 'tok', {
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: { name: 'get_product_metrics', arguments: { siteId: 999, period: '30d' } },
    });
    expect(crossOrgRes.json.result.isError).toBe(true);
    expect(JSON.parse(crossOrgRes.json.result.content[0].text).error.code).toBe('not_found');
  });

  test('app_manage_pending_draft rejects approve_only over OAuth, clears bodyHtml on edit, and enforces expectedBodySha256', async () => {
    const { tdb } = makeFakeTenantDb();
    const { fakeDb, updated } = makeFakeDraftDb({});
    const handler = createMcpConnectorHandler({
      resolveOAuthTokenFn: oauthWriteOk(),
      forOrgFn: () => tdb as any,
      featureAllowedForOrgIdFn: async () => true,
      rateLimitOrgApiFn: () => null,
      logAuditFn: async () => ({}) as any,
      opsDeps: {
        db: fakeDb as any,
        resolveSiteForbiddenTermsFn: async () => [],
      },
    });

    // OAuth clients cannot self-approve pending drafts.
    const approveRes = await callJsonRpc(handler, 'https://arcops.cc/api/mcp/connector', 'tok', {
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: {
        name: 'app_manage_pending_draft',
        arguments: {
          siteId: 10,
          threadId: 301,
          draftId: 77,
          action: 'approve_only',
        },
      },
    });
    expect(approveRes.json.error || approveRes.json.result?.isError).toBeTruthy();
    expect(updated).toHaveLength(0);

    // Mismatched expectedBodySha256 is rejected without mutating DB.
    const conflictRes = await callJsonRpc(handler, 'https://arcops.cc/api/mcp/connector', 'tok', {
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: {
        name: 'app_manage_pending_draft',
        arguments: {
          siteId: 10,
          threadId: 301,
          draftId: 77,
          action: 'edit',
          bodyText: 'Updated safe reply text.',
          expectedBodySha256: '0'.repeat(64),
        },
      },
    });
    expect(conflictRes.json.result.isError).toBe(true);
    expect(JSON.parse(conflictRes.json.result.content[0].text).error.code).toBe('draft_conflict');
    expect(updated).toHaveLength(0);

    // Valid edit succeeds and clears stale bodyHtml.
    const { fakeDb: editDb, updated: editUpdated } = makeFakeDraftDb({});
    const editHandler = createMcpConnectorHandler({
      resolveOAuthTokenFn: oauthWriteOk(),
      forOrgFn: () => tdb as any,
      featureAllowedForOrgIdFn: async () => true,
      rateLimitOrgApiFn: () => null,
      logAuditFn: async () => ({}) as any,
      opsDeps: {
        db: editDb as any,
        resolveSiteForbiddenTermsFn: async () => [],
      },
    });
    const editRes = await callJsonRpc(editHandler, 'https://arcops.cc/api/mcp/connector', 'tok', {
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: {
        name: 'app_manage_pending_draft',
        arguments: {
          siteId: 10,
          threadId: 301,
          draftId: 77,
          action: 'edit',
          bodyText: 'Updated safe reply text.',
        },
      },
    });
    expect(editRes.json.result.isError).toBeUndefined();
    expect(editRes.json.result.structuredContent.summary.total_products).toBe(1);
    expect(editUpdated[0].bodyText).toBe('Updated safe reply text.');
    expect(editUpdated[0].bodyHtml).toBeNull();
  });

  test('draft_support_reply and app_manage_pending_draft enforce site-configured forbidden terms on email threads', async () => {
    const { tdb } = makeFakeTenantDb();
    const { fakeDb: emailDb, inserted } = makeFakeDraftDb({ channel: 'email' });
    const emailHandler = createMcpConnectorHandler({
      resolveOAuthTokenFn: oauthWriteOk(),
      forOrgFn: () => tdb as any,
      featureAllowedForOrgIdFn: async () => true,
      rateLimitOrgApiFn: () => null,
      logAuditFn: async () => ({}) as any,
      opsDeps: {
        db: emailDb as any,
        resolveSiteForbiddenTermsFn: async () => ['internal-codename'],
      },
    });

    const blockedDraft = await callJsonRpc(
      emailHandler,
      'https://arcops.cc/api/mcp/connector',
      'tok',
      {
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: {
          name: 'draft_support_reply',
          arguments: {
            siteId: 10,
            threadId: 301,
            bodyText: 'We are shipping internal-codename next week.',
          },
        },
      },
    );
    expect(blockedDraft.json.result.isError).toBe(true);
    const errPayload = JSON.parse(blockedDraft.json.result.content[0].text);
    expect(errPayload.error.code).toBe('outbound_safety_blocked');
    expect(errPayload.error.safetyFlags).toContain('forbidden_term');
    expect(inserted).toHaveLength(0);

    const { fakeDb: editDb, updated } = makeFakeDraftDb({ channel: 'email' });
    const editHandler = createMcpConnectorHandler({
      resolveOAuthTokenFn: oauthWriteOk(),
      forOrgFn: () => tdb as any,
      featureAllowedForOrgIdFn: async () => true,
      rateLimitOrgApiFn: () => null,
      logAuditFn: async () => ({}) as any,
      opsDeps: {
        db: editDb as any,
        resolveSiteForbiddenTermsFn: async () => ['internal-codename'],
      },
    });

    const blockedEdit = await callJsonRpc(
      editHandler,
      'https://arcops.cc/api/mcp/connector',
      'tok',
      {
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: {
          name: 'app_manage_pending_draft',
          arguments: {
            siteId: 10,
            threadId: 301,
            draftId: 77,
            action: 'edit',
            bodyText: 'Updated note mentioning internal-codename.',
          },
        },
      },
    );
    expect(blockedEdit.json.result.isError).toBe(true);
    const editErr = JSON.parse(blockedEdit.json.result.content[0].text);
    expect(editErr.error.code).toBe('outbound_safety_blocked');
    expect(editErr.error.safetyFlags).toContain('forbidden_term');
    expect(updated).toHaveLength(0);
  });

  test('legacy /api/mcp supports GET discovery metadata and preserves mika_memory_rules alias', async () => {
    const { tdb } = makeFakeTenantDb();
    const handler = createMcpHandler({
      resolveApiKeyFn: async () => ({
        orgId: 'org-test',
        userId: null,
        email: null,
        keyId: 'key-1',
        scope: 'read',
        source: 'ba-key',
        viaToken: 1,
        siteConstraint: null,
        siteConstraints: null,
      }),
      forOrgFn: () => tdb as any,
      featureAllowedForOrgIdFn: async () => false,
      rateLimitOrgApiFn: () => null,
      logAuditFn: async () => ({}) as any,
    });

    const getRes = await handler(new Request('https://arcops.cc/api/mcp', { method: 'GET' }));
    expect(getRes.status).toBe(200);
    const meta = await getRes.json();
    expect(meta.auth).toBe('bearer-api-key');
    expect(meta.oauth_connector).toBe('https://arcops.cc/api/mcp/connector');

    const listRes = await callJsonRpc(handler, 'https://arcops.cc/api/mcp', 'tok', {
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/list',
      params: {},
    });
    const names = listRes.json.result.tools.map((t: any) => t.name);
    expect(names).toContain('mika_memory_rules');
    expect(names).toContain('site_memory_rules');
    expect(names).toContain('list_sites');
    expect(names).toContain('get_ops_pulse');
    expect(names).not.toContain('app_manage_pending_draft');
  });
});
