import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import postgres from 'postgres';
import { assertDisposablePostgresUrl } from '@/tests/disposable-postgres';

const PG_URL = process.env.ARCOPS_TEST_PG_URL ?? process.env.TEST_DATABASE_URL;
if (PG_URL) assertDisposablePostgresUrl(PG_URL, 'ARCOPS_TEST_PG_URL');
const describePg = PG_URL ? describe : describe.skip;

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

describePg('ops_issues & portfolio_overview — real Postgres & route handlers', () => {
  const marker = randomUUID().replaceAll('-', '').slice(0, 12);
  const orgAId = `ops_iss_org_a_${marker}`;
  const orgBId = `ops_iss_org_b_${marker}`;
  const userAId = `ops_iss_ba_a_${marker}`;
  const userBId = `ops_iss_ba_b_${marker}`;

  let sql: ReturnType<typeof postgres>;
  let appClient: ReturnType<typeof postgres> | undefined;
  let siteAId: number;
  let siteADomain: string;
  let siteBId: number;
  let orgAWriteKey: string;
  let orgAReadKey: string;
  let orgAAgentKey: string;
  let orgBWriteKey: string;

  beforeAll(async () => {
    process.env.DATABASE_URL = PG_URL!;
    process.env.BETTER_AUTH_URL ||= 'http://localhost:8080';
    process.env.BETTER_AUTH_SECRET ||= 'x'.repeat(32);
    process.env.ENCRYPTION_KEY ||= 'a'.repeat(64);
    process.env.ORG_API_RATE_LIMIT_PER_MIN = '0';

    sql = postgres(PG_URL!, { max: 2, prepare: false });

    await sql`
      INSERT INTO organization (id, name, slug, created_at)
      VALUES
        (${orgAId}, 'Ops Issues Org A', ${orgAId}, now()),
        (${orgBId}, 'Ops Issues Org B', ${orgBId}, now())
    `;
    await sql`
      INSERT INTO "user" (id, name, email, email_verified, created_at, updated_at)
      VALUES
        (${userAId}, 'Owner A', ${`ownera-${marker}@test.dev`}, true, now(), now()),
        (${userBId}, 'Owner B', ${`ownerb-${marker}@test.dev`}, true, now(), now())
    `;
    await sql`
      INSERT INTO member (id, organization_id, user_id, role, created_at)
      VALUES
        (${`mema_${marker}`}, ${orgAId}, ${userAId}, 'owner', now()),
        (${`memb_${marker}`}, ${orgBId}, ${userBId}, 'owner', now())
    `;
    const [legacyA] = await sql<{ id: number }[]>`
      INSERT INTO users (email, name) VALUES (${`leg-a-${marker}@test.dev`}, 'Legacy A') RETURNING id
    `;
    const [legacyB] = await sql<{ id: number }[]>`
      INSERT INTO users (email, name) VALUES (${`leg-b-${marker}@test.dev`}, 'Legacy B') RETURNING id
    `;

    siteADomain = `ops-a-${marker}.example`;
    const [siteA] = await sql<{ id: number }[]>`
      INSERT INTO sites (org_id, user_id, domain, name)
      VALUES (${orgAId}, ${legacyA.id}, ${siteADomain}, 'Product A')
      RETURNING id
    `;
    const [siteB] = await sql<{ id: number }[]>`
      INSERT INTO sites (org_id, user_id, domain, name)
      VALUES (${orgBId}, ${legacyB.id}, ${`ops-b-${marker}.example`}, 'Product B')
      RETURNING id
    `;
    siteAId = siteA.id;
    siteBId = siteB.id;

    // Seed a pending approval draft for Org A and Org B to verify isolation
    const [threadA] = await sql<{ id: number }[]>`
      INSERT INTO inbox_threads (site_id, subject, status, last_message_at, channel, visibility)
      VALUES (${siteAId}, 'Help A', 'open', now(), 'email', 'private')
      RETURNING id
    `;
    await sql`
      INSERT INTO inbox_drafts (site_id, thread_id, body_text, approval_status, source)
      VALUES (${siteAId}, ${threadA.id}, 'Draft reply A', 'pending_approval', 'agent_daemon')
    `;
    const [threadB] = await sql<{ id: number }[]>`
      INSERT INTO inbox_threads (site_id, subject, status, last_message_at, channel, visibility)
      VALUES (${siteBId}, 'Secret Help B', 'open', now(), 'email', 'private')
      RETURNING id
    `;
    await sql`
      INSERT INTO inbox_drafts (site_id, thread_id, body_text, approval_status, source)
      VALUES (${siteBId}, ${threadB.id}, 'Secret Draft B', 'pending_approval', 'agent_daemon')
    `;

    const { systemDb } = await import('@/lib/db/tenant');
    appClient = (systemDb as any).$client;

    const { auth, API_KEY_SCOPES } = await import('@/lib/auth');
    const [wkA, rkA, akA, wkB] = await Promise.all([
      auth.api.createApiKey({
        body: {
          name: `ops-write-a-${marker}`,
          organizationId: orgAId,
          userId: userAId,
          permissions: { arcops: [...API_KEY_SCOPES.write.arcops] },
          rateLimitEnabled: false,
        },
      }),
      auth.api.createApiKey({
        body: {
          name: `ops-read-a-${marker}`,
          organizationId: orgAId,
          userId: userAId,
          permissions: { arcops: [...API_KEY_SCOPES.read.arcops] },
          rateLimitEnabled: false,
        },
      }),
      auth.api.createApiKey({
        body: {
          name: `ops-agent-a-${marker}`,
          organizationId: orgAId,
          userId: userAId,
          permissions: { arcops: ['agent_runtime'] },
          rateLimitEnabled: false,
        },
      }),
      auth.api.createApiKey({
        body: {
          name: `ops-write-b-${marker}`,
          organizationId: orgBId,
          userId: userBId,
          permissions: { arcops: [...API_KEY_SCOPES.write.arcops] },
          rateLimitEnabled: false,
        },
      }),
    ]);
    orgAWriteKey = wkA.key;
    orgAReadKey = rkA.key;
    orgAAgentKey = akA.key;
    orgBWriteKey = wkB.key;
  }, 60_000);

  afterAll(async () => {
    await appClient?.end({ timeout: 2 }).catch(() => {});
    await sql?.end({ timeout: 2 }).catch(() => {});
  });

  test('migration 0115_ops_issues.sql is idempotent when re-executed', async () => {
    const migrationSql = readFileSync(
      join(process.cwd(), 'src/db/migrations/0115_ops_issues.sql'),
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

  test('full ops issue lifecycle, partial unique index deduplication, and tenant isolation', async () => {
    const authWriteA = {
      authorization: `Bearer ${orgAWriteKey}`,
      'content-type': 'application/json',
    };
    const authReadA = { authorization: `Bearer ${orgAReadKey}` };
    const authAgentA = {
      authorization: `Bearer ${orgAAgentKey}`,
      'content-type': 'application/json',
    };
    const authWriteB = {
      authorization: `Bearer ${orgBWriteKey}`,
      'content-type': 'application/json',
    };

    // 1. agent_runtime key is rejected on workspace issues & portfolio-overview
    const rtList = await invokeRoute(
      '@/routes/api/workspace/issues/index',
      new Request('http://localhost/api/workspace/issues', { method: 'GET', headers: authAgentA }),
    );
    expect(rtList.status).toBe(403);

    const rtOverview = await invokeRoute(
      '@/routes/api/workspace/portfolio-overview',
      new Request('http://localhost/api/workspace/portfolio-overview', {
        method: 'GET',
        headers: authAgentA,
      }),
    );
    expect(rtOverview.status).toBe(403);

    // 2. Create an issue for Org A by domain
    const createRes = await invokeRoute(
      '@/routes/api/workspace/issues/index',
      new Request('http://localhost/api/workspace/issues', {
        method: 'POST',
        headers: authWriteA,
        body: JSON.stringify({
          site: siteADomain,
          kind: 'fact_sheet_stale',
          severity: 'warning',
          fingerprint: 'fact_sheet_stale_pg_test',
          title: 'Pricing policy is stale',
          summary: 'facts/policies/pricing expired',
          verification_mode: 'manual',
        }),
      }),
    );
    expect(createRes.status).toBe(201);
    const createdBody = (await createRes.json()) as { issue: any };
    const issueId = createdBody.issue.id;
    expect(createdBody.issue.status).toBe('open');
    expect(createdBody.issue.handoff_prompt).toContain(`arcops issue show ${issueId}`);

    // 3. Re-upserting same active fingerprint deduplicates (returns 200 and same id)
    const dupRes = await invokeRoute(
      '@/routes/api/workspace/issues/index',
      new Request('http://localhost/api/workspace/issues', {
        method: 'POST',
        headers: authWriteA,
        body: JSON.stringify({
          site_id: siteAId,
          kind: 'fact_sheet_stale',
          severity: 'critical',
          fingerprint: 'fact_sheet_stale_pg_test',
          title: 'Pricing policy still stale',
          summary: 'updated summary',
          verification_mode: 'manual',
        }),
      }),
    );
    expect(dupRes.status).toBe(200);
    const dupBody = (await dupRes.json()) as { issue: any };
    expect(dupBody.issue.id).toBe(issueId);
    expect(dupBody.issue.severity).toBe('critical');

    // 4. Org B cannot read or mutate Org A's issue (404)
    const crossGet = await invokeRoute(
      '@/routes/api/workspace/issues/$issueId/index',
      new Request(`http://localhost/api/workspace/issues/${issueId}`, {
        method: 'GET',
        headers: authWriteB,
      }),
      { issueId: String(issueId) },
    );
    expect(crossGet.status).toBe(404);

    // 5. Claim -> idempotent claim -> submit with invalid PR URL fails -> submit with valid PR + mark_resolved
    const claimRes = await invokeRoute(
      '@/routes/api/workspace/issues/$issueId/claim',
      new Request(`http://localhost/api/workspace/issues/${issueId}/claim`, {
        method: 'POST',
        headers: authWriteA,
        body: JSON.stringify({ claimed_by_label: 'test-cli' }),
      }),
      { issueId: String(issueId) },
    );
    expect(claimRes.status).toBe(200);
    const claimed = (await claimRes.json()) as { issue: any };
    expect(claimed.issue.status).toBe('in_progress');
    expect(claimed.issue.claimed_by_type).toBe('agent_cli');
    expect(claimed.issue.claimed_by_label).toBe('test-cli');

    const badSubmit = await invokeRoute(
      '@/routes/api/workspace/issues/$issueId/submit',
      new Request(`http://localhost/api/workspace/issues/${issueId}/submit`, {
        method: 'POST',
        headers: authWriteA,
        body: JSON.stringify({ pr_url: 'javascript:alert(1)' }),
      }),
      { issueId: String(issueId) },
    );
    expect(badSubmit.status).toBe(400);

    const submitRes = await invokeRoute(
      '@/routes/api/workspace/issues/$issueId/submit',
      new Request(`http://localhost/api/workspace/issues/${issueId}/submit`, {
        method: 'POST',
        headers: authWriteA,
        body: JSON.stringify({
          pr_url: 'https://github.com/arcolabs/arcops/pull/999',
          resolution_note: 'Updated pricing policy',
          mark_resolved: true,
        }),
      }),
      { issueId: String(issueId) },
    );
    expect(submitRes.status).toBe(200);
    const submitted = (await submitRes.json()) as { issue: any };
    expect(submitted.issue.status).toBe('resolved');
    expect(submitted.issue.pr_url).toBe('https://github.com/arcolabs/arcops/pull/999');

    // 6. After resolved, partial unique index allows a new active issue with the same fingerprint
    const recreateRes = await invokeRoute(
      '@/routes/api/workspace/issues/index',
      new Request('http://localhost/api/workspace/issues', {
        method: 'POST',
        headers: authWriteA,
        body: JSON.stringify({
          site_id: siteAId,
          kind: 'manual',
          severity: 'info',
          fingerprint: 'fact_sheet_stale_pg_test',
          title: 'Recreated issue',
          summary: 'New occurrence',
          verification_mode: 'manual',
        }),
      }),
    );
    expect(recreateRes.status).toBe(201);
    const recreated = (await recreateRes.json()) as { issue: any };
    expect(recreated.issue.id).not.toBe(issueId);

    // 7. Portfolio overview is strictly org-scoped (sees Product A + Draft reply A, never Product B or Secret Draft B)
    const ovRes = await invokeRoute(
      '@/routes/api/workspace/portfolio-overview',
      new Request('http://localhost/api/workspace/portfolio-overview', {
        method: 'GET',
        headers: authReadA,
      }),
    );
    expect(ovRes.status).toBe(200);
    const ovBody = (await ovRes.json()) as any;
    expect(ovBody.products.map((p: any) => p.id)).toEqual([siteAId]);
    expect(ovBody.summary.total_products).toBe(1);
    expect(ovBody.summary.pending_approvals_count).toBe(1);
    expect(ovBody.pending_approvals[0].draft_preview).toBe('Draft reply A');
    expect(JSON.stringify(ovBody)).not.toContain('Secret Draft B');
  });

  test('resolveDetectedOpsIssue preserves metric_window_7d verifying rows, and moveSiteToOrg deletes old org issues', async () => {
    const { resolveDetectedOpsIssue } = await import('@/lib/ops-issues');
    const { TenantDB } = await import('@/lib/db/tenant');

    // 1. resolveDetectedOpsIssue must NOT prematurely resolve metric_window_7d rows in 'verifying'
    const authWriteA = {
      authorization: `Bearer ${orgAWriteKey}`,
      'content-type': 'application/json',
    };
    const gscCreate = await invokeRoute(
      '@/routes/api/workspace/issues/index',
      new Request('http://localhost/api/workspace/issues', {
        method: 'POST',
        headers: authWriteA,
        body: JSON.stringify({
          site_id: siteAId,
          kind: 'gsc_drop',
          severity: 'warning',
          fingerprint: 'gsc_clicks_drop_7d_vs_28d',
          title: 'Clicks dropped',
          summary: '7d vs 28d drop',
          verification_mode: 'metric_window_7d',
        }),
      }),
    );
    expect(gscCreate.status).toBe(201);
    const gscIssueId = ((await gscCreate.json()) as { issue: { id: number } }).issue.id;

    const gscSubmit = await invokeRoute(
      '@/routes/api/workspace/issues/$issueId/submit',
      new Request(`http://localhost/api/workspace/issues/${gscIssueId}/submit`, {
        method: 'POST',
        headers: authWriteA,
        body: JSON.stringify({ resolution_note: 'Fixed meta tags' }),
      }),
      { issueId: String(gscIssueId) },
    );
    expect(gscSubmit.status).toBe(200);
    expect(((await gscSubmit.json()) as { issue: { status: string } }).issue.status).toBe(
      'verifying',
    );

    const skipped = await resolveDetectedOpsIssue(orgAId, siteAId, 'gsc_clicks_drop_7d_vs_28d', {
      passed: true,
      checked_at: new Date().toISOString(),
      detail: 'should not resolve metric_window_7d while verifying',
    });
    expect(skipped).toBeNull();

    // 2. moveSiteToOrg deletes Org A ops_issues so Org B gets clean ownership without inheriting state
    const [legacyA] = await sql<{ id: number }[]>`
      SELECT id FROM users WHERE email = ${`leg-a-${marker}@test.dev`} LIMIT 1
    `;
    const [siteC] = await sql<{ id: number }[]>`
      INSERT INTO sites (org_id, user_id, domain, name)
      VALUES (${orgAId}, ${legacyA.id}, ${`ops-move-${marker}.example`}, 'Move Product')
      RETURNING id
    `;
    const moveCreate = await invokeRoute(
      '@/routes/api/workspace/issues/index',
      new Request('http://localhost/api/workspace/issues', {
        method: 'POST',
        headers: authWriteA,
        body: JSON.stringify({
          site_id: siteC.id,
          kind: 'fact_sheet_stale',
          severity: 'warning',
          fingerprint: 'fact_sheet_stale',
          title: 'Org A stale fact',
          summary: 'Secret Org A detail',
          verification_mode: 'instant_probe',
        }),
      }),
    );
    expect(moveCreate.status).toBe(201);
    const oldIssueId = ((await moveCreate.json()) as { issue: { id: number } }).issue.id;
    await invokeRoute(
      '@/routes/api/workspace/issues/$issueId/claim',
      new Request(`http://localhost/api/workspace/issues/${oldIssueId}/claim`, {
        method: 'POST',
        headers: authWriteA,
        body: JSON.stringify({ claimed_by_label: 'org-a-worker' }),
      }),
      { issueId: String(oldIssueId) },
    );

    await TenantDB.forOrg(orgAId).moveSiteToOrg(siteC.id, orgBId);

    const remainingOld = await sql<{ id: number }[]>`
      SELECT id FROM ops_issues WHERE site_id = ${siteC.id}
    `;
    expect(remainingOld.length).toBe(0);

    const authWriteB = {
      authorization: `Bearer ${orgBWriteKey}`,
      'content-type': 'application/json',
    };
    const orgBCreate = await invokeRoute(
      '@/routes/api/workspace/issues/index',
      new Request('http://localhost/api/workspace/issues', {
        method: 'POST',
        headers: authWriteB,
        body: JSON.stringify({
          site_id: siteC.id,
          kind: 'fact_sheet_stale',
          severity: 'warning',
          fingerprint: 'fact_sheet_stale',
          title: 'Org B stale fact',
          summary: 'Fresh Org B issue',
          verification_mode: 'instant_probe',
        }),
      }),
    );
    expect(orgBCreate.status).toBe(201);
    const orgBIssue = ((await orgBCreate.json()) as { issue: any }).issue;
    expect(orgBIssue.id).not.toBe(oldIssueId);
    expect(orgBIssue.claimed_by_label).toBeNull();
    expect(orgBIssue.status).toBe('open');

    const crossOrgResolve = await resolveDetectedOpsIssue(orgAId, siteC.id, 'fact_sheet_stale', {
      passed: true,
      checked_at: new Date().toISOString(),
      detail: 'stale org A refresh must not resolve org B issue after transfer',
    });
    expect(crossOrgResolve).toBeNull();
    const [orgBIssueAfter] = await sql<{ status: string }[]>`
      SELECT status FROM ops_issues WHERE id = ${orgBIssue.id} LIMIT 1
    `;
    expect(orgBIssueAfter?.status).toBe('open');
  });
});
