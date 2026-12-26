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

function oauthWriteOk() {
  return async () => ({
    ok: true as const,
    orgId: 'org-test',
    baUserId: 'ba-user-1',
    legacyUserId: 42,
    email: 'ops@clipforge.app',
    clientId: 'client-claude',
    tokenId: 'tok-1',
    scopes: ['arcops:read', 'arcops:write', 'openid', 'email'],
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

  test('exposes exact 10 curated tools + 1 app-only tool, full annotations, zero monetization copy, and no mika_memory_rules', async () => {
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
    expect(names).toHaveLength(11);
    expect(names).not.toContain('mika_memory_rules');
    expect(names).not.toContain('upsert_authority_placements');

    for (const tool of tools) {
      expect(typeof tool.title).toBe('string');
      expect(tool.title.length).toBeGreaterThan(0);
      expect(tool.title.length).toBeLessThanOrEqual(64);
      expect(tool.annotations?.title).toBe(tool.title);
      expect(typeof tool.annotations?.readOnlyHint).toBe('boolean');
      expect(typeof tool.annotations?.destructiveHint).toBe('boolean');
      expect(tool.description).not.toMatch(FORBIDDEN_MONETIZATION_PATTERN);
      expect(tool.description).not.toMatch(/use this first/i);
    }

    const appOnlyTool = tools.find((t) => t.name === 'app_manage_pending_draft');
    expect(appOnlyTool._meta?.ui?.visibility).toEqual(['app']);

    const opsPulseTool = tools.find((t) => t.name === 'get_ops_pulse');
    expect(opsPulseTool._meta?.ui?.resourceUri).toBe(OPS_PULSE_APP_URI);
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
