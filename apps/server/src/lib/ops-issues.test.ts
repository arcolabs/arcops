import { describe, expect, mock, test } from 'bun:test';
import { getTableName, type Table } from 'drizzle-orm';

mock.module('@/db/client', () => ({ db: {} }));

const {
  buildIssueHandoffPrompt,
  resolveDetectedOpsIssue,
  toOpsIssueDto,
  upsertDetectedOpsIssue,
  validatePrUrl,
  verifyOpsIssueNow,
} = await import('@/lib/ops-issues');
const { runRevenueAnomalyChecks } = await import('@/lib/events/revenue-anomaly');
const { runOpsIssueHealthSweep } = await import('@/lib/ops-issues-sweep');
const { withAuthOrToken } = await import('@/lib/withAuthOrToken');
const { workspaceIssuesHandler } = await import('@/routes/api/workspace/issues/index');
const { workspaceIssueClaimHandler } = await import('@/routes/api/workspace/issues/$issueId/claim');

function makeMockRow(overrides: Record<string, unknown> = {}) {
  const now = new Date('2026-12-10T06:00:00.000Z');
  return {
    id: 42,
    issueUid: 'iss_11111111-1111-4111-8111-111111111111',
    orgId: 'org_1',
    siteId: 7,
    kind: 'url_probe' as const,
    severity: 'critical' as const,
    status: 'open' as const,
    fingerprint: 'url_probe:url_http_error:https://example.com/',
    title: 'URL probe error (HTTP 500)',
    summary: 'Key URL returned HTTP 500: https://example.com/',
    evidenceJson: { metric: 'url_http_error', url: 'https://example.com/' },
    verificationMode: 'instant_probe' as const,
    verificationResultJson: null,
    claimedByType: null,
    claimedByLabel: null,
    claimedAt: null,
    prUrl: null,
    resolutionNote: null,
    verifyingSince: null,
    verifyAfter: null,
    snoozedUntil: null,
    firstSeenAt: now,
    lastSeenAt: now,
    resolvedAt: null,
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

function createSelectMockDb(tableResponses: Record<string, unknown[][]>) {
  const cursors = new Map<string, number>();
  return {
    select() {
      let table = '';
      const chain: any = {
        from(t: Table) {
          table = getTableName(t);
          return chain;
        },
        innerJoin() {
          return chain;
        },
        leftJoin() {
          return chain;
        },
        where() {
          return chain;
        },
        groupBy() {
          return chain;
        },
        orderBy() {
          return chain;
        },
        limit() {
          return chain;
        },
        then(resolve: (rows: unknown[]) => unknown) {
          const idx = cursors.get(table) ?? 0;
          cursors.set(table, idx + 1);
          const seq = tableResponses[table] ?? [[]];
          const rows = seq[Math.min(idx, seq.length - 1)] ?? [];
          return Promise.resolve(rows).then(resolve);
        },
      };
      return chain;
    },
  } as any;
}

describe('ops-issues unit helpers', () => {
  test('buildIssueHandoffPrompt formats exact agent handoff command', () => {
    const prompt = buildIssueHandoffPrompt(
      { id: 42, title: 'URL probe error (HTTP 500)' },
      'example.com',
    );
    expect(prompt).toBe(
      'Investigate and fix Arcops issue #42 (URL probe error (HTTP 500)) for example.com. Run "arcops issue show 42" to inspect verified evidence, claim it with "arcops issue claim 42", fix the root cause in this repo, open a PR, and submit with "arcops issue submit 42 --pr <pr-url>".',
    );
  });

  test('validatePrUrl accepts http/https and rejects unsafe schemes', () => {
    expect(validatePrUrl('https://github.com/org/repo/pull/12')).toEqual({
      ok: true,
      value: 'https://github.com/org/repo/pull/12',
    });
    expect(validatePrUrl('http://localhost:3000/pr/1').ok).toBe(true);
    expect(validatePrUrl('javascript:alert(1)').ok).toBe(false);
    expect(validatePrUrl('file:///etc/passwd').ok).toBe(false);
    expect(validatePrUrl('').ok).toBe(false);
    expect(validatePrUrl('not-a-url').ok).toBe(false);
  });

  test('toOpsIssueDto projects fields without leaking org_id and attaches handoff_prompt', () => {
    const dto = toOpsIssueDto(makeMockRow(), {
      name: 'Example',
      domain: 'example.com',
      logoUrl: 'https://example.com/logo.png',
    });
    expect((dto as any).org_id).toBeUndefined();
    expect(dto.id).toBe(42);
    expect(dto.site_name).toBe('Example');
    expect(dto.site_domain).toBe('example.com');
    expect(dto.site_logo_url).toBe('https://example.com/logo.png');
    expect(dto.handoff_prompt).toContain('arcops issue show 42');
  });
});

describe('upsertDetectedOpsIssue & resolveDetectedOpsIssue', () => {
  test('updates existing active issue without resetting claimed_* or re-emitting event', async () => {
    const activeRow = makeMockRow({
      status: 'in_progress',
      claimedByType: 'agent_cli',
      claimedByLabel: 'claude@mac',
    });
    const updatedRow = { ...activeRow, title: 'Updated title' };
    let updateSetPayload: Record<string, unknown> | null = null;
    let emittedCount = 0;

    const db: any = {
      select() {
        const chain: any = {
          from: () => chain,
          where: () => chain,
          limit: () => Promise.resolve([activeRow]),
        };
        return chain;
      },
      update() {
        const chain: any = {
          set(payload: Record<string, unknown>) {
            updateSetPayload = payload;
            return chain;
          },
          where: () => chain,
          returning: () => Promise.resolve([updatedRow]),
        };
        return chain;
      },
    };

    const res = await upsertDetectedOpsIssue(
      {
        orgId: 'org_1',
        siteId: 7,
        kind: 'url_probe',
        severity: 'critical',
        fingerprint: 'url_probe:url_http_error:https://example.com/',
        title: 'Updated title',
        summary: 'Updated summary',
        evidenceJson: { observed: 'HTTP 502' },
        verificationMode: 'instant_probe',
        emitEventFn: async () => {
          emittedCount += 1;
          return null;
        },
      },
      db,
    );

    expect(res.action).toBe('updated');
    expect(emittedCount).toBe(0);
    expect(updateSetPayload).not.toBeNull();
    expect((updateSetPayload as any).claimedByType).toBeUndefined();
    expect((updateSetPayload as any).claimedByLabel).toBeUndefined();
  });

  test('respects active snooze on dismissed row and skips reopen/emit', async () => {
    const snoozedRow = makeMockRow({
      status: 'dismissed',
      snoozedUntil: new Date('2026-12-12T00:00:00.000Z'),
    });
    let selectCall = 0;
    let insertCalled = false;
    let emittedCount = 0;

    const db: any = {
      select() {
        selectCall += 1;
        const callNum = selectCall;
        const chain: any = {
          from: () => chain,
          where: () => chain,
          orderBy: () => chain,
          limit: () => Promise.resolve(callNum === 1 ? [] : [snoozedRow]),
        };
        return chain;
      },
      insert() {
        insertCalled = true;
        return { values: () => ({ returning: async () => [] }) };
      },
    };

    const res = await upsertDetectedOpsIssue(
      {
        orgId: 'org_1',
        siteId: 7,
        kind: 'url_probe',
        severity: 'warning',
        fingerprint: 'fp_snoozed',
        title: 'Snoozed issue',
        summary: 'Should not reopen',
        now: new Date('2026-12-10T06:00:00.000Z'),
        emitEventFn: async () => {
          emittedCount += 1;
          return null;
        },
      },
      db,
    );

    expect(res.action).toBe('snoozed');
    expect(insertCalled).toBe(false);
    expect(emittedCount).toBe(0);
  });

  test('emits ops.issue.opened for critical/warning but NOT info', async () => {
    const emittedTypes: string[] = [];
    const makeInsertDb = (severity: 'critical' | 'warning' | 'info') => {
      const inserted = makeMockRow({ severity });
      return {
        select() {
          const chain: any = {
            from: () => chain,
            where: () => chain,
            orderBy: () => chain,
            limit: () => Promise.resolve([]),
          };
          return chain;
        },
        insert() {
          return {
            values: () => ({
              returning: () => Promise.resolve([inserted]),
            }),
          };
        },
      } as any;
    };

    await upsertDetectedOpsIssue(
      {
        orgId: 'org_1',
        siteId: 7,
        kind: 'manual',
        severity: 'info',
        fingerprint: 'info_fp',
        title: 'Info note',
        summary: 'Low severity',
        emitEventFn: async (_siteId, type) => {
          emittedTypes.push(type);
          return null;
        },
      },
      makeInsertDb('info'),
    );
    expect(emittedTypes).toEqual([]);

    await upsertDetectedOpsIssue(
      {
        orgId: 'org_1',
        siteId: 7,
        kind: 'url_probe',
        severity: 'warning',
        fingerprint: 'warn_fp',
        title: 'Warning issue',
        summary: 'Needs look',
        emitEventFn: async (_siteId, type) => {
          emittedTypes.push(type);
          return null;
        },
      },
      makeInsertDb('warning'),
    );
    expect(emittedTypes).toEqual(['ops.issue.opened']);
  });

  test('resolveDetectedOpsIssue sets resolved status and verification_result_json', async () => {
    let setPayload: any = null;
    const resolvedRow = makeMockRow({ status: 'resolved' });
    const db: any = {
      update() {
        const chain: any = {
          set(p: any) {
            setPayload = p;
            return chain;
          },
          where: () => chain,
          returning: () => Promise.resolve([resolvedRow]),
        };
        return chain;
      },
    };
    const res = await resolveDetectedOpsIssue(
      'org_test',
      7,
      'fp',
      { passed: true, checked_at: '2026-12-10T06:00:00.000Z', detail: 'ok' },
      db,
    );
    expect(res?.status).toBe('resolved');
    expect(setPayload.status).toBe('resolved');
    expect(setPayload.verificationResultJson).toEqual({
      passed: true,
      checked_at: '2026-12-10T06:00:00.000Z',
      detail: 'ok',
    });
  });
});

describe('verifyOpsIssueNow', () => {
  test('returns pending_window without falsely failing for metric_window_7d and manual', async () => {
    const verifyAfter = new Date('2026-12-17T00:00:00.000Z');
    const r7d = await verifyOpsIssueNow(
      makeMockRow({ kind: 'gsc_drop', verificationMode: 'metric_window_7d', verifyAfter }),
    );
    expect(r7d.passed).toBeNull();
    expect(r7d.pending_window).toBe(true);
    expect(r7d.verify_after).toBe('2026-12-17T00:00:00.000Z');

    const rManual = await verifyOpsIssueNow(
      makeMockRow({ kind: 'manual', verificationMode: 'manual', verifyAfter: null }),
    );
    expect(rManual.passed).toBeNull();
    expect(rManual.pending_window).toBe(true);
  });

  test('verifies url_probe via SSRF-safe probe function', async () => {
    const issue = makeMockRow({
      kind: 'url_probe',
      verificationMode: 'instant_probe',
      evidenceJson: { metric: 'url_http_error', url: 'https://example.com/pricing' },
    });

    const passRes = await verifyOpsIssueNow(issue, {
      siteDomain: 'example.com',
      probeKeyUrlHealthFn: async () => ({
        url: 'https://example.com/pricing',
        http_status: 200,
        canonical_url: 'https://example.com/pricing',
        has_noindex: false,
        error: null,
        anomalies: [],
      }),
    });
    expect(passRes.passed).toBe(true);

    const failRes = await verifyOpsIssueNow(issue, {
      siteDomain: 'example.com',
      probeKeyUrlHealthFn: async () => ({
        url: 'https://example.com/pricing',
        http_status: 503,
        canonical_url: null,
        has_noindex: false,
        error: null,
        anomalies: [
          {
            metric: 'url_http_error',
            severity: 'critical',
            threshold: 'HTTP < 400',
            window: 'live',
            observed: 'HTTP 503',
            url: 'https://example.com/pricing',
            detail: 'Key URL returned HTTP 503',
          },
        ],
      }),
    });
    expect(failRes.passed).toBe(false);
  });

  test('verifies fact_sheet_stale and webhook_silence_72h', async () => {
    const now = new Date('2026-12-10T06:00:00.000Z');
    const staleDb = createSelectMockDb({
      site_context_nodes: [
        [
          {
            path: 'facts/policies/refund',
            status: 'active',
            staleAfter: new Date('2026-12-01T00:00:00Z'),
          },
        ],
      ],
    });
    const staleRes = await verifyOpsIssueNow(
      makeMockRow({ kind: 'fact_sheet_stale', verificationMode: 'instant_probe' }),
      { db: staleDb, now },
    );
    expect(staleRes.passed).toBe(false);

    const freshDb = createSelectMockDb({
      site_context_nodes: [
        [
          {
            path: 'facts/policies/refund',
            status: 'active',
            staleAfter: new Date('2027-01-01T00:00:00Z'),
          },
        ],
      ],
    });
    const freshRes = await verifyOpsIssueNow(
      makeMockRow({ kind: 'fact_sheet_stale', verificationMode: 'instant_probe' }),
      { db: freshDb, now },
    );
    expect(freshRes.passed).toBe(true);

    const silentDb = createSelectMockDb({
      stripe_webhook_events: [[{ n: 0, latestAt: null }]],
    });
    const silentRes = await verifyOpsIssueNow(
      makeMockRow({
        kind: 'revenue_anomaly',
        fingerprint: 'webhook_silence_72h',
        verificationMode: 'instant_probe',
      }),
      { db: silentDb, now },
    );
    expect(silentRes.passed).toBe(false);

    const activeWhDb = createSelectMockDb({
      stripe_webhook_events: [[{ n: 4, latestAt: now }]],
    });
    const activeWhRes = await verifyOpsIssueNow(
      makeMockRow({
        kind: 'revenue_anomaly',
        fingerprint: 'webhook_silence_72h',
        verificationMode: 'instant_probe',
      }),
      { db: activeWhDb, now },
    );
    expect(activeWhRes.passed).toBe(true);
  });
});

describe('deterministic probes & sweep wiring', () => {
  test('runRevenueAnomalyChecks upserts revenue_zero_24h, refund_spike_24h, webhook_silence_72h', async () => {
    const upserted: Array<{ fingerprint: string; kind: string; mode: string; severity: string }> =
      [];
    const resolved: string[] = [];

    const db = createSelectMockDb({
      sites: [[{ id: 9, orgId: 'org_1', domain: 'acme.dev', stripeSecretKey: 'enc_key' }]],
      outbound_events: [[], [], [], []],
      stripe_charges: [
        [{ provider: 'stripe', gross24h: 0, grossPrev7d: 20_000 }],
        [{ total: 25_000 }],
      ],
      stripe_refunds: [[{ n: 4, total: 10_000 }]],
      stripe_webhook_events: [[{ n: 0 }], [{ n: 5 }]],
    });

    const res = await runRevenueAnomalyChecks(new Date('2026-12-10T06:00:00.000Z'), {
      db,
      emitEventFn: async () => ({ eventId: 1, eventUid: 'evt_1', deliveryCount: 1 }),
      sendOpsAlertFn: async () => true,
      upsertIssueFn: async (input) => {
        upserted.push({
          fingerprint: input.fingerprint,
          kind: input.kind,
          mode: input.verificationMode ?? 'manual',
          severity: input.severity,
        });
        return { issue: makeMockRow(), action: 'created' };
      },
      resolveIssueFn: async (_orgId, _siteId, fp) => {
        resolved.push(fp);
        return null;
      },
    });

    expect(res.sites).toBe(1);
    expect(upserted).toEqual([
      {
        fingerprint: 'revenue_zero_24h:stripe',
        kind: 'revenue_anomaly',
        mode: 'instant_probe',
        severity: 'critical',
      },
      {
        fingerprint: 'revenue_zero_24h',
        kind: 'revenue_anomaly',
        mode: 'instant_probe',
        severity: 'critical',
      },
      {
        fingerprint: 'refund_spike_24h',
        kind: 'revenue_anomaly',
        mode: 'metric_window_7d',
        severity: 'warning',
      },
      {
        fingerprint: 'webhook_silence_72h',
        kind: 'revenue_anomaly',
        mode: 'instant_probe',
        severity: 'warning',
      },
    ]);
    expect(resolved).toEqual([]);
  });

  test('runOpsIssueHealthSweep never alerts daemon offline when org never configured a daemon', async () => {
    const upsertedFingerprints: string[] = [];
    const db = createSelectMockDb({
      sites: [[{ id: 1, orgId: 'org_no_daemon', domain: 'clean.dev', name: 'Clean' }]],
      site_context_nodes: [[]],
      gsc_site_links: [[]],
      app_settings: [[]],
      gsc_workspace_connections: [[]],
      gsc_site_connections: [[]],
      email_site_channels: [[]],
      telegram_bots: [[]],
      site_agent_policies: [[{ siteId: 1, enabledWorkflowsJson: { auto_draft_on_inbound: true } }]],
      agent_runtimes: [[]], // 0 runtimes ever registered!
      ops_issues: [[]],
    });

    await runOpsIssueHealthSweep({
      db,
      now: new Date('2026-12-10T06:00:00.000Z'),
      upsertIssueFn: async (input) => {
        upsertedFingerprints.push(input.fingerprint);
        return { issue: makeMockRow(), action: 'created' };
      },
      resolveIssueFn: async () => null,
    });

    expect(upsertedFingerprints).toEqual([]);
  });

  test('runOpsIssueHealthSweep detects stale fact sheet, unhealthy integrations, and offline daemon', async () => {
    const now = new Date('2026-12-10T06:00:00.000Z');
    const upsertedFingerprints: string[] = [];
    const updates: Array<{ status: string }> = [];

    const db: any = {
      ...createSelectMockDb({
        sites: [[{ id: 1, orgId: 'org_1', domain: 'acme.dev', name: 'Acme' }]],
        site_context_nodes: [
          [
            {
              siteId: 1,
              path: 'facts/policies/pricing',
              status: 'active',
              staleAfter: new Date('2026-12-01T00:00:00Z'),
            },
          ],
        ],
        gsc_site_links: [
          [{ siteId: 1, status: 'active', workspaceConnectionId: 10, lastError: null }],
        ],
        app_settings: [[]],
        gsc_workspace_connections: [
          [
            {
              id: 10,
              orgId: 'org_1',
              status: 'reconnect_required',
              lastHealthStatus: 'fail',
              lastHealthError: 'revoked',
            },
          ],
        ],
        gsc_site_connections: [[]],
        email_site_channels: [
          [
            {
              siteId: 1,
              direction: 'send',
              channelStatus: 'active',
              channelHealth: 'ok',
              channelError: null,
              connProvider: 'resend',
              connStatus: 'error',
              connHealth: 'fail',
              connError: 'bad key',
            },
          ],
        ],
        telegram_bots: [
          [
            {
              id: 5,
              siteId: 1,
              botUsername: 'acme_bot',
              status: 'error',
              lastError: 'bot123:secret',
            },
          ],
        ],
        site_agent_policies: [
          [{ siteId: 1, enabledWorkflowsJson: { auto_draft_on_inbound: true } }],
        ],
        agent_runtimes: [
          [
            {
              id: 8,
              orgId: 'org_1',
              status: 'online',
              lastHeartbeatAt: new Date('2026-12-10T05:30:00.000Z'),
            },
          ],
        ],
        ops_issues: [
          [
            {
              id: 99,
              siteId: 1,
              kind: 'gsc_drop',
              fingerprint: 'gsc_clicks_drop_7d_vs_28d',
              siteDomain: 'acme.dev',
            },
          ],
        ],
      }),
      update() {
        const chain: any = {
          set(p: any) {
            updates.push({ status: p.status });
            return chain;
          },
          where: () => Promise.resolve([]),
        };
        return chain;
      },
    };

    const res = await runOpsIssueHealthSweep({
      db,
      now,
      upsertIssueFn: async (input) => {
        upsertedFingerprints.push(input.fingerprint);
        return { issue: makeMockRow(), action: 'created' };
      },
      resolveIssueFn: async () => null,
      inspectGscFn: async () => ({
        site_id: 1,
        domain: 'acme.dev',
        checked_at: now.toISOString(),
        anchor_date: '2026-12-09',
        thresholds: {
          drop_pct: 40,
          min_baseline_clicks_weekly: 50,
          min_baseline_impressions_weekly: 500,
        },
        metrics: {
          anchor_date: '2026-12-09',
          recent_days: 7,
          baseline_days: 28,
          recent_7d: { clicks: 100, impressions: 1000 },
          baseline_weekly: { clicks: 100, impressions: 1000 },
          clicks_change_pct: 0,
          impressions_change_pct: 0,
        },
        urls_checked: [],
        anomalies: [],
      }),
    });

    expect(upsertedFingerprints.sort()).toEqual([
      'fact_sheet_stale',
      'integration_health:agent_daemon',
      'integration_health:email',
      'integration_health:google_gsc',
      'integration_health:telegram:5',
    ]);
    expect(res.verifyingResolved).toBe(1);
    expect(updates).toEqual([{ status: 'resolved' }]);
  });
});

describe('workspace issues auth scope enforcement', () => {
  function makeRes() {
    const res: any = {
      statusCode: 200,
      headers: {} as Record<string, string>,
      body: null as unknown,
      setHeader(k: string, v: string) {
        this.headers[k] = v;
      },
      status(code: number) {
        this.statusCode = code;
        return this;
      },
      json(data: unknown) {
        this.body = data;
        return this;
      },
    };
    return res;
  }

  test('rejects agent_runtime scope on read and write issue endpoints', async () => {
    const readWrapper = withAuthOrToken(
      workspaceIssuesHandler,
      { requiredScope: { GET: 'read', POST: 'write' } },
      {
        resolveApiKeyFn: async () => ({
          orgId: 'org_1',
          scope: 'agent_runtime',
          source: 'ba-key',
          siteConstraint: null,
          userId: null,
          email: null,
          viaToken: null,
          keyId: 'k_rt',
        }),
      },
    );

    const resGet = makeRes();
    await readWrapper(
      {
        method: 'GET',
        url: '/api/workspace/issues',
        headers: { authorization: 'Bearer arcops_rt' },
        query: {},
      },
      resGet,
    );
    expect(resGet.statusCode).toBe(403);
    expect((resGet.body as any).error.code).toBe('insufficient_scope');

    const claimWrapper = withAuthOrToken(
      workspaceIssueClaimHandler,
      { requiredScope: 'write' },
      {
        resolveApiKeyFn: async () => ({
          orgId: 'org_1',
          scope: 'agent_runtime',
          source: 'ba-key',
          siteConstraint: null,
          userId: null,
          email: null,
          viaToken: null,
          keyId: 'k_rt',
        }),
      },
    );

    const resClaim = makeRes();
    await claimWrapper(
      {
        method: 'POST',
        url: '/api/workspace/issues/1/claim',
        headers: { authorization: 'Bearer arcops_rt' },
        query: { issueId: '1' },
        body: {},
      },
      resClaim,
    );
    expect(resClaim.statusCode).toBe(403);
    expect((resClaim.body as any).error.code).toBe('insufficient_scope');
  });
});

describe('regression guards for url_probe, metric_window_7d, and revenue_anomaly sweep', () => {
  test('verifyOpsIssueNow fails url_noindex_detected and url_canonical_mismatch on HTTP >= 400 or fetch error', async () => {
    const noindexIssue = makeMockRow({
      kind: 'url_probe',
      fingerprint: 'url_probe:url_noindex_detected:https://example.com/docs',
      verificationMode: 'instant_probe',
      evidenceJson: { metric: 'url_noindex_detected', url: 'https://example.com/docs' },
    });
    const httpErrRes = await verifyOpsIssueNow(noindexIssue, {
      siteDomain: 'example.com',
      probeKeyUrlHealthFn: async () => ({
        url: 'https://example.com/docs',
        http_status: 500,
        canonical_url: null,
        has_noindex: false,
        error: null,
        anomalies: [
          {
            metric: 'url_http_error',
            severity: 'critical',
            threshold: 'HTTP < 400',
            window: 'live',
            observed: 'HTTP 500',
            url: 'https://example.com/docs',
            detail: 'Key URL returned HTTP 500',
          },
        ],
      }),
    });
    expect(httpErrRes.passed).toBe(false);

    const canonicalIssue = makeMockRow({
      kind: 'url_probe',
      fingerprint: 'url_probe:url_canonical_mismatch:https://example.com/pricing',
      verificationMode: 'instant_probe',
      evidenceJson: { metric: 'url_canonical_mismatch', url: 'https://example.com/pricing' },
    });
    const netErrRes = await verifyOpsIssueNow(canonicalIssue, {
      siteDomain: 'example.com',
      probeKeyUrlHealthFn: async () => ({
        url: 'https://example.com/pricing',
        http_status: null,
        canonical_url: null,
        has_noindex: false,
        error: 'fetch failed',
        anomalies: [],
      }),
    });
    expect(netErrRes.passed).toBe(false);
  });

  test('runOpsIssueHealthSweep keeps verifying gsc_drop open when baseline_days < 7 and reopens revenue_zero_24h when not cleared', async () => {
    const now = new Date('2026-12-10T06:00:00.000Z');
    const updates: Array<{ status: string }> = [];

    const db: any = {
      ...createSelectMockDb({
        sites: [[{ id: 1, orgId: 'org_1', domain: 'acme.dev', name: 'Acme' }]],
        site_context_nodes: [[]],
        gsc_site_links: [[]],
        app_settings: [[]],
        gsc_workspace_connections: [[]],
        gsc_site_connections: [[]],
        email_site_channels: [[]],
        telegram_bots: [[]],
        site_agent_policies: [[]],
        agent_runtimes: [[]],
        ops_issues: [
          [
            {
              id: 101,
              siteId: 1,
              kind: 'gsc_drop',
              fingerprint: 'gsc_clicks_drop_7d_vs_28d',
              siteDomain: 'acme.dev',
            },
            {
              id: 102,
              siteId: 1,
              kind: 'revenue_anomaly',
              fingerprint: 'revenue_zero_24h',
              siteDomain: 'acme.dev',
            },
          ],
        ],
      }),
      update() {
        const chain: any = {
          set(p: any) {
            updates.push({ status: p.status });
            return chain;
          },
          where: () => Promise.resolve([]),
        };
        return chain;
      },
    };

    const res = await runOpsIssueHealthSweep({
      db,
      now,
      upsertIssueFn: async () => ({ issue: makeMockRow(), action: 'updated' }),
      resolveIssueFn: async () => null,
      inspectGscFn: async () => ({
        site_id: 1,
        domain: 'acme.dev',
        checked_at: now.toISOString(),
        anchor_date: '2026-12-09',
        thresholds: {
          drop_pct: 40,
          min_baseline_clicks_weekly: 50,
          min_baseline_impressions_weekly: 500,
        },
        metrics: {
          anchor_date: '2026-12-09',
          recent_days: 7,
          baseline_days: 4,
          recent_7d: { clicks: 10, impressions: 100 },
          baseline_weekly: { clicks: 10, impressions: 100 },
          clicks_change_pct: null,
          impressions_change_pct: null,
        },
        urls_checked: [],
        anomalies: [],
      }),
      evalRevenueFn: async () => ({
        firing: false,
        cleared: false,
        threshold: '$100/day baseline & $0 in 24h',
        observed: '$0 in 24h',
        detail: '24h revenue still $0',
      }),
    });

    expect(res.verifyingResolved).toBe(0);
    expect(res.verifyingReopened).toBe(1);
    expect(updates).toEqual([{ status: 'open' }]);
  });

  test('toOpsIssueDto attaches structured playbook for all issue kinds', () => {
    const kinds = [
      'revenue_anomaly',
      'gsc_drop',
      'url_probe',
      'fact_sheet_stale',
      'integration_health',
      'support_pattern',
      'authority_broken_backlink',
      'manual',
    ] as const;
    for (const kind of kinds) {
      const dto = toOpsIssueDto(
        makeMockRow({
          kind,
          fingerprint: kind === 'revenue_anomaly' ? 'revenue_zero_24h' : `${kind}:fp`,
        }),
        { name: 'Example', domain: 'example.com' },
      );
      expect(dto.playbook.summary.length).toBeGreaterThan(10);
      expect(dto.playbook.steps.length).toBeGreaterThan(0);
      expect(dto.playbook.recommended_commands.length).toBeGreaterThan(0);
      expect(dto.playbook.verification_hint.length).toBeGreaterThan(10);
    }
  });

  test('verifyOpsIssueNow supports revenue_zero_24h and authority_broken_backlink instant probes', async () => {
    const revPass = await verifyOpsIssueNow(
      makeMockRow({
        kind: 'revenue_anomaly',
        fingerprint: 'revenue_zero_24h',
        verificationMode: 'instant_probe',
      }),
      {
        db: createSelectMockDb({}),
        evalRevenueAnomalyFn: async () => ({
          firing: false,
          cleared: true,
          threshold: 'prev_7d_gross_cents >= 5000',
          observed: 'gross_cents_24h=4900 prev_7d_gross_cents=20000',
          detail: '24h revenue active (gross_cents_24h=4900).',
        }),
      },
    );
    expect(revPass.passed).toBe(true);

    const revFail = await verifyOpsIssueNow(
      makeMockRow({
        kind: 'revenue_anomaly',
        fingerprint: 'revenue_zero_24h',
        verificationMode: 'instant_probe',
      }),
      {
        db: createSelectMockDb({}),
        evalRevenueAnomalyFn: async () => ({
          firing: true,
          cleared: false,
          threshold: 'prev_7d_gross_cents >= 5000',
          observed: 'gross_cents_24h=0 prev_7d_gross_cents=20000',
          detail: 'Zero succeeded revenue in last 24h.',
        }),
      },
    );
    expect(revFail.passed).toBe(false);

    const brokenPass = await verifyOpsIssueNow(
      makeMockRow({
        kind: 'authority_broken_backlink',
        fingerprint: 'authority_broken_backlink:https://example.com/old-page',
        evidenceJson: { url: 'https://example.com/old-page' },
        verificationMode: 'instant_probe',
      }),
      {
        siteDomain: 'example.com',
        verifyBrokenTargetsLiveFn: async (rows) => ({
          activeRows: [],
          resolvedRows: rows.map((r) => ({ ...r, statusCode: 200 })),
          diagnosticsByUrl: {},
        }),
      },
    );
    expect(brokenPass.passed).toBe(true);

    const brokenFail = await verifyOpsIssueNow(
      makeMockRow({
        kind: 'authority_broken_backlink',
        fingerprint: 'authority_broken_backlink:https://example.com/old-page',
        evidenceJson: { url: 'https://example.com/old-page' },
        verificationMode: 'instant_probe',
      }),
      {
        siteDomain: 'example.com',
        verifyBrokenTargetsLiveFn: async (rows) => ({
          activeRows: rows.map((r) => ({ ...r, statusCode: 404 })),
          resolvedRows: [],
          diagnosticsByUrl: {},
        }),
      },
    );
    expect(brokenFail.passed).toBe(false);
  });

  test('runOpsIssueHealthSweep upserts and auto-resolves authority_broken_backlink from snapshots', async () => {
    const upserted: Array<{ kind: string; fingerprint: string }> = [];
    const resolved: string[] = [];

    const db: any = createSelectMockDb({
      sites: [[{ id: 1, orgId: 'org_1', domain: 'acme.dev', name: 'Acme' }]],
      site_context_nodes: [[]],
      gsc_site_links: [[]],
      app_settings: [[]],
      gsc_workspace_connections: [[]],
      gsc_site_connections: [[]],
      email_site_channels: [[]],
      telegram_bots: [[]],
      site_agent_policies: [[]],
      agent_runtimes: [[]],
      site_authority_snapshots: [
        [
          {
            siteId: 1,
            summary: {
              brokenTargetsComplete: true,
              brokenTargets: [
                {
                  url: 'https://acme.dev/missing',
                  sourceUrl: 'https://blog.partner.io/post',
                  sourceDomain: 'blog.partner.io',
                  statusCode: 404,
                },
                {
                  url: 'https://acme.dev/fixed',
                  sourceUrl: 'https://news.partner.io/link',
                  sourceDomain: 'news.partner.io',
                  statusCode: 404,
                },
              ],
            },
            weekStart: new Date('2026-12-08T00:00:00.000Z'),
            fetchedAt: new Date('2026-12-10T00:00:00.000Z'),
          },
        ],
      ],
      ops_issues: [
        [
          {
            siteId: 1,
            kind: 'authority_broken_backlink',
            fingerprint: 'authority_broken_backlink:https://acme.dev/stale-cleared',
          },
        ],
        [],
      ],
    });

    const res = await runOpsIssueHealthSweep({
      db,
      now: new Date('2026-12-10T06:00:00.000Z'),
      upsertIssueFn: async (input) => {
        upserted.push({ kind: input.kind, fingerprint: input.fingerprint });
        return { issue: makeMockRow(), action: 'created' };
      },
      resolveIssueFn: async (_orgId, _siteId, fp) => {
        resolved.push(fp);
        return makeMockRow({ fingerprint: fp, status: 'resolved' });
      },
      verifyBrokenTargetsFn: async (rows) => ({
        activeRows: rows.filter((r) => r.url.endsWith('/missing')),
        resolvedRows: rows.filter((r) => r.url.endsWith('/fixed')),
        diagnosticsByUrl: {},
      }),
    });

    expect(res.upserted).toBe(1);
    expect(upserted).toEqual([
      {
        kind: 'authority_broken_backlink',
        fingerprint: 'authority_broken_backlink:https://acme.dev/missing',
      },
    ]);
    expect(resolved).toContain('authority_broken_backlink:https://acme.dev/fixed');
    expect(resolved).toContain('authority_broken_backlink:https://acme.dev/stale-cleared');
  });

  test('syncAuthorityBrokenBacklinkIssuesForSite keeps targets beyond slice(0, 25) active and skips missing-target close when snapshotComplete is false', async () => {
    const { syncAuthorityBrokenBacklinkIssuesForSite } =
      await import('@/lib/site-authority-refresh');

    const rows = Array.from({ length: 27 }, (_, idx) => ({
      url: `https://acme.dev/broken-${idx + 1}`,
      sourceUrl: `https://partner.io/post-${idx + 1}`,
      sourceDomain: 'partner.io',
      statusCode: 404,
    }));

    const upsertedFingerprints: string[] = [];
    const resolvedFingerprints: string[] = [];
    const res = await syncAuthorityBrokenBacklinkIssuesForSite({
      orgId: 'org-1',
      siteId: 1,
      siteDomain: 'acme.dev',
      activeRows: rows,
      snapshotComplete: true,
      activeIssueFingerprints: [
        'authority_broken_backlink:https://acme.dev/broken-26',
        'authority_broken_backlink:https://acme.dev/truly-gone',
      ],
      upsertIssueFn: async (input) => {
        upsertedFingerprints.push(input.fingerprint);
        return { issue: makeMockRow(), action: 'updated' };
      },
      resolveIssueFn: async (_orgId, _siteId, fp) => {
        resolvedFingerprints.push(fp);
        return makeMockRow({ fingerprint: fp, status: 'resolved' });
      },
    });

    expect(upsertedFingerprints).toHaveLength(25);
    expect(resolvedFingerprints).toEqual(['authority_broken_backlink:https://acme.dev/truly-gone']);
    expect(res.resolved).toBe(1);

    const incompleteResolved: string[] = [];
    await syncAuthorityBrokenBacklinkIssuesForSite({
      orgId: 'org-1',
      siteId: 1,
      siteDomain: 'acme.dev',
      activeRows: rows.slice(0, 1),
      snapshotComplete: false,
      activeIssueFingerprints: ['authority_broken_backlink:https://acme.dev/on-page-2'],
      upsertIssueFn: async () => ({ issue: makeMockRow(), action: 'updated' }),
      resolveIssueFn: async (_orgId, _siteId, fp) => {
        incompleteResolved.push(fp);
        return makeMockRow({ fingerprint: fp, status: 'resolved' });
      },
    });
    expect(incompleteResolved).toEqual([]);
  });

  test('runOpsIssueHealthSweep and verifyOpsIssueNow filter runtimes by site eligibility and preserve unknown-completeness backlink issues', async () => {
    const { verifyOpsIssueNow } = await import('@/lib/ops-issues');
    const now = new Date('2026-12-10T06:00:00.000Z');
    const upserted: string[] = [];
    const resolved: string[] = [];

    // Site 1 has auto-draft enabled and its own offline runtime (siteId: 1);
    // Site 2 has an online runtime bound exclusively to site 2 (siteId: 2).
    const sweepDb: any = createSelectMockDb({
      sites: [[{ id: 1, orgId: 'org_1', domain: 'site-a.dev', name: 'Site A' }]],
      site_context_nodes: [[]],
      gsc_site_links: [[]],
      app_settings: [[]],
      gsc_workspace_connections: [[]],
      gsc_site_connections: [[]],
      email_site_channels: [[]],
      telegram_bots: [[]],
      site_agent_policies: [[{ siteId: 1, enabledWorkflowsJson: { auto_draft_on_inbound: true } }]],
      agent_runtimes: [
        [
          {
            id: 11,
            orgId: 'org_1',
            siteId: 1,
            status: 'offline',
            lastHeartbeatAt: new Date(now.getTime() - 30 * 60 * 1000),
          },
          {
            id: 12,
            orgId: 'org_1',
            siteId: 2,
            status: 'online',
            lastHeartbeatAt: now,
          },
        ],
      ],
      site_authority_snapshots: [
        [
          {
            siteId: 1,
            // brokenTargetsComplete omitted -> unknown completeness -> must NOT close unprobed stale-missing
            summary: {
              brokenTargets: [
                {
                  url: 'https://site-a.dev/missing',
                  sourceUrl: 'https://partner.io/a',
                  sourceDomain: 'partner.io',
                  statusCode: 404,
                },
              ],
            },
            weekStart: new Date('2026-12-08T00:00:00.000Z'),
            fetchedAt: new Date('2026-12-10T00:00:00.000Z'),
          },
        ],
      ],
      ops_issues: [
        [
          {
            siteId: 1,
            kind: 'authority_broken_backlink',
            fingerprint: 'authority_broken_backlink:https://site-a.dev/unprobed-on-page-2',
          },
        ],
        [],
      ],
    });

    await runOpsIssueHealthSweep({
      db: sweepDb,
      now,
      upsertIssueFn: async (input) => {
        upserted.push(input.fingerprint);
        return { issue: makeMockRow(), action: 'created' };
      },
      resolveIssueFn: async (_orgId, _siteId, fp) => {
        resolved.push(fp);
        return makeMockRow({ fingerprint: fp, status: 'resolved' });
      },
      verifyBrokenTargetsFn: async (rows) => ({
        activeRows: [...rows],
        resolvedRows: [],
        diagnosticsByUrl: {},
      }),
    });

    expect(upserted).toContain('integration_health:agent_daemon');
    expect(resolved).not.toContain(
      'authority_broken_backlink:https://site-a.dev/unprobed-on-page-2',
    );

    // Manual verifyOpsIssueNow also ignores Site 2's online runtime when verifying Site 1's agent_daemon issue
    const verifyDb: any = createSelectMockDb({
      site_agent_policies: [[{ enabledWorkflowsJson: { auto_draft_on_inbound: true } }]],
      agent_runtimes: [
        [
          {
            id: 11,
            siteId: 1,
            status: 'offline',
            lastHeartbeatAt: new Date(now.getTime() - 30 * 60 * 1000),
          },
          {
            id: 12,
            siteId: 2,
            status: 'online',
            lastHeartbeatAt: now,
          },
        ],
      ],
    });
    const verifyRes = await verifyOpsIssueNow(
      makeMockRow({
        siteId: 1,
        orgId: 'org_1',
        kind: 'integration_health',
        fingerprint: 'integration_health:agent_daemon',
      }),
      { db: verifyDb, siteDomain: 'site-a.dev', now },
    );
    expect(verifyRes.passed).toBe(false);
  });

  test('isNonPageBrokenBacklinkTarget filters API endpoints, 401/405, and template placeholders while keeping real pages', async () => {
    const { isNonPageBrokenBacklinkTarget, syncAuthorityBrokenBacklinkIssuesForSite } =
      await import('@/lib/site-authority-refresh');

    for (const row of [
      { url: 'https://api.piapi.ai/v1/chat/completions', statusCode: 404 },
      { url: 'https://api.piapi.ai/api/v1/task', statusCode: 404 },
      { url: 'https://api.piapi.ai/api/v1/task/%7B%7Btask_id%7D%7D', statusCode: 401 },
      { url: 'https://example.com/docs/{{endpoint}}', statusCode: 404 },
      { url: 'https://example.com/users/{id}/profile', statusCode: 404 },
      { url: 'https://example.com/items/<slug>', statusCode: 404 },
      { url: 'https://example.com/submit', statusCode: 405 },
      { url: 'https://example.com/private', statusCode: 401 },
      { url: 'https://mcp.example.com/stream', statusCode: 404 },
      { url: 'https://example.com/api/v2/models', statusCode: 404 },
    ]) {
      expect(isNonPageBrokenBacklinkTarget(row)).toBe(true);
    }

    for (const row of [
      { url: 'https://example.com/old-page', statusCode: 404 },
      { url: 'https://example.com/docs/api-reference', statusCode: 404 },
      { url: 'https://example.com/pricing', statusCode: 410 },
    ]) {
      expect(isNonPageBrokenBacklinkTarget(row)).toBe(false);
    }

    const upserted: string[] = [];
    const resolved: string[] = [];
    await syncAuthorityBrokenBacklinkIssuesForSite({
      orgId: 'org-1',
      siteId: 1,
      siteDomain: 'piapi.ai',
      activeRows: [
        {
          url: 'https://api.piapi.ai/v1/chat/completions',
          sourceUrl: 'https://blog.example/post',
          sourceDomain: 'blog.example',
          statusCode: 404,
        },
        {
          url: 'https://piapi.ai/old-landing',
          sourceUrl: 'https://blog.example/post',
          sourceDomain: 'blog.example',
          statusCode: 404,
        },
      ],
      snapshotComplete: true,
      activeIssueFingerprints: [
        'authority_broken_backlink:https://api.piapi.ai/v1/chat/completions',
        'authority_broken_backlink:https://piapi.ai/old-landing',
      ],
      upsertIssueFn: async (input) => {
        upserted.push(input.fingerprint);
        return { issue: makeMockRow(), action: 'updated' };
      },
      resolveIssueFn: async (_orgId, _siteId, fp) => {
        resolved.push(fp);
        return makeMockRow({ fingerprint: fp, status: 'resolved' });
      },
    });
    expect(upserted).toEqual(['authority_broken_backlink:https://piapi.ai/old-landing']);
    expect(resolved).toEqual([
      'authority_broken_backlink:https://api.piapi.ai/v1/chat/completions',
    ]);
  });

  test('verifyOpsIssueNow resolves utility noindex, redirected low-click http://, and API broken-backlink issues', async () => {
    const utilityRes = await verifyOpsIssueNow(
      makeMockRow({
        kind: 'url_probe',
        fingerprint: 'url_probe:url_noindex_detected:https://to3d.app/app/keys',
        evidenceJson: { metric: 'url_noindex_detected', url: 'https://to3d.app/app/keys' },
      }),
      { siteDomain: 'to3d.app' },
    );
    expect(utilityRes.passed).toBe(true);

    const apiBrokenRes = await verifyOpsIssueNow(
      makeMockRow({
        kind: 'authority_broken_backlink',
        fingerprint:
          'authority_broken_backlink:https://api.piapi.ai/api/v1/task/%7B%7Btask_id%7D%7D',
        evidenceJson: {
          url: 'https://api.piapi.ai/api/v1/task/%7B%7Btask_id%7D%7D',
          status_code: 401,
        },
      }),
      { siteDomain: 'piapi.ai' },
    );
    expect(apiBrokenRes.passed).toBe(true);

    const httpDb: any = {
      select(fields?: Record<string, unknown>) {
        const chain: any = {
          from: () => chain,
          where: () => chain,
          groupBy: () => chain,
          limit: () => chain,
          then: (resolve: (rows: any[]) => unknown) => {
            if (fields && 'cnt' in fields) {
              return Promise.resolve([{ cnt: 10 }]).then(resolve);
            }
            return Promise.resolve([
              { page: 'http://partner.example.com/', clicks: 4, impressions: 25 },
            ]).then(resolve);
          },
        };
        return chain;
      },
    };
    const httpRedirectRes = await verifyOpsIssueNow(
      makeMockRow({
        kind: 'url_probe',
        fingerprint: 'url_probe:gsc_http_url_indexed:http://partner.example.com/',
        evidenceJson: { metric: 'gsc_http_url_indexed', url: 'http://partner.example.com/' },
      }),
      {
        db: httpDb,
        siteDomain: 'partner.example.com',
        lookupFn: async () => [{ address: '93.184.216.34', family: 4 }],
        fetchFn: async () =>
          new Response('', { status: 301, headers: { location: 'https://partner.example.com/' } }),
      },
    );
    expect(httpRedirectRes.passed).toBe(true);
    expect(httpRedirectRes.detail).toContain('redirects cleanly to HTTPS');
  });
});
