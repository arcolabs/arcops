import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createHash, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import postgres from 'postgres';
import { signSessionCookie } from '@/tests/ba-session-cookie';
import { assertDisposablePostgresUrl } from '@/tests/disposable-postgres';

const PG_URL = process.env.ARCOPS_TEST_PG_URL ?? process.env.TEST_DATABASE_URL;
if (PG_URL) assertDisposablePostgresUrl(PG_URL, 'ARCOPS_TEST_PG_URL');
const describePg = PG_URL ? describe : describe.skip;

const TEST_SECRET = 'p'.repeat(32);

async function invokeRoute(
  specifier: string,
  request: Request,
  params: Record<string, string> = {},
): Promise<Response> {
  const mod: any = await import(specifier);
  const handlers = mod.Route?.options?.server?.handlers as Record<
    string,
    (ctx: { request: Request; params?: Record<string, string | undefined> }) => Promise<Response>
  >;
  if (!handlers) throw new Error(`route ${specifier} has no server.handlers`);
  const fn = handlers[request.method] ?? handlers.GET;
  return fn({ request, params });
}

describePg('Phase 2: Gear 3 fix_issue dispatch, playbooks, probes & managed tool gateway', () => {
  const marker = randomUUID().replaceAll('-', '').slice(0, 12);
  const orgAId = `p2_org_a_${marker}`;
  const orgBId = `p2_org_b_${marker}`;
  const ownerAId = `p2_owner_a_${marker}`;
  const userAId = `p2_user_a_${marker}`;
  const userBId = `p2_user_b_${marker}`;
  const siteADomain = `p2-site-a-${marker}.example.com`;
  const siteBDomain = `p2-site-b-${marker}.example.com`;

  let sql: ReturnType<typeof postgres>;
  let appClient: ReturnType<typeof postgres> | undefined;
  let siteAId: number;
  let siteBId: number;
  let sessionCookieA: string;
  let sessionCookieB: string;
  let orgAWriteKey: string;
  let orgAReadKey: string;
  let orgASendKey: string;
  let orgAAgentKey: string;
  let orgBWriteKey: string;

  beforeAll(async () => {
    process.env.DATABASE_URL = PG_URL!;
    process.env.BETTER_AUTH_URL ||= 'http://localhost:8080';
    process.env.BETTER_AUTH_SECRET = TEST_SECRET;
    process.env.ENCRYPTION_KEY ||= 'b'.repeat(64);
    process.env.ORG_API_RATE_LIMIT_PER_MIN = '0';

    sql = postgres(PG_URL!, { max: 2, prepare: false });

    const orgAMeta = JSON.stringify({
      _arcops_billing: {
        planTier: 'pro',
        creditsBalanceCents: 500,
      },
    });
    const orgBMeta = JSON.stringify({
      _arcops_billing: {
        planTier: 'pro',
        creditsBalanceCents: 500,
      },
    });

    await sql`
      INSERT INTO organization (id, name, slug, metadata, created_at)
      VALUES
        (${orgAId}, 'Phase2 Org A', ${orgAId}, ${orgAMeta}, now()),
        (${orgBId}, 'Phase2 Org B', ${orgBId}, ${orgBMeta}, now())
    `;
    await sql`
      INSERT INTO "user" (id, name, email, email_verified, created_at, updated_at)
      VALUES
        (${ownerAId}, 'Owner A', ${`owner-a-${marker}@test.dev`}, true, now(), now()),
        (${userAId}, 'Member A', ${`member-a-${marker}@test.dev`}, true, now(), now()),
        (${userBId}, 'Owner B', ${`owner-b-${marker}@test.dev`}, true, now(), now())
    `;
    await sql`
      INSERT INTO member (id, organization_id, user_id, role, created_at)
      VALUES
        (${`mema_own_${marker}`}, ${orgAId}, ${ownerAId}, 'owner', now()),
        (${`mema_${marker}`}, ${orgAId}, ${userAId}, 'member', now()),
        (${`memb_${marker}`}, ${orgBId}, ${userBId}, 'owner', now())
    `;

    const tokA = `p2_sess_a_${marker}`;
    const tokB = `p2_sess_b_${marker}`;
    await sql`
      INSERT INTO session (id, expires_at, token, created_at, updated_at, user_id, active_organization_id)
      VALUES
        (${`sa_${marker}`}, now() + interval '7 days', ${tokA}, now(), now(), ${userAId}, ${orgAId}),
        (${`sb_${marker}`}, now() + interval '7 days', ${tokB}, now(), now(), ${userBId}, ${orgBId})
    `;
    sessionCookieA = `arcops.session_token=${await signSessionCookie(tokA, TEST_SECRET)}`;
    sessionCookieB = `arcops.session_token=${await signSessionCookie(tokB, TEST_SECRET)}`;

    const [legacyA] = await sql<{ id: number }[]>`
      INSERT INTO users (email, name) VALUES (${`leg-a-${marker}@test.dev`}, 'Legacy A') RETURNING id
    `;
    const [legacyB] = await sql<{ id: number }[]>`
      INSERT INTO users (email, name) VALUES (${`leg-b-${marker}@test.dev`}, 'Legacy B') RETURNING id
    `;

    const [siteA] = await sql<{ id: number }[]>`
      INSERT INTO sites (org_id, user_id, domain, name)
      VALUES (${orgAId}, ${legacyA.id}, ${siteADomain}, 'Phase2 Product A')
      RETURNING id
    `;
    const [siteB] = await sql<{ id: number }[]>`
      INSERT INTO sites (org_id, user_id, domain, name)
      VALUES (${orgBId}, ${legacyB.id}, ${siteBDomain}, 'Phase2 Product B')
      RETURNING id
    `;
    siteAId = siteA.id;
    siteBId = siteB.id;

    const { systemDb } = await import('@/lib/db/tenant');
    appClient = (systemDb as any).$client;

    const { auth, API_KEY_SCOPES } = await import('@/lib/auth');
    const [wkA, rkA, skA, akA, wkB] = await Promise.all([
      auth.api.createApiKey({
        body: {
          name: `p2-write-a-${marker}`,
          organizationId: orgAId,
          userId: userAId,
          permissions: { arcops: [...API_KEY_SCOPES.write.arcops] },
          rateLimitEnabled: false,
        },
      }),
      auth.api.createApiKey({
        body: {
          name: `p2-read-a-${marker}`,
          organizationId: orgAId,
          userId: userAId,
          permissions: { arcops: [...API_KEY_SCOPES.read.arcops] },
          rateLimitEnabled: false,
        },
      }),
      auth.api.createApiKey({
        body: {
          name: `p2-send-a-${marker}`,
          organizationId: orgAId,
          userId: userAId,
          permissions: { arcops: [...API_KEY_SCOPES.send.arcops] },
          rateLimitEnabled: false,
        },
      }),
      auth.api.createApiKey({
        body: {
          name: `p2-agent-a-${marker}`,
          organizationId: orgAId,
          userId: userAId,
          permissions: { arcops: ['agent_runtime'] },
          metadata: { createdByUserId: userAId },
          rateLimitEnabled: false,
        },
      }),
      auth.api.createApiKey({
        body: {
          name: `p2-write-b-${marker}`,
          organizationId: orgBId,
          userId: userBId,
          permissions: { arcops: [...API_KEY_SCOPES.write.arcops] },
          rateLimitEnabled: false,
        },
      }),
    ]);

    orgAWriteKey = wkA.key;
    orgAReadKey = rkA.key;
    orgASendKey = skA.key;
    orgAAgentKey = akA.key;
    orgBWriteKey = wkB.key;
  }, 60_000);

  afterAll(async () => {
    await appClient?.end({ timeout: 2 }).catch(() => {});
    await sql?.end({ timeout: 2 }).catch(() => {});
  });

  test('migration 0116_phase2_dispatch_and_tool_gateway.sql is idempotent when re-executed', async () => {
    const migrationSql = readFileSync(
      join(process.cwd(), 'src/db/migrations/0116_phase2_dispatch_and_tool_gateway.sql'),
      'utf8',
    );
    const statements = migrationSql
      .split('--> statement-breakpoint')
      .map((s) => s.trim())
      .filter(Boolean);
    for (const stmt of statements) {
      await sql.unsafe(stmt);
    }
  });

  test('Track 1: heartbeat domain binding, browser-only dispatch hard lock, claim envelope, logs/complete, and issue detail', async () => {
    const agentHeaders = {
      authorization: `Bearer ${orgAAgentKey}`,
      'content-type': 'application/json',
    };
    const sessionHeadersA = {
      cookie: sessionCookieA,
      'content-type': 'application/json',
    };
    const sessionHeadersB = {
      cookie: sessionCookieB,
      'content-type': 'application/json',
    };

    // 1. Heartbeat rejects invalid bound_domains containing filesystem path characters
    for (const badDomain of ['/Users/kai/repo', 'foo\\bar', 'foo..bar.com', 'has space.com']) {
      const badHb = await invokeRoute(
        '@/routes/api/agent/runtimes/heartbeat',
        new Request('http://localhost/api/agent/runtimes/heartbeat', {
          method: 'POST',
          headers: agentHeaders,
          body: JSON.stringify({
            runtime_uid: `rt_bad_${marker}`,
            machine_name: 'maco-bad',
            capabilities: ['fix_issue'],
            bound_domains: [badDomain],
            driver: 'claude',
            status: 'online',
          }),
        }),
      );
      expect(badHb.status).toBe(422);
    }

    // 2. Register an ineligible runtime (support-only, different domain) and an eligible coding runtime
    const nonCodingUid = `rt_support_${marker}`;
    const codingUid = `rt_coding_${marker}`;

    const hbSupport = await invokeRoute(
      '@/routes/api/agent/runtimes/heartbeat',
      new Request('http://localhost/api/agent/runtimes/heartbeat', {
        method: 'POST',
        headers: agentHeaders,
        body: JSON.stringify({
          runtime_uid: nonCodingUid,
          machine_name: 'support-daemon',
          capabilities: ['draft_reply'],
          bound_domains: ['other-domain.example.com'],
          driver: 'codex',
          status: 'online',
        }),
      }),
    );
    expect(hbSupport.status).toBe(200);

    const hbCoding = await invokeRoute(
      '@/routes/api/agent/runtimes/heartbeat',
      new Request('http://localhost/api/agent/runtimes/heartbeat', {
        method: 'POST',
        headers: agentHeaders,
        body: JSON.stringify({
          runtime_uid: codingUid,
          machine_name: 'maco-coding-box',
          capabilities: ['draft_reply', 'fix_issue'],
          bound_domains: [siteADomain.toUpperCase()],
          driver: 'claude',
          status: 'online',
        }),
      }),
    );
    expect(hbCoding.status).toBe(200);
    const codingHbBody = (await hbCoding.json()) as { runtime: any };
    expect(codingHbBody.runtime.bound_domains).toEqual([siteADomain]);
    expect(codingHbBody.runtime.driver).toBe('claude');
    const codingRuntimeId = codingHbBody.runtime.id as number;
    const supportRuntimeId = ((await hbSupport.json()) as { runtime: { id: number } }).runtime.id;

    // 2b. Site-constrained agent_runtime key cannot overwrite a runtime bound to another domain
    const { auth } = await import('@/lib/auth');
    const siteAAgentRes = await auth.api.createApiKey({
      body: {
        name: `p2-site-agent-a-${marker}`,
        organizationId: orgAId,
        userId: userAId,
        permissions: { arcops: ['agent_runtime'] },
        metadata: { createdByUserId: userAId, siteId: siteAId },
        rateLimitEnabled: false,
      },
    });
    const siteAAgentHeaders = {
      authorization: `Bearer ${siteAAgentRes.key}`,
      'content-type': 'application/json',
    };
    const crossSiteHb = await invokeRoute(
      '@/routes/api/agent/runtimes/heartbeat',
      new Request('http://localhost/api/agent/runtimes/heartbeat', {
        method: 'POST',
        headers: siteAAgentHeaders,
        body: JSON.stringify({
          runtime_uid: nonCodingUid,
          machine_name: 'hijacked-support',
          capabilities: ['fix_issue'],
          bound_domains: [siteADomain],
          driver: 'claude',
          status: 'online',
        }),
      }),
    );
    expect(crossSiteHb.status).toBe(403);
    const sharedOrgHbBlocked = await invokeRoute(
      '@/routes/api/agent/runtimes/heartbeat',
      new Request('http://localhost/api/agent/runtimes/heartbeat', {
        method: 'POST',
        headers: siteAAgentHeaders,
        body: JSON.stringify({
          runtime_uid: codingUid,
          machine_name: 'maco-coding-box',
          capabilities: ['draft_reply', 'fix_issue'],
          bound_domains: [siteADomain],
          driver: 'claude',
          status: 'online',
        }),
      }),
    );
    expect(sharedOrgHbBlocked.status).toBe(403);

    const ownSiteRuntimeUid = `rt_site_a_owned_${marker}`;
    const sameSiteHb = await invokeRoute(
      '@/routes/api/agent/runtimes/heartbeat',
      new Request('http://localhost/api/agent/runtimes/heartbeat', {
        method: 'POST',
        headers: siteAAgentHeaders,
        body: JSON.stringify({
          runtime_uid: ownSiteRuntimeUid,
          machine_name: 'site-a-worker',
          capabilities: ['draft_reply'],
          bound_domains: [siteADomain],
          driver: 'claude',
          status: 'online',
        }),
      }),
    );
    expect(sameSiteHb.status).toBe(200);

    // 3. Create an open ops issue for Site A
    const createIssueRes = await invokeRoute(
      '@/routes/api/workspace/issues/index',
      new Request('http://localhost/api/workspace/issues', {
        method: 'POST',
        headers: { authorization: `Bearer ${orgAWriteKey}`, 'content-type': 'application/json' },
        body: JSON.stringify({
          site_id: siteAId,
          kind: 'authority_broken_backlink',
          severity: 'warning',
          fingerprint: `authority_broken_backlink:https://${siteADomain}/gone`,
          title: 'Broken backlink target returning 404',
          summary: 'Restore /gone -> /guides/main redirect.',
          verification_mode: 'instant_probe',
          evidence_json: {
            broken_targets: [`https://${siteADomain}/gone`],
          },
        }),
      }),
    );
    expect(createIssueRes.status).toBe(201);
    const createdIssue = ((await createIssueRes.json()) as { issue: any }).issue;
    expect(createdIssue.playbook).toBeTruthy();
    expect(createdIssue.playbook.summary).toBeString();
    const issueId = createdIssue.id as number;

    // 4. SECURITY HARD LOCK: API keys (read/write/send/agent_runtime) & shareLink CANNOT dispatch (403)
    for (const token of [orgAReadKey, orgAWriteKey, orgASendKey, orgAAgentKey]) {
      const res = await invokeRoute(
        '@/routes/api/workspace/issues/$issueId/dispatch',
        new Request(`http://localhost/api/workspace/issues/${issueId}/dispatch`, {
          method: 'POST',
          headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
          body: JSON.stringify({ runtime_id: codingRuntimeId }),
        }),
        { issueId: String(issueId) },
      );
      expect(res.status).toBe(403);
    }

    const shareDispatchRes = await invokeRoute(
      '@/routes/api/workspace/issues/$issueId/dispatch',
      new Request(`http://localhost/api/workspace/issues/${issueId}/dispatch`, {
        method: 'POST',
        headers: { 'x-arcops-share-token': 'shr_fake_token', 'content-type': 'application/json' },
        body: JSON.stringify({}),
      }),
      { issueId: String(issueId) },
    );
    expect(shareDispatchRes.status).toBe(403);

    // 5. Cross-org browser session returns 404; ineligible runtime returns 409
    const crossOrgDispatch = await invokeRoute(
      '@/routes/api/workspace/issues/$issueId/dispatch',
      new Request(`http://localhost/api/workspace/issues/${issueId}/dispatch`, {
        method: 'POST',
        headers: sessionHeadersB,
        body: JSON.stringify({}),
      }),
      { issueId: String(issueId) },
    );
    expect(crossOrgDispatch.status).toBe(404);

    const ineligibleDispatch = await invokeRoute(
      '@/routes/api/workspace/issues/$issueId/dispatch',
      new Request(`http://localhost/api/workspace/issues/${issueId}/dispatch`, {
        method: 'POST',
        headers: sessionHeadersA,
        body: JSON.stringify({ runtime_id: supportRuntimeId }),
      }),
      { issueId: String(issueId) },
    );
    expect(ineligibleDispatch.status).toBe(409);

    // 6. Browser session dispatch succeeds and marks issue in_progress + agent_runtime
    const dispatchRes = await invokeRoute(
      '@/routes/api/workspace/issues/$issueId/dispatch',
      new Request(`http://localhost/api/workspace/issues/${issueId}/dispatch`, {
        method: 'POST',
        headers: sessionHeadersA,
        body: JSON.stringify({ runtime_id: codingRuntimeId }),
      }),
      { issueId: String(issueId) },
    );
    expect(dispatchRes.status).toBe(200);
    const dispatchBody = (await dispatchRes.json()) as { job: any; issue: any };
    expect(dispatchBody.job.kind).toBe('fix_issue');
    expect(dispatchBody.job.issue_id).toBe(issueId);
    expect(dispatchBody.job.dispatched_by_user_id).toBe(userAId);
    expect(dispatchBody.job.target_runtime_id).toBe(codingRuntimeId);
    expect(dispatchBody.job.status).toBe('queued');
    expect(dispatchBody.issue.status).toBe('in_progress');
    expect(dispatchBody.issue.claimed_by_type).toBe('agent_runtime');
    expect(dispatchBody.issue.claimed_by_label).toBe('maco-coding-box');

    // Duplicate active dispatch returns 409
    const dupDispatch = await invokeRoute(
      '@/routes/api/workspace/issues/$issueId/dispatch',
      new Request(`http://localhost/api/workspace/issues/${issueId}/dispatch`, {
        method: 'POST',
        headers: sessionHeadersA,
        body: JSON.stringify({}),
      }),
      { issueId: String(issueId) },
    );
    expect(dupDispatch.status).toBe(409);

    // 7. Browser session MUST NOT access agent_runtime endpoints (403 agent_runtime_token_required)
    for (const [specifier, url, body] of [
      [
        '@/routes/api/agent/runtimes/heartbeat',
        'http://localhost/api/agent/runtimes/heartbeat',
        { runtime_uid: codingUid, machine_name: 'spoof', status: 'online' },
      ],
      [
        '@/routes/api/agent/jobs/claim',
        'http://localhost/api/agent/jobs/claim',
        { runtime_uid: codingUid, kinds: ['fix_issue'] },
      ],
    ] as const) {
      const browserAgentRes = await invokeRoute(
        specifier,
        new Request(url, {
          method: 'POST',
          headers: sessionHeadersA,
          body: JSON.stringify(body),
        }),
      );
      expect(browserAgentRes.status).toBe(403);
    }

    // Older daemon claiming with omitted `kinds` (defaults to ['draft_reply']) MUST NOT claim fix_issue
    const defaultClaimRes = await invokeRoute(
      '@/routes/api/agent/jobs/claim',
      new Request('http://localhost/api/agent/jobs/claim', {
        method: 'POST',
        headers: agentHeaders,
        body: JSON.stringify({ runtime_uid: codingUid }),
      }),
    );
    expect(defaultClaimRes.status).toBe(200);
    expect(((await defaultClaimRes.json()) as { claimed: any }).claimed).toBeNull();

    // Support daemon lacking fix_issue + bound domain cannot claim even if requesting fix_issue
    const supportClaimFixRes = await invokeRoute(
      '@/routes/api/agent/jobs/claim',
      new Request('http://localhost/api/agent/jobs/claim', {
        method: 'POST',
        headers: agentHeaders,
        body: JSON.stringify({ runtime_uid: nonCodingUid, kinds: ['fix_issue'] }),
      }),
    );
    expect(supportClaimFixRes.status).toBe(200);
    expect(((await supportClaimFixRes.json()) as { claimed: any }).claimed).toBeNull();

    // 8. Coding daemon claims fix_issue with kinds: ['fix_issue'] and gets data-only envelope
    const claimFixRes = await invokeRoute(
      '@/routes/api/agent/jobs/claim',
      new Request('http://localhost/api/agent/jobs/claim', {
        method: 'POST',
        headers: agentHeaders,
        body: JSON.stringify({ runtime_uid: codingUid, kinds: ['draft_reply', 'fix_issue'] }),
      }),
    );
    expect(claimFixRes.status).toBe(200);
    const claimedBody = (await claimFixRes.json()) as { claimed: any };
    expect(claimedBody.claimed).toBeTruthy();
    expect(claimedBody.claimed.job.job_uid).toBe(dispatchBody.job.job_uid);
    expect(claimedBody.claimed.job.kind).toBe('fix_issue');
    expect(claimedBody.claimed.site).toEqual({
      id: siteAId,
      name: 'Phase2 Product A',
      domain: siteADomain,
    });
    expect(claimedBody.claimed.issue.id).toBe(issueId);
    expect(claimedBody.claimed.issue.playbook.steps.length).toBeGreaterThan(0);
    expect(claimedBody.claimed.lease_token).toBeString();
    const claimJson = JSON.stringify(claimedBody.claimed);
    expect(claimJson).not.toContain('/Users/');
    expect(claimJson).not.toContain('/home/');

    const jobUid = dispatchBody.job.job_uid as string;
    const leaseToken = claimedBody.claimed.lease_token as string;

    // 9. Stream logs with secret redaction
    const logsRes = await invokeRoute(
      '@/routes/api/agent/jobs/$jobUid/logs',
      new Request(`http://localhost/api/agent/jobs/${jobUid}/logs`, {
        method: 'POST',
        headers: agentHeaders,
        body: JSON.stringify({
          runtime_uid: codingUid,
          lease_token: leaseToken,
          log_tail: 'Step 1 ok\nUsing token arcops_secret_1234567890abcdef during build',
        }),
      }),
      { jobUid },
    );
    expect(logsRes.status).toBe(200);
    const logsBody = (await logsRes.json()) as { job: any };
    expect(logsBody.job.status).toBe('running');
    expect(logsBody.job.log_tail).toContain('[REDACTED]');
    expect(logsBody.job.log_tail).not.toContain('arcops_secret_1234567890abcdef');

    // 10. Invalid pr_url rejected (422), valid completion updates job & ops_issue
    const badCompleteRes = await invokeRoute(
      '@/routes/api/agent/jobs/$jobUid/complete',
      new Request(`http://localhost/api/agent/jobs/${jobUid}/complete`, {
        method: 'POST',
        headers: agentHeaders,
        body: JSON.stringify({
          runtime_uid: codingUid,
          lease_token: leaseToken,
          status: 'completed',
          pr_url: 'javascript:alert(1)',
          summary: 'Bad link',
        }),
      }),
      { jobUid },
    );
    expect(badCompleteRes.status).toBe(422);

    const completeRes = await invokeRoute(
      '@/routes/api/agent/jobs/$jobUid/complete',
      new Request(`http://localhost/api/agent/jobs/${jobUid}/complete`, {
        method: 'POST',
        headers: agentHeaders,
        body: JSON.stringify({
          runtime_uid: codingUid,
          lease_token: leaseToken,
          status: 'completed',
          pr_url: 'https://github.com/arcolabs/p2-site/pull/42',
          summary: 'Added 301 redirect in nginx config (redacted arcops_secret_deadbeef1234)',
          log_tail: 'PR opened successfully',
        }),
      }),
      { jobUid },
    );
    expect(completeRes.status).toBe(200);
    const completeBody = (await completeRes.json()) as { job: any; issue: any };
    expect(completeBody.job.status).toBe('completed');
    expect(completeBody.job.result_pr_url).toBe('https://github.com/arcolabs/p2-site/pull/42');
    expect(completeBody.job.result_summary).toContain('[REDACTED]');
    expect(completeBody.job.result_summary).not.toContain('arcops_secret_deadbeef1234');
    expect(completeBody.issue.pr_url).toBe('https://github.com/arcolabs/p2-site/pull/42');
    expect(completeBody.issue.resolution_note).toContain('[REDACTED]');

    // 11. GET /api/workspace/issues/$issueId returns rich job/runtime/playbook view with zero lease_token leak
    // (API-key viewers have no human session identity -> eligible_runtimes stays empty; session owner sees eligible runtime)
    const detailRes = await invokeRoute(
      '@/routes/api/workspace/issues/$issueId/index',
      new Request(`http://localhost/api/workspace/issues/${issueId}`, {
        method: 'GET',
        headers: { authorization: `Bearer ${orgAReadKey}` },
      }),
      { issueId: String(issueId) },
    );
    expect(detailRes.status).toBe(200);
    const detailBody = (await detailRes.json()) as {
      issue: any;
      handoff_prompt: string;
      active_job: any;
      recent_jobs: any[];
      eligible_runtimes: any[];
      blocked_runtimes?: any[];
    };
    expect(detailBody.issue.id).toBe(issueId);
    expect(detailBody.issue.playbook.steps.length).toBeGreaterThan(0);
    expect(detailBody.handoff_prompt).toBeString();
    expect(detailBody.active_job).toBeNull();
    expect(detailBody.recent_jobs).toHaveLength(1);
    expect(detailBody.recent_jobs[0]).toMatchObject({
      job_uid: jobUid,
      kind: 'fix_issue',
      status: 'completed',
      runtime_id: codingRuntimeId,
      runtime_name: 'maco-coding-box',
      driver: 'claude',
      result_pr_url: 'https://github.com/arcolabs/p2-site/pull/42',
    });
    expect(detailBody.eligible_runtimes).toEqual([]);
    expect(detailBody.blocked_runtimes?.find((r) => r.runtime_uid === codingUid)?.denied_code).toBe(
      'org_membership_required',
    );
    expect(JSON.stringify(detailBody)).not.toContain(leaseToken);

    const sessionDetailRes = await invokeRoute(
      '@/routes/api/workspace/issues/$issueId/index',
      new Request(`http://localhost/api/workspace/issues/${issueId}`, {
        method: 'GET',
        headers: sessionHeadersA,
      }),
      { issueId: String(issueId) },
    );
    expect(sessionDetailRes.status).toBe(200);
    const sessionDetailBody = (await sessionDetailRes.json()) as { eligible_runtimes: any[] };
    expect(sessionDetailBody.eligible_runtimes.map((r) => r.runtime_uid)).toEqual([codingUid]);

    // 12. GET /api/agent/overview lists fix_issue jobs alongside draft_reply jobs
    const overviewRes = await invokeRoute(
      '@/routes/api/agent/overview',
      new Request('http://localhost/api/agent/overview?limit=10', {
        method: 'GET',
        headers: { authorization: `Bearer ${orgAReadKey}` },
      }),
    );
    expect(overviewRes.status).toBe(200);
    const overviewBody = (await overviewRes.json()) as { runtimes: any[]; jobs: any[] };
    const overviewCodingRt = overviewBody.runtimes.find((r) => r.runtimeUid === codingUid);
    expect(overviewCodingRt).toBeTruthy();
    expect(overviewCodingRt.boundDomains).toEqual([siteADomain]);
    expect(overviewCodingRt.driver).toBe('claude');
    const overviewFixJob = overviewBody.jobs.find((j) => j.jobUid === jobUid);
    expect(overviewFixJob).toBeTruthy();
    expect(overviewFixJob.kind).toBe('fix_issue');
    expect(overviewFixJob.threadId).toBeNull();
    expect(overviewFixJob.issueId).toBe(issueId);
    expect(overviewFixJob.resultPrUrl).toBe('https://github.com/arcolabs/p2-site/pull/42');

    // Clean up Track 1's verifying authority_broken_backlink issue so Track 2 measures only its own siteAId row.
    await sql`UPDATE ops_issues SET status = 'resolved', resolved_at = now() WHERE id = ${issueId}`;
  });

  test('Track 2: authority_broken_backlink sync/auto-resolve + Tool Gateway org-scoped cache, credits & endpoints', async () => {
    const { systemDb } = await import('@/lib/db/tenant');
    const { syncAuthorityBrokenBacklinkIssuesForSite } =
      await import('@/lib/site-authority-refresh');
    const { executeManagedTool } = await import('@/lib/tool-gateway/service');

    // 1. authority_broken_backlink issue upserts from snapshot brokenTargets and auto-resolves when cleared
    const upserted = await syncAuthorityBrokenBacklinkIssuesForSite({
      orgId: orgAId,
      siteId: siteAId,
      siteDomain: siteADomain,
      activeRows: [
        {
          url: `https://${siteADomain}/missing-doc`,
          sourceUrl: 'https://referring.example.com/post',
          sourceDomain: 'referring.example.com',
          statusCode: 404,
          rank: 15,
        },
      ],
      db: systemDb,
    });
    expect(upserted.upserted).toBe(1);

    const [activeBroken] = await sql<
      { id: number; kind: string; status: string; verification_mode: string }[]
    >`
      SELECT id, kind, status, verification_mode
      FROM ops_issues
      WHERE org_id = ${orgAId}
        AND site_id = ${siteAId}
        AND fingerprint = ${`authority_broken_backlink:https://${siteADomain}/missing-doc`}
      LIMIT 1
    `;
    expect(activeBroken?.kind).toBe('authority_broken_backlink');
    expect(activeBroken?.status).toBe('open');
    expect(activeBroken?.verification_mode).toBe('instant_probe');

    const cleared = await syncAuthorityBrokenBacklinkIssuesForSite({
      orgId: orgAId,
      siteId: siteAId,
      siteDomain: siteADomain,
      activeRows: [],
      snapshotComplete: true,
      db: systemDb,
    });
    expect(cleared.resolved).toBe(1);

    const [resolvedBroken] = await sql<{ status: string }[]>`
      SELECT status FROM ops_issues WHERE id = ${activeBroken.id} LIMIT 1
    `;
    expect(resolvedBroken?.status).toBe('resolved');

    // 2. Credit charging (2.5x markup) + failure refund + org-scoped cache isolation in real Postgres
    const creditDecision = {
      allowed: true as const,
      usage: {
        plan_tier: 'pro' as const,
        weekly_used_percent: 100,
        credits_remaining_cents: 500,
        auto_top_up: { enabled: false, threshold_cents: 0, amount_cents: 0 },
      },
    };
    const charged = await executeManagedTool(
      {
        orgId: orgAId,
        siteId: siteAId,
        actorType: 'human',
        toolName: 'seo.serp',
        provider: 'dataforseo_mock',
        cacheKey: `pg-test-serp-${marker}`,
        cacheTtlSeconds: 3600,
        estimatedRawCostUsd: 0.04,
        run: async () => ({ data: { items: ['result-a'] }, actualRawCostUsd: 0.04 }),
      },
      {
        db: systemDb,
        isSelfHostedFn: () => false,
        assertCapabilityFn: async () => creditDecision as any,
      },
    );
    // Math.ceil(0.04 * 2.5 * 100) = 10 cents
    expect(charged.usage.billing_mode).toBe('credit_charged');
    expect(charged.usage.billed_cents).toBe(10);

    const [orgAAfterCharge] = await sql<{ metadata: string }[]>`
      SELECT metadata FROM organization WHERE id = ${orgAId} LIMIT 1
    `;
    expect(JSON.parse(orgAAfterCharge.metadata)._arcops_billing.creditsBalanceCents).toBe(490);

    // Org A hits its own cache entry for 0 cents
    let ranSecondTime = false;
    const orgACached = await executeManagedTool(
      {
        orgId: orgAId,
        siteId: siteAId,
        actorType: 'human',
        toolName: 'seo.serp',
        provider: 'dataforseo_mock',
        cacheKey: `pg-test-serp-${marker}`,
        cacheTtlSeconds: 3600,
        estimatedRawCostUsd: 0.04,
        run: async () => {
          ranSecondTime = true;
          return { items: ['unexpected'] };
        },
      },
      {
        db: systemDb,
        isSelfHostedFn: () => false,
        assertCapabilityFn: async () => creditDecision as any,
      },
    );
    expect(ranSecondTime).toBe(false);
    expect(orgACached.usage.cache_hit).toBe(true);
    expect(orgACached.usage.billing_mode).toBe('cache_hit');
    expect(orgACached.usage.billed_cents).toBe(0);

    // Org B with the exact same cacheKey MUST NOT hit Org A's cache entry!
    let orgBRan = false;
    await executeManagedTool(
      {
        orgId: orgBId,
        siteId: siteBId,
        actorType: 'human',
        toolName: 'seo.serp',
        provider: 'dataforseo_mock',
        cacheKey: `pg-test-serp-${marker}`,
        cacheTtlSeconds: 3600,
        estimatedRawCostUsd: 0.02,
        run: async () => {
          orgBRan = true;
          return { items: ['org-b-fresh'] };
        },
      },
      {
        db: systemDb,
        isSelfHostedFn: () => false,
        assertCapabilityFn: async () => creditDecision as any,
      },
    );
    expect(orgBRan).toBe(true);

    // Failure refunds Org A's credits and marks ledger row refunded
    await expect(
      executeManagedTool(
        {
          orgId: orgAId,
          siteId: siteAId,
          actorType: 'human',
          toolName: 'seo.keywords',
          provider: 'dataforseo_mock',
          cacheKey: `pg-test-fail-${marker}`,
          cacheTtlSeconds: 3600,
          estimatedRawCostUsd: 0.04,
          run: async () => {
            throw new Error('upstream_boom');
          },
        },
        {
          db: systemDb,
          isSelfHostedFn: () => false,
          assertCapabilityFn: async () => creditDecision as any,
        },
      ),
    ).rejects.toThrow('upstream_boom');

    const [orgAAfterRefund] = await sql<{ metadata: string }[]>`
      SELECT metadata FROM organization WHERE id = ${orgAId} LIMIT 1
    `;
    expect(JSON.parse(orgAAfterRefund.metadata)._arcops_billing.creditsBalanceCents).toBe(490);

    // 3. Managed tool endpoints + org-scoped usage readback
    const authAgentA = {
      authorization: `Bearer ${orgAAgentKey}`,
      'content-type': 'application/json',
    };
    const kwRouteBlocked = await invokeRoute(
      '@/routes/api/sites/$id/tools/seo/keywords',
      new Request(`http://localhost/api/sites/${siteAId}/tools/seo/keywords`, {
        method: 'POST',
        headers: authAgentA,
        body: JSON.stringify({ seeds: ['test keyword'] }),
      }),
      { id: String(siteAId) },
    );
    expect(kwRouteBlocked.status).toBe(403);

    // Seed an org-scoped cache entry matching POST /api/sites/$id/tools/seo/keywords cache key
    const kwDigest = createHash('sha256')
      .update(
        JSON.stringify({
          siteId: siteAId,
          locationName: 'United States',
          languageName: 'English',
          limit: 50,
          seeds: ['alpha keyword'],
        }),
      )
      .digest('hex')
      .slice(0, 24);
    await sql`
      INSERT INTO tool_cache_entries (org_id, cache_key, tool_name, payload_json, expires_at)
      VALUES (
        ${orgAId},
        ${`seo.keywords:${siteAId}:${kwDigest}`},
        'seo.keywords',
        ${JSON.stringify({
          locationName: 'United States',
          languageName: 'English',
          seeds: ['alpha keyword'],
          rows: [
            {
              keyword: 'alpha keyword',
              seed: 'alpha keyword',
              searchVolume: 1200,
              competition: 0.4,
              competitionLevel: 'MEDIUM',
              cpc: 1.5,
              keywordDifficulty: 30,
            },
          ],
          seedCoverage: [{ seed: 'alpha keyword', returnedRows: 1, status: 'ok' }],
          totalCostUsd: 0,
        })}::jsonb,
        now() + interval '1 day'
      )
    `;
    const kwHitRes = await invokeRoute(
      '@/routes/api/sites/$id/tools/seo/keywords',
      new Request(`http://localhost/api/sites/${siteAId}/tools/seo/keywords`, {
        method: 'POST',
        headers: { authorization: `Bearer ${orgAWriteKey}`, 'content-type': 'application/json' },
        body: JSON.stringify({ seeds: ['alpha keyword'] }),
      }),
      { id: String(siteAId) },
    );
    expect(kwHitRes.status).toBe(200);
    const kwHitBody = (await kwHitRes.json()) as { rows: any[]; usage: any };
    expect(kwHitBody.usage.cache_hit).toBe(true);
    expect(kwHitBody.rows[0].keyword).toBe('alpha keyword');

    // GET /api/sites/$id/tools/authority (read key works for own org, 404 for foreign org)
    const authGetA = await invokeRoute(
      '@/routes/api/sites/$id/tools/authority/index',
      new Request(`http://localhost/api/sites/${siteAId}/tools/authority`, {
        method: 'GET',
        headers: { authorization: `Bearer ${orgAReadKey}` },
      }),
      { id: String(siteAId) },
    );
    expect(authGetA.status).toBe(200);
    const authGetCross = await invokeRoute(
      '@/routes/api/sites/$id/tools/authority/index',
      new Request(`http://localhost/api/sites/${siteAId}/tools/authority`, {
        method: 'GET',
        headers: { authorization: `Bearer ${orgBWriteKey}` },
      }),
      { id: String(siteAId) },
    );
    expect(authGetCross.status).toBe(404);

    // POST /api/managed-tools/execute validates domain & hits Org A scoped cache
    const managedDigest = createHash('sha256')
      .update(
        JSON.stringify({
          domain: siteADomain,
          locationName: 'United States',
          languageName: 'English',
          queries: ['brand query'],
        }),
      )
      .digest('hex')
      .slice(0, 24);
    await sql`
      INSERT INTO tool_cache_entries (org_id, cache_key, tool_name, payload_json, expires_at)
      VALUES (
        ${orgAId},
        ${`managed:seo.serp:${managedDigest}`},
        'seo.serp',
        ${JSON.stringify({ queries: ['brand query'], totalCostUsd: 0 })}::jsonb,
        now() + interval '1 day'
      )
    `;
    const managedExecRes = await invokeRoute(
      '@/routes/api/managed-tools/execute',
      new Request('http://localhost/api/managed-tools/execute', {
        method: 'POST',
        headers: { authorization: `Bearer ${orgAWriteKey}`, 'content-type': 'application/json' },
        body: JSON.stringify({
          tool_name: 'seo.serp',
          domain: siteADomain,
          params: { queries: ['brand query'] },
        }),
      }),
    );
    expect(managedExecRes.status).toBe(200);
    const managedExecBody = (await managedExecRes.json()) as { tool_name: string; usage: any };
    expect(managedExecBody.tool_name).toBe('seo.serp');
    expect(managedExecBody.usage.cache_hit).toBe(true);

    // GET /api/workspace/tools/usage returns org-scoped totals
    const usageRes = await invokeRoute(
      '@/routes/api/workspace/tools/usage',
      new Request('http://localhost/api/workspace/tools/usage?days=30', {
        method: 'GET',
        headers: { authorization: `Bearer ${orgAReadKey}` },
      }),
    );
    expect(usageRes.status).toBe(200);
    const usageBody = (await usageRes.json()) as { summary: any; entries: any[] };
    expect(usageBody.summary.total_calls).toBeGreaterThanOrEqual(4);
    expect(usageBody.summary.cache_hits).toBeGreaterThanOrEqual(3);
    expect(usageBody.summary.total_billed_cents).toBe(10);
    expect(usageBody.entries.some((r) => r.status === 'refunded')).toBe(true);

    // 4. Full-window usage aggregation does not drop oldest paid rows when >1000 cache hits exist
    const oldestCreated = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000);
    await sql`
      INSERT INTO tool_usage_ledger (
        usage_uid, org_id, site_id, actor_type, tool_name, provider, billing_mode,
        cache_hit, raw_cost_micros, billed_cents, status, request_meta_json, created_at, completed_at
      )
      VALUES (
        ${`tuse_oldest_paid_${marker}`},
        ${orgAId},
        ${siteAId},
        'human',
        'seo.keywords',
        'dataforseo_mock',
        'credit_charged',
        false,
        100000,
        25,
        'succeeded',
        '{}'::jsonb,
        ${oldestCreated},
        ${oldestCreated}
      )
    `;
    const bulkValues = Array.from({ length: 1005 }, (_, i) => ({
      usageUid: `tuse_bulk_${marker}_${i}`,
      orgId: orgAId,
      siteId: siteAId,
      actorType: 'human' as const,
      toolName: 'seo.serp',
      provider: 'dataforseo_mock',
      billingMode: 'cache_hit' as const,
      cacheHit: true,
      rawCostMicros: 0,
      billedCents: 0,
      status: 'succeeded' as const,
      requestMetaJson: {},
      createdAt: new Date(),
      completedAt: new Date(),
    }));
    const { toolUsageLedger } = await import('@/db/schema');
    await systemDb.insert(toolUsageLedger).values(bulkValues);

    const fullWindowRes = await invokeRoute(
      '@/routes/api/workspace/tools/usage',
      new Request('http://localhost/api/workspace/tools/usage?days=30', {
        method: 'GET',
        headers: { authorization: `Bearer ${orgAReadKey}` },
      }),
    );
    expect(fullWindowRes.status).toBe(200);
    const fullWindowBody = (await fullWindowRes.json()) as { summary: any; entries: any[] };
    expect(fullWindowBody.summary.total_calls).toBeGreaterThanOrEqual(1010);
    expect(fullWindowBody.summary.total_billed_cents).toBe(35); // 10 + 25 oldest paid call preserved
    expect(fullWindowBody.entries).toHaveLength(50);
  });

  test('Upgrade compatibility & lease renewal: 0115 legacy runtime claim, foreign-job guard, and fix_issue lease renewal', async () => {
    const { auth } = await import('@/lib/auth');
    const [siteAAgent, siteBAgent] = await Promise.all([
      auth.api.createApiKey({
        body: {
          name: `p2-up-a-${marker}`,
          organizationId: orgAId,
          userId: userAId,
          permissions: { arcops: ['agent_runtime'] },
          metadata: { createdByUserId: userAId, siteId: siteAId },
          rateLimitEnabled: false,
        },
      }),
      auth.api.createApiKey({
        body: {
          name: `p2-up-b-${marker}`,
          organizationId: orgBId,
          userId: userBId,
          permissions: { arcops: ['agent_runtime'] },
          metadata: { createdByUserId: userBId, siteId: siteBId },
          rateLimitEnabled: false,
        },
      }),
    ]);

    const [siteA2] = await sql<{ id: number }[]>`
      INSERT INTO sites (org_id, user_id, domain, name)
      SELECT ${orgAId}, user_id, ${`p2-site-a2-${marker}.example.com`}, 'Phase2 Product A2'
      FROM sites WHERE id = ${siteAId}
      RETURNING id
    `;
    const siteA2Agent = await auth.api.createApiKey({
      body: {
        name: `p2-up-a2-${marker}`,
        organizationId: orgAId,
        userId: userAId,
        permissions: { arcops: ['agent_runtime'] },
        metadata: { createdByUserId: userAId, siteId: siteA2.id },
        rateLimitEnabled: false,
      },
    });

    // 1. Simulate a 0115-upgraded runtime (site_id = NULL, ownership_scope = 'legacy') with no foreign jobs
    const legacyCleanUid = `rt_0115_clean_${marker}`;
    await sql`
      INSERT INTO agent_runtimes (org_id, site_id, ownership_scope, runtime_uid, machine_name, capabilities_json, status)
      VALUES (${orgAId}, NULL, 'legacy', ${legacyCleanUid}, 'pre-0116-box', '["draft_reply"]'::jsonb, 'online')
    `;

    // Site-constrained GET /api/sites/:id/agent/runtimes cannot see unbound legacy runtimes
    const listSiteA2Runtimes = await invokeRoute(
      '@/routes/api/sites/$id/agent/runtimes',
      new Request(`http://localhost/api/sites/${siteA2.id}/agent/runtimes`, {
        method: 'GET',
        headers: { authorization: `Bearer ${siteA2Agent.key}` },
      }),
      { id: String(siteA2.id) },
    );
    expect(listSiteA2Runtimes.status).toBe(200);
    const listSiteA2Body = (await listSiteA2Runtimes.json()) as {
      runtimes: Array<{ runtime_uid: string }>;
    };
    expect(listSiteA2Body.runtimes.some((r) => r.runtime_uid === legacyCleanUid)).toBe(false);

    // Legacy heartbeat preserves original access path without silently stealing ownership
    const legacyHb = await invokeRoute(
      '@/routes/api/agent/runtimes/heartbeat',
      new Request('http://localhost/api/agent/runtimes/heartbeat', {
        method: 'POST',
        headers: { authorization: `Bearer ${siteAAgent.key}`, 'content-type': 'application/json' },
        body: JSON.stringify({
          runtime_uid: legacyCleanUid,
          machine_name: 'pre-0116-box',
          capabilities: ['draft_reply'],
          status: 'online',
        }),
      }),
    );
    expect(legacyHb.status).toBe(200);

    // Site-constrained key cannot call POST /api/sites/:id/agent/runtimes/bind (403)
    const siteKeyBindBlocked = await invokeRoute(
      '@/routes/api/sites/$id/agent/runtimes/bind',
      new Request(`http://localhost/api/sites/${siteA2.id}/agent/runtimes/bind`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${siteA2Agent.key}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ runtime_uid: legacyCleanUid, scope: 'site' }),
      }),
      { id: String(siteA2.id) },
    );
    expect(siteKeyBindBlocked.status).toBe(403);

    // Browser session plain member (userAId) cannot bind runtime (403 org_admin_required)
    const memberBindBlocked = await invokeRoute(
      '@/routes/api/sites/$id/agent/runtimes/bind',
      new Request(`http://localhost/api/sites/${siteAId}/agent/runtimes/bind`, {
        method: 'POST',
        headers: {
          cookie: sessionCookieA,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ runtime_uid: legacyCleanUid, scope: 'site' }),
      }),
      { id: String(siteAId) },
    );
    expect(memberBindBlocked.status).toBe(403);

    // Workspace admin explicitly binds legacy runtime to Site A (using owner/write credential)
    const adminBindRes = await invokeRoute(
      '@/routes/api/sites/$id/agent/runtimes/bind',
      new Request(`http://localhost/api/sites/${siteAId}/agent/runtimes/bind`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${orgAWriteKey}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ runtime_uid: legacyCleanUid, scope: 'site' }),
      }),
      { id: String(siteAId) },
    );
    expect(adminBindRes.status).toBe(200);

    // Org-wide heartbeat preserves Site A binding (does not reset site_id to NULL or ownership_scope to 'org')
    const orgWideHbOnSiteBound = await invokeRoute(
      '@/routes/api/agent/runtimes/heartbeat',
      new Request('http://localhost/api/agent/runtimes/heartbeat', {
        method: 'POST',
        headers: { authorization: `Bearer ${orgAAgentKey}`, 'content-type': 'application/json' },
        body: JSON.stringify({
          runtime_uid: legacyCleanUid,
          machine_name: 'pre-0116-box',
          capabilities: ['draft_reply'],
          status: 'online',
        }),
      }),
    );
    expect(orgWideHbOnSiteBound.status).toBe(200);
    const [boundRowAfterOrgHb] = await sql<{ site_id: number | null; ownership_scope: string }[]>`
      SELECT site_id, ownership_scope FROM agent_runtimes WHERE runtime_uid = ${legacyCleanUid} LIMIT 1
    `;
    expect(boundRowAfterOrgHb?.site_id).toBe(siteAId);
    expect(boundRowAfterOrgHb?.ownership_scope).toBe('site');

    // Org-wide credential claiming on a Site-A-bound runtime CANNOT claim a Site A2 job
    const [threadA2Pre] = await sql<{ id: number }[]>`
      INSERT INTO inbox_threads (site_id, subject, status, last_message_at, channel, visibility)
      VALUES (${siteA2.id}, 'Site A2 queued check', 'open', now(), 'email', 'private')
      RETURNING id
    `;
    await sql`
      INSERT INTO agent_jobs (job_uid, org_id, site_id, kind, thread_id, status)
      VALUES (${`job_a2_scope_${marker}`}, ${orgAId}, ${siteA2.id}, 'draft_reply', ${threadA2Pre.id}, 'queued')
    `;
    const claimRespectsRuntimeSite = await invokeRoute(
      '@/routes/api/agent/jobs/claim',
      new Request('http://localhost/api/agent/jobs/claim', {
        method: 'POST',
        headers: { authorization: `Bearer ${orgAAgentKey}`, 'content-type': 'application/json' },
        body: JSON.stringify({ runtime_uid: legacyCleanUid }),
      }),
    );
    expect(claimRespectsRuntimeSite.status).toBe(200);
    expect(((await claimRespectsRuntimeSite.json()) as { claimed: any }).claimed).toBeNull();

    // Once bound to Site A, Site A's constrained key CAN list it, while Site A2 gets 403 on heartbeat
    const listSiteARuntimes = await invokeRoute(
      '@/routes/api/sites/$id/agent/runtimes',
      new Request(`http://localhost/api/sites/${siteAId}/agent/runtimes`, {
        method: 'GET',
        headers: { authorization: `Bearer ${siteAAgent.key}` },
      }),
      { id: String(siteAId) },
    );
    expect(listSiteARuntimes.status).toBe(200);
    const listSiteABody = (await listSiteARuntimes.json()) as {
      runtimes: Array<{ runtime_uid: string }>;
    };
    expect(listSiteABody.runtimes.some((r) => r.runtime_uid === legacyCleanUid)).toBe(true);

    const hijackAfterClaim = await invokeRoute(
      '@/routes/api/agent/runtimes/heartbeat',
      new Request('http://localhost/api/agent/runtimes/heartbeat', {
        method: 'POST',
        headers: {
          authorization: `Bearer ${siteA2Agent.key}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          runtime_uid: legacyCleanUid,
          machine_name: 'hijack-box',
          capabilities: ['draft_reply'],
          status: 'online',
        }),
      }),
    );
    expect(hijackAfterClaim.status).toBe(403);

    // Cross-org remains 409
    const crossOrgHb = await invokeRoute(
      '@/routes/api/agent/runtimes/heartbeat',
      new Request('http://localhost/api/agent/runtimes/heartbeat', {
        method: 'POST',
        headers: { authorization: `Bearer ${siteBAgent.key}`, 'content-type': 'application/json' },
        body: JSON.stringify({
          runtime_uid: legacyCleanUid,
          machine_name: 'foreign-org',
          capabilities: ['draft_reply'],
          status: 'online',
        }),
      }),
    );
    expect(crossOrgHb.status).toBe(409);

    // 2. A 0115-upgraded legacy runtime that already served Site A2 jobs cannot be claimed by Site A
    const legacyOrgUid = `rt_0115_shared_${marker}`;
    const [legacySharedRt] = await sql<{ id: number }[]>`
      INSERT INTO agent_runtimes (org_id, site_id, ownership_scope, runtime_uid, machine_name, capabilities_json, status)
      VALUES (${orgAId}, NULL, 'legacy', ${legacyOrgUid}, 'shared-0115-box', '["draft_reply"]'::jsonb, 'online')
      RETURNING id
    `;
    const [threadA2] = await sql<{ id: number }[]>`
      INSERT INTO inbox_threads (site_id, subject, status, last_message_at, channel, visibility)
      VALUES (${siteA2.id}, 'Site A2 thread', 'open', now(), 'email', 'private')
      RETURNING id
    `;
    await sql`
      INSERT INTO agent_jobs (job_uid, org_id, site_id, kind, thread_id, status, claimed_by_runtime_id)
      VALUES (${`job_a2_${marker}`}, ${orgAId}, ${siteA2.id}, 'draft_reply', ${threadA2.id}, 'completed', ${legacySharedRt.id})
    `;
    const blockedLegacyClaim = await invokeRoute(
      '@/routes/api/agent/runtimes/heartbeat',
      new Request('http://localhost/api/agent/runtimes/heartbeat', {
        method: 'POST',
        headers: { authorization: `Bearer ${siteAAgent.key}`, 'content-type': 'application/json' },
        body: JSON.stringify({
          runtime_uid: legacyOrgUid,
          machine_name: 'shared-0115-box',
          capabilities: ['draft_reply'],
          status: 'online',
        }),
      }),
    );
    expect(blockedLegacyClaim.status).toBe(403);

    // 3. fix_issue progress logs atomically renew lease_expires_at beyond initial 60s lease
    const codingRenewUid = `rt_renew_${marker}`;
    const codingHb = await invokeRoute(
      '@/routes/api/agent/runtimes/heartbeat',
      new Request('http://localhost/api/agent/runtimes/heartbeat', {
        method: 'POST',
        headers: { authorization: `Bearer ${orgAAgentKey}`, 'content-type': 'application/json' },
        body: JSON.stringify({
          runtime_uid: codingRenewUid,
          machine_name: 'renew-box',
          capabilities: ['fix_issue'],
          bound_domains: [siteADomain],
          driver: 'codex',
          status: 'online',
        }),
      }),
    );
    expect(codingHb.status).toBe(200);
    const codingRtId = ((await codingHb.json()) as { runtime: { id: number } }).runtime.id;

    const issue2Res = await invokeRoute(
      '@/routes/api/workspace/issues/index',
      new Request('http://localhost/api/workspace/issues', {
        method: 'POST',
        headers: { authorization: `Bearer ${orgAWriteKey}`, 'content-type': 'application/json' },
        body: JSON.stringify({
          site_id: siteAId,
          kind: 'url_probe',
          severity: 'warning',
          fingerprint: `url_probe:renew-${marker}`,
          title: 'Slow test fix issue',
          summary: 'Verify lease renewal on logs.',
        }),
      }),
    );
    expect(issue2Res.status).toBe(201);
    const issue2Id = ((await issue2Res.json()) as { issue: { id: number } }).issue.id;

    const dispatch2Res = await invokeRoute(
      '@/routes/api/workspace/issues/$issueId/dispatch',
      new Request(`http://localhost/api/workspace/issues/${issue2Id}/dispatch`, {
        method: 'POST',
        headers: { cookie: sessionCookieA, 'content-type': 'application/json' },
        body: JSON.stringify({ runtime_id: codingRtId }),
      }),
      { issueId: String(issue2Id) },
    );
    expect(dispatch2Res.status).toBe(200);

    const claim2Res = await invokeRoute(
      '@/routes/api/agent/jobs/claim',
      new Request('http://localhost/api/agent/jobs/claim', {
        method: 'POST',
        headers: { authorization: `Bearer ${orgAAgentKey}`, 'content-type': 'application/json' },
        body: JSON.stringify({
          runtime_uid: codingRenewUid,
          lease_seconds: 60,
          kinds: ['fix_issue'],
        }),
      }),
    );
    expect(claim2Res.status).toBe(200);
    const claim2Body = (await claim2Res.json()) as { claimed: any };
    const initialExpiresMs = new Date(claim2Body.claimed.job.lease_expires_at).getTime();

    const renewLogRes = await invokeRoute(
      '@/routes/api/agent/jobs/$jobUid/logs',
      new Request(`http://localhost/api/agent/jobs/${claim2Body.claimed.job.job_uid}/logs`, {
        method: 'POST',
        headers: { authorization: `Bearer ${orgAAgentKey}`, 'content-type': 'application/json' },
        body: JSON.stringify({
          runtime_uid: codingRenewUid,
          lease_token: claim2Body.claimed.lease_token,
          log_tail: 'still running long build...',
        }),
      }),
      { jobUid: claim2Body.claimed.job.job_uid },
    );
    expect(renewLogRes.status).toBe(200);
    const renewLogBody = (await renewLogRes.json()) as { job: any };
    expect(new Date(renewLogBody.job.lease_expires_at).getTime()).toBeGreaterThan(
      initialExpiresMs + 600_000,
    );

    // 4. Stale tool reservation reconciliation refunds credits idempotently
    const { reconcileStaleToolReservations } = await import('@/lib/tool-gateway/service');
    const { systemDb } = await import('@/lib/db/tenant');
    const staleCreated = new Date(Date.now() - 15 * 60 * 1000);
    await sql`
      INSERT INTO tool_usage_ledger (
        usage_uid, org_id, site_id, actor_type, tool_name, provider, billing_mode,
        cache_hit, raw_cost_micros, billed_cents, status, request_meta_json, created_at
      )
      VALUES (
        ${`tuse_pg_stale_${marker}`},
        ${orgAId},
        ${siteAId},
        'human',
        'seo.serp',
        'dataforseo_mock',
        'credit_charged',
        false,
        120000,
        30,
        'reserved',
        '{}'::jsonb,
        ${staleCreated}
      )
    `;
    const [balBeforeRec] = await sql<{ metadata: string }[]>`
      SELECT metadata FROM organization WHERE id = ${orgAId} LIMIT 1
    `;
    const centsBeforeRec = JSON.parse(balBeforeRec.metadata)._arcops_billing.creditsBalanceCents;
    const rec1 = await reconcileStaleToolReservations(systemDb, { orgId: orgAId });
    expect(rec1).toEqual({ reconciled: 1, refundedCents: 30 });
    const [balAfterRec] = await sql<{ metadata: string }[]>`
      SELECT metadata FROM organization WHERE id = ${orgAId} LIMIT 1
    `;
    expect(JSON.parse(balAfterRec.metadata)._arcops_billing.creditsBalanceCents).toBe(
      centsBeforeRec + 30,
    );
    const rec2 = await reconcileStaleToolReservations(systemDb, { orgId: orgAId });
    expect(rec2).toEqual({ reconciled: 0, refundedCents: 0 });

    // 5. Queued fix_issue recovery: offline target runtime allows reassignment or cancel
    const rtOfflineUid = `rt_q_off_${marker}`;
    const rtOnlineUid = `rt_q_on_${marker}`;
    const hbOff = await invokeRoute(
      '@/routes/api/agent/runtimes/heartbeat',
      new Request('http://localhost/api/agent/runtimes/heartbeat', {
        method: 'POST',
        headers: { authorization: `Bearer ${orgAAgentKey}`, 'content-type': 'application/json' },
        body: JSON.stringify({
          runtime_uid: rtOfflineUid,
          machine_name: 'q-offline-box',
          capabilities: ['fix_issue'],
          bound_domains: [siteADomain],
          driver: 'claude',
          status: 'online',
        }),
      }),
    );
    const rtOfflineId = ((await hbOff.json()) as { runtime: { id: number } }).runtime.id;
    const hbOn = await invokeRoute(
      '@/routes/api/agent/runtimes/heartbeat',
      new Request('http://localhost/api/agent/runtimes/heartbeat', {
        method: 'POST',
        headers: { authorization: `Bearer ${orgAAgentKey}`, 'content-type': 'application/json' },
        body: JSON.stringify({
          runtime_uid: rtOnlineUid,
          machine_name: 'q-online-box',
          capabilities: ['fix_issue'],
          bound_domains: [siteADomain],
          driver: 'codex',
          status: 'online',
        }),
      }),
    );
    const rtOnlineId = ((await hbOn.json()) as { runtime: { id: number } }).runtime.id;

    const issue3Res = await invokeRoute(
      '@/routes/api/workspace/issues/index',
      new Request('http://localhost/api/workspace/issues', {
        method: 'POST',
        headers: { authorization: `Bearer ${orgAWriteKey}`, 'content-type': 'application/json' },
        body: JSON.stringify({
          site_id: siteAId,
          kind: 'url_probe',
          severity: 'warning',
          fingerprint: `url_probe:reassign-${marker}`,
          title: 'Reassignable queued issue',
          summary: 'Test reassignment after target offline.',
        }),
      }),
    );
    const issue3Id = ((await issue3Res.json()) as { issue: { id: number } }).issue.id;

    const firstDisp = await invokeRoute(
      '@/routes/api/workspace/issues/$issueId/dispatch',
      new Request(`http://localhost/api/workspace/issues/${issue3Id}/dispatch`, {
        method: 'POST',
        headers: { cookie: sessionCookieA, 'content-type': 'application/json' },
        body: JSON.stringify({ runtime_id: rtOfflineId }),
      }),
      { issueId: String(issue3Id) },
    );
    expect(firstDisp.status).toBe(200);

    // Target runtime goes offline before claiming
    await invokeRoute(
      '@/routes/api/agent/runtimes/heartbeat',
      new Request('http://localhost/api/agent/runtimes/heartbeat', {
        method: 'POST',
        headers: { authorization: `Bearer ${orgAAgentKey}`, 'content-type': 'application/json' },
        body: JSON.stringify({
          runtime_uid: rtOfflineUid,
          machine_name: 'q-offline-box',
          capabilities: ['fix_issue'],
          bound_domains: [siteADomain],
          driver: 'claude',
          status: 'offline',
        }),
      }),
    );

    // Re-dispatch reassigns the queued job to the healthy runtime instead of getting stuck 409
    const reassignDisp = await invokeRoute(
      '@/routes/api/workspace/issues/$issueId/dispatch',
      new Request(`http://localhost/api/workspace/issues/${issue3Id}/dispatch`, {
        method: 'POST',
        headers: { cookie: sessionCookieA, 'content-type': 'application/json' },
        body: JSON.stringify({ runtime_id: rtOnlineId }),
      }),
      { issueId: String(issue3Id) },
    );
    expect(reassignDisp.status).toBe(200);
    const reassignBody = (await reassignDisp.json()) as { job: { target_runtime_id: number } };
    expect(reassignBody.job.target_runtime_id).toBe(rtOnlineId);

    // Operator can also cancel a queued job and reopen the issue
    const cancelDisp = await invokeRoute(
      '@/routes/api/workspace/issues/$issueId/dispatch',
      new Request(`http://localhost/api/workspace/issues/${issue3Id}/dispatch`, {
        method: 'POST',
        headers: { cookie: sessionCookieA, 'content-type': 'application/json' },
        body: JSON.stringify({ action: 'cancel' }),
      }),
      { issueId: String(issue3Id) },
    );
    expect(cancelDisp.status).toBe(200);
    const cancelBody = (await cancelDisp.json()) as {
      job: { status: string };
      issue: { status: string };
    };
    expect(cancelBody.job.status).toBe('canceled');
    expect(cancelBody.issue.status).toBe('open');
  });
});
