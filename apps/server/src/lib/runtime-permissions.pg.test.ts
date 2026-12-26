import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import postgres from 'postgres';
import { signSessionCookie } from '@/tests/ba-session-cookie';
import { assertDisposablePostgresUrl } from '@/tests/disposable-postgres';

const PG_URL = process.env.ARCOPS_TEST_PG_URL ?? process.env.TEST_DATABASE_URL;
if (PG_URL) assertDisposablePostgresUrl(PG_URL, 'ARCOPS_TEST_PG_URL');
const describePg = PG_URL ? describe : describe.skip;

const TEST_SECRET = 'r'.repeat(32);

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

describePg(
  'Phase B: Runtime ownership, default-private dispatch lock, multi-site keys & policy revocation',
  () => {
    const marker = randomUUID().replaceAll('-', '').slice(0, 12);
    const orgAId = `rp_org_a_${marker}`;
    const orgBId = `rp_org_b_${marker}`;
    const ownerAId = `rp_owner_a_${marker}`;
    const memberAId = `rp_mem_a_${marker}`;
    const memberBId = `rp_mem_b_${marker}`;
    const foreignUserId = `rp_foreign_${marker}`;

    const siteA1Domain = `rp-a1-${marker}.example.com`;
    const siteA2Domain = `rp-a2-${marker}.example.com`;
    const siteA3Domain = `rp-a3-${marker}.example.com`;
    const siteBDomain = `rp-b-${marker}.example.com`;

    let sql: ReturnType<typeof postgres>;
    let appClient: ReturnType<typeof postgres> | undefined;
    let siteA1Id: number;
    let siteA2Id: number;
    let siteA3Id: number;
    let siteBId: number;

    let cookieOwnerA: string;
    let cookieMemberA: string;
    let cookieMemberB: string;
    let orgAWriteKey: string;

    beforeAll(async () => {
      process.env.DATABASE_URL = PG_URL!;
      process.env.BETTER_AUTH_URL ||= 'http://localhost:8080';
      process.env.BETTER_AUTH_SECRET = TEST_SECRET;
      process.env.ENCRYPTION_KEY ||= 'c'.repeat(64);
      process.env.ORG_API_RATE_LIMIT_PER_MIN = '0';

      sql = postgres(PG_URL!, { max: 2, prepare: false });

      await sql`
      INSERT INTO organization (id, name, slug, created_at)
      VALUES
        (${orgAId}, 'RuntimePerm Org A', ${orgAId}, now()),
        (${orgBId}, 'RuntimePerm Org B', ${orgBId}, now())
    `;

      await sql`
      INSERT INTO "user" (id, name, email, email_verified, created_at, updated_at)
      VALUES
        (${ownerAId}, 'Owner Alice', ${`owner-a-${marker}@test.dev`}, true, now(), now()),
        (${memberAId}, 'Member Bob', ${`member-a-${marker}@test.dev`}, true, now(), now()),
        (${memberBId}, 'Member Carol', ${`member-b-${marker}@test.dev`}, true, now(), now()),
        (${foreignUserId}, 'Foreign Dan', ${`foreign-${marker}@test.dev`}, true, now(), now())
    `;

      await sql`
      INSERT INTO member (id, organization_id, user_id, role, created_at)
      VALUES
        (${`m_own_a_${marker}`}, ${orgAId}, ${ownerAId}, 'owner', now()),
        (${`m_mem_a_${marker}`}, ${orgAId}, ${memberAId}, 'member', now()),
        (${`m_mem_b_${marker}`}, ${orgAId}, ${memberBId}, 'member', now()),
        (${`m_own_b_${marker}`}, ${orgBId}, ${foreignUserId}, 'owner', now())
    `;

      const tokOwnerA = `rp_sess_own_a_${marker}`;
      const tokMemA = `rp_sess_mem_a_${marker}`;
      const tokMemB = `rp_sess_mem_b_${marker}`;
      await sql`
      INSERT INTO session (id, expires_at, token, created_at, updated_at, user_id, active_organization_id)
      VALUES
        (${`s_oa_${marker}`}, now() + interval '7 days', ${tokOwnerA}, now(), now(), ${ownerAId}, ${orgAId}),
        (${`s_ma_${marker}`}, now() + interval '7 days', ${tokMemA}, now(), now(), ${memberAId}, ${orgAId}),
        (${`s_mb_${marker}`}, now() + interval '7 days', ${tokMemB}, now(), now(), ${memberBId}, ${orgAId})
    `;
      cookieOwnerA = `arcops.session_token=${await signSessionCookie(tokOwnerA, TEST_SECRET)}`;
      cookieMemberA = `arcops.session_token=${await signSessionCookie(tokMemA, TEST_SECRET)}`;
      cookieMemberB = `arcops.session_token=${await signSessionCookie(tokMemB, TEST_SECRET)}`;

      const [legacyA] = await sql<{ id: number }[]>`
      INSERT INTO users (email, name) VALUES (${`leg-rp-a-${marker}@test.dev`}, 'Legacy RP A') RETURNING id
    `;
      const [legacyB] = await sql<{ id: number }[]>`
      INSERT INTO users (email, name) VALUES (${`leg-rp-b-${marker}@test.dev`}, 'Legacy RP B') RETURNING id
    `;

      const [sA1] = await sql<{ id: number }[]>`
      INSERT INTO sites (org_id, user_id, domain, name)
      VALUES (${orgAId}, ${legacyA.id}, ${siteA1Domain}, 'RP Product A1')
      RETURNING id
    `;
      const [sA2] = await sql<{ id: number }[]>`
      INSERT INTO sites (org_id, user_id, domain, name)
      VALUES (${orgAId}, ${legacyA.id}, ${siteA2Domain}, 'RP Product A2')
      RETURNING id
    `;
      const [sA3] = await sql<{ id: number }[]>`
      INSERT INTO sites (org_id, user_id, domain, name)
      VALUES (${orgAId}, ${legacyA.id}, ${siteA3Domain}, 'RP Product A3')
      RETURNING id
    `;
      const [sB] = await sql<{ id: number }[]>`
      INSERT INTO sites (org_id, user_id, domain, name)
      VALUES (${orgBId}, ${legacyB.id}, ${siteBDomain}, 'RP Product B')
      RETURNING id
    `;
      siteA1Id = sA1.id;
      siteA2Id = sA2.id;
      siteA3Id = sA3.id;
      siteBId = sB.id;

      const { systemDb } = await import('@/lib/db/tenant');
      appClient = (systemDb as any).$client;

      const { auth, API_KEY_SCOPES } = await import('@/lib/auth');
      const wkA = await auth.api.createApiKey({
        body: {
          name: `rp-write-a-${marker}`,
          organizationId: orgAId,
          userId: ownerAId,
          permissions: { arcops: [...API_KEY_SCOPES.write.arcops] },
          metadata: { createdByUserId: ownerAId },
          rateLimitEnabled: false,
        },
      });
      orgAWriteKey = wkA.key;
    }, 60_000);

    afterAll(async () => {
      await appClient?.end({ timeout: 2 }).catch(() => {});
      await sql?.end({ timeout: 2 }).catch(() => {});
    });

    test('migration 0119_runtime_ownership_and_permissions.sql is idempotent when re-executed', async () => {
      const migrationSql = readFileSync(
        join(process.cwd(), 'src/db/migrations/0119_runtime_ownership_and_permissions.sql'),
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

    test('member self-mints multi-site agent_runtime key, creator attribution is enforced, and creator/admin revoke rules work', async () => {
      // 1. Member cannot mint write or send keys (403)
      const writeRes = await invokeRoute(
        '@/routes/api/auth/api-keys/index',
        new Request('http://localhost/api/auth/api-keys', {
          method: 'POST',
          headers: { cookie: cookieMemberA, 'content-type': 'application/json' },
          body: JSON.stringify({
            name: `member-write-${marker}`,
            scope: 'write',
            organizationId: orgAId,
          }),
        }),
      );
      expect(writeRes.status).toBe(403);

      // 2. Member cannot mint key scoped to foreign org site (422)
      const foreignSiteRes = await invokeRoute(
        '@/routes/api/auth/api-keys/index',
        new Request('http://localhost/api/auth/api-keys', {
          method: 'POST',
          headers: { cookie: cookieMemberA, 'content-type': 'application/json' },
          body: JSON.stringify({
            name: `member-foreign-site-${marker}`,
            scope: 'agent_runtime',
            siteIds: [siteA1Id, siteBId],
            organizationId: orgAId,
          }),
        }),
      );
      expect(foreignSiteRes.status).toBe(422);

      // 3. Member self-mints multi-site agent_runtime key; client cannot spoof createdByUserId
      const mintA = await invokeRoute(
        '@/routes/api/auth/api-keys/index',
        new Request('http://localhost/api/auth/api-keys', {
          method: 'POST',
          headers: { cookie: cookieMemberA, 'content-type': 'application/json' },
          body: JSON.stringify({
            name: `member-a-multi-${marker}`,
            scope: 'agent_runtime',
            siteIds: [siteA2Id, siteA1Id, siteA1Id],
            createdByUserId: ownerAId,
            organizationId: orgAId,
          }),
        }),
      );
      expect(mintA.status).toBe(201);
      const mintABody = (await mintA.json()) as { apiKey: any };
      expect(mintABody.apiKey.siteIds).toEqual([siteA1Id, siteA2Id]);
      expect(mintABody.apiKey.siteId).toBeNull();
      expect(mintABody.apiKey.createdByUserId).toBe(memberAId);

      // 4. Member B mints own key; Member A CANNOT revoke Member B's key (403), Member B CAN revoke own key (204)
      const mintB = await invokeRoute(
        '@/routes/api/auth/api-keys/index',
        new Request('http://localhost/api/auth/api-keys', {
          method: 'POST',
          headers: { cookie: cookieMemberB, 'content-type': 'application/json' },
          body: JSON.stringify({
            name: `member-b-temp-${marker}`,
            scope: 'agent_runtime',
            siteIds: [siteA1Id],
            organizationId: orgAId,
          }),
        }),
      );
      expect(mintB.status).toBe(201);
      const keyBId = ((await mintB.json()) as { apiKey: { id: string } }).apiKey.id;

      const listRes = await invokeRoute(
        '@/routes/api/auth/api-keys/index',
        new Request(`http://localhost/api/auth/api-keys?organizationId=${orgAId}`, {
          method: 'GET',
          headers: { cookie: cookieMemberA },
        }),
      );
      expect(listRes.status).toBe(200);
      const listBody = (await listRes.json()) as { apiKeys: any[] };
      const foundA = listBody.apiKeys.find((k) => k.id === mintABody.apiKey.id);
      expect(foundA?.siteIds).toEqual([siteA1Id, siteA2Id]);
      expect(foundA?.createdByUserId).toBe(memberAId);

      const revokeBByA = await invokeRoute(
        '@/routes/api/auth/api-keys/$id',
        new Request(`http://localhost/api/auth/api-keys/${keyBId}?organizationId=${orgAId}`, {
          method: 'DELETE',
          headers: { cookie: cookieMemberA },
        }),
        { id: keyBId },
      );
      expect(revokeBByA.status).toBe(403);

      const revokeBByB = await invokeRoute(
        '@/routes/api/auth/api-keys/$id',
        new Request(`http://localhost/api/auth/api-keys/${keyBId}?organizationId=${orgAId}`, {
          method: 'DELETE',
          headers: { cookie: cookieMemberB },
        }),
        { id: keyBId },
      );
      expect(revokeBByB.status).toBe(204);

      // Owner A can still revoke Member A's key if needed (mint a throwaway key for Member A to verify)
      const mintA2 = await invokeRoute(
        '@/routes/api/auth/api-keys/index',
        new Request('http://localhost/api/auth/api-keys', {
          method: 'POST',
          headers: { cookie: cookieMemberA, 'content-type': 'application/json' },
          body: JSON.stringify({
            name: `member-a-temp-${marker}`,
            scope: 'agent_runtime',
            organizationId: orgAId,
          }),
        }),
      );
      expect(mintA2.status).toBe(201);
      const keyA2Id = ((await mintA2.json()) as { apiKey: { id: string } }).apiKey.id;
      const revokeA2ByOwner = await invokeRoute(
        '@/routes/api/auth/api-keys/$id',
        new Request(`http://localhost/api/auth/api-keys/${keyA2Id}?organizationId=${orgAId}`, {
          method: 'DELETE',
          headers: { cookie: cookieOwnerA },
        }),
        { id: keyA2Id },
      );
      expect(revokeA2ByOwner.status).toBe(204);
    });

    test('multi-site heartbeat/claim isolation, default-private no-admin-bypass, policy edit & atomic revocation', async () => {
      // 1. Mint Member A's multi-site key ([siteA1Id, siteA2Id]) and Member B's org-wide key
      const mintMemA = await invokeRoute(
        '@/routes/api/auth/api-keys/index',
        new Request('http://localhost/api/auth/api-keys', {
          method: 'POST',
          headers: { cookie: cookieMemberA, 'content-type': 'application/json' },
          body: JSON.stringify({
            name: `rt-key-a-${marker}`,
            scope: 'agent_runtime',
            siteIds: [siteA1Id, siteA2Id],
            organizationId: orgAId,
          }),
        }),
      );
      expect(mintMemA.status).toBe(201);
      const keyMemA = ((await mintMemA.json()) as { apiKey: { key: string } }).apiKey.key;

      const mintMemB = await invokeRoute(
        '@/routes/api/auth/api-keys/index',
        new Request('http://localhost/api/auth/api-keys', {
          method: 'POST',
          headers: { cookie: cookieMemberB, 'content-type': 'application/json' },
          body: JSON.stringify({
            name: `rt-key-b-${marker}`,
            scope: 'agent_runtime',
            organizationId: orgAId,
          }),
        }),
      );
      expect(mintMemB.status).toBe(201);
      const keyMemB = ((await mintMemB.json()) as { apiKey: { key: string } }).apiKey.key;

      const rtUidA = `rt_perm_a_${marker}`;
      // Multi-site key rejects binding siteA3Domain (outside [siteA1Id, siteA2Id])
      const badDomainHb = await invokeRoute(
        '@/routes/api/agent/runtimes/heartbeat',
        new Request('http://localhost/api/agent/runtimes/heartbeat', {
          method: 'POST',
          headers: { authorization: `Bearer ${keyMemA}`, 'content-type': 'application/json' },
          body: JSON.stringify({
            runtime_uid: rtUidA,
            machine_name: 'bob-laptop',
            capabilities: ['draft_reply', 'fix_issue'],
            bound_domains: [siteA1Domain, siteA3Domain],
            driver: 'claude',
            status: 'online',
          }),
        }),
      );
      expect(badDomainHb.status).toBe(403);

      // Valid multi-site heartbeat succeeds and binds owner + default-private policy
      const goodHb = await invokeRoute(
        '@/routes/api/agent/runtimes/heartbeat',
        new Request('http://localhost/api/agent/runtimes/heartbeat', {
          method: 'POST',
          headers: { authorization: `Bearer ${keyMemA}`, 'content-type': 'application/json' },
          body: JSON.stringify({
            runtime_uid: rtUidA,
            machine_name: 'bob-laptop',
            capabilities: ['draft_reply', 'fix_issue'],
            bound_domains: [siteA1Domain, siteA2Domain],
            driver: 'claude',
            status: 'online',
          }),
        }),
      );
      expect(goodHb.status).toBe(200);
      const hbBody = (await goodHb.json()) as { runtime: any };
      const rtAId = hbBody.runtime.id as number;
      expect(hbBody.runtime.owner_user_id).toBe(memberAId);
      expect(hbBody.runtime.dispatch_policy).toBe('private');
      expect(hbBody.runtime.site_ids).toEqual([siteA1Id, siteA2Id]);

      // Member B cannot hijack Member A's runtime_uid (403 runtime_owner_mismatch)
      const hijackHb = await invokeRoute(
        '@/routes/api/agent/runtimes/heartbeat',
        new Request('http://localhost/api/agent/runtimes/heartbeat', {
          method: 'POST',
          headers: { authorization: `Bearer ${keyMemB}`, 'content-type': 'application/json' },
          body: JSON.stringify({
            runtime_uid: rtUidA,
            machine_name: 'hijacked',
            capabilities: ['fix_issue'],
            bound_domains: [siteA1Domain],
            driver: 'claude',
            status: 'online',
          }),
        }),
      );
      expect(hijackHb.status).toBe(403);
      expect(((await hijackHb.json()) as { error: { code: string } }).error.code).toBe(
        'runtime_owner_mismatch',
      );

      // Site-level runtimes list shows multi-site runtime on siteA1 & siteA2, NOT siteA3
      for (const [sid, expectedCount] of [
        [siteA1Id, 1],
        [siteA2Id, 1],
        [siteA3Id, 0],
      ] as const) {
        const siteRtRes = await invokeRoute(
          '@/routes/api/sites/$id/agent/runtimes',
          new Request(`http://localhost/api/sites/${sid}/agent/runtimes`, {
            method: 'GET',
            headers: { cookie: cookieOwnerA },
          }),
          { id: String(sid) },
        );
        expect(siteRtRes.status).toBe(200);
        const body = (await siteRtRes.json()) as { runtimes: Array<{ runtime_uid: string }> };
        expect(body.runtimes.filter((r) => r.runtime_uid === rtUidA)).toHaveLength(expectedCount);
      }

      // 2. Create an open issue on Site A1 and a legacy unowned runtime on Site A1
      const legacyRtUid = `rt_unowned_${marker}`;
      await sql`
      INSERT INTO agent_runtimes (org_id, site_id, site_ids_json, ownership_scope, owner_user_id, dispatch_policy, runtime_uid, machine_name, capabilities_json, bound_domains_json, status)
      VALUES (${orgAId}, ${siteA1Id}, ${JSON.stringify([siteA1Id])}::jsonb, 'site', NULL, 'workspace', ${legacyRtUid}, 'unowned-box', '["fix_issue"]'::jsonb, ${JSON.stringify([siteA1Domain])}::jsonb, 'online')
    `;
      const [legacyRtRow] = await sql<{ id: number }[]>`
      SELECT id FROM agent_runtimes WHERE runtime_uid = ${legacyRtUid}
    `;

      const issueRes = await invokeRoute(
        '@/routes/api/workspace/issues/index',
        new Request('http://localhost/api/workspace/issues', {
          method: 'POST',
          headers: { authorization: `Bearer ${orgAWriteKey}`, 'content-type': 'application/json' },
          body: JSON.stringify({
            site_id: siteA1Id,
            kind: 'manual',
            severity: 'warning',
            fingerprint: `manual:rp-${marker}`,
            title: 'Fix canonical link',
            summary: 'Update canonical link tag.',
            verification_mode: 'manual',
          }),
        }),
      );
      expect(issueRes.status).toBe(201);
      const issueId = ((await issueRes.json()) as { issue: { id: number } }).issue.id;

      // 3. NO ADMIN BYPASS: Workspace owner sees BOTH rtA (runtime_private) and unowned (runtime_owner_required) in blocked_runtimes
      const ownerIssueRes = await invokeRoute(
        '@/routes/api/workspace/issues/$issueId/index',
        new Request(`http://localhost/api/workspace/issues/${issueId}`, {
          method: 'GET',
          headers: { cookie: cookieOwnerA },
        }),
        { issueId: String(issueId) },
      );
      expect(ownerIssueRes.status).toBe(200);
      const ownerIssueBody = (await ownerIssueRes.json()) as {
        eligible_runtimes: any[];
        blocked_runtimes: any[];
      };
      expect(ownerIssueBody.eligible_runtimes).toHaveLength(0);
      expect(ownerIssueBody.blocked_runtimes.find((r) => r.id === rtAId)?.denied_code).toBe(
        'runtime_private',
      );
      expect(
        ownerIssueBody.blocked_runtimes.find((r) => r.id === legacyRtRow.id)?.denied_code,
      ).toBe('runtime_owner_required');

      // Owner dispatch to Member A's private runtime -> 403 runtime_private
      const ownerDispatchPrivate = await invokeRoute(
        '@/routes/api/workspace/issues/$issueId/dispatch',
        new Request(`http://localhost/api/workspace/issues/${issueId}/dispatch`, {
          method: 'POST',
          headers: { cookie: cookieOwnerA, 'content-type': 'application/json' },
          body: JSON.stringify({ runtime_id: rtAId }),
        }),
        { issueId: String(issueId) },
      );
      expect(ownerDispatchPrivate.status).toBe(403);
      expect(((await ownerDispatchPrivate.json()) as { error: { code: string } }).error.code).toBe(
        'runtime_private',
      );

      // Owner dispatch to unowned runtime -> 403 runtime_owner_required
      const ownerDispatchUnowned = await invokeRoute(
        '@/routes/api/workspace/issues/$issueId/dispatch',
        new Request(`http://localhost/api/workspace/issues/${issueId}/dispatch`, {
          method: 'POST',
          headers: { cookie: cookieOwnerA, 'content-type': 'application/json' },
          body: JSON.stringify({ runtime_id: legacyRtRow.id }),
        }),
        { issueId: String(issueId) },
      );
      expect(ownerDispatchUnowned.status).toBe(403);
      expect(((await ownerDispatchUnowned.json()) as { error: { code: string } }).error.code).toBe(
        'runtime_owner_required',
      );

      // 4. Policy permissions: ownerA cannot widen Member A's runtime; Member B cannot edit; Member A grants Member B
      const widenByOwner = await invokeRoute(
        '@/routes/api/workspace/agent-runtimes/$runtimeId/policy',
        new Request(`http://localhost/api/workspace/agent-runtimes/${rtAId}/policy`, {
          method: 'PATCH',
          headers: { cookie: cookieOwnerA, 'content-type': 'application/json' },
          body: JSON.stringify({ dispatch_policy: 'workspace' }),
        }),
        { runtimeId: String(rtAId) },
      );
      expect(widenByOwner.status).toBe(403);

      const editByMemberB = await invokeRoute(
        '@/routes/api/workspace/agent-runtimes/$runtimeId/policy',
        new Request(`http://localhost/api/workspace/agent-runtimes/${rtAId}/policy`, {
          method: 'PATCH',
          headers: { cookie: cookieMemberB, 'content-type': 'application/json' },
          body: JSON.stringify({ dispatch_policy: 'private' }),
        }),
        { runtimeId: String(rtAId) },
      );
      expect(editByMemberB.status).toBe(403);

      const allowMemberB = await invokeRoute(
        '@/routes/api/workspace/agent-runtimes/$runtimeId/policy',
        new Request(`http://localhost/api/workspace/agent-runtimes/${rtAId}/policy`, {
          method: 'PATCH',
          headers: { cookie: cookieMemberA, 'content-type': 'application/json' },
          body: JSON.stringify({
            dispatch_policy: 'specific_members',
            allowed_dispatcher_user_ids: [memberBId],
          }),
        }),
        { runtimeId: String(rtAId) },
      );
      expect(allowMemberB.status).toBe(200);

      // Member B now sees rtA in eligible_runtimes and dispatches; Owner A is still blocked
      const memberBIssueRes = await invokeRoute(
        '@/routes/api/workspace/issues/$issueId/index',
        new Request(`http://localhost/api/workspace/issues/${issueId}`, {
          method: 'GET',
          headers: { cookie: cookieMemberB },
        }),
        { issueId: String(issueId) },
      );
      expect(memberBIssueRes.status).toBe(200);
      const memberBIssueBody = (await memberBIssueRes.json()) as { eligible_runtimes: any[] };
      expect(memberBIssueBody.eligible_runtimes.map((r) => r.id)).toContain(rtAId);

      const memberBDispatch = await invokeRoute(
        '@/routes/api/workspace/issues/$issueId/dispatch',
        new Request(`http://localhost/api/workspace/issues/${issueId}/dispatch`, {
          method: 'POST',
          headers: { cookie: cookieMemberB, 'content-type': 'application/json' },
          body: JSON.stringify({ runtime_id: rtAId }),
        }),
        { issueId: String(issueId) },
      );
      expect(memberBDispatch.status).toBe(200);

      const unattributedRtRes = await (
        await import('@/lib/auth')
      ).auth.api.createApiKey({
        body: {
          name: `legacy-unattributed-${marker}`,
          organizationId: orgAId,
          userId: ownerAId,
          permissions: {
            arcops: ['agent_runtime'],
          },
          metadata: {},
          rateLimitEnabled: false,
        },
      });
      const legacyUnattributedKey = unattributedRtRes.key;

      // Member B and unattributed legacy key CANNOT claim jobs using Member A's runtime_uid (403 runtime_owner_mismatch)
      for (const unauthorizedKey of [keyMemB, legacyUnattributedKey]) {
        const stolenClaim = await invokeRoute(
          '@/routes/api/agent/jobs/claim',
          new Request('http://localhost/api/agent/jobs/claim', {
            method: 'POST',
            headers: {
              authorization: `Bearer ${unauthorizedKey}`,
              'content-type': 'application/json',
            },
            body: JSON.stringify({ runtime_uid: rtUidA, kinds: ['fix_issue'] }),
          }),
        );
        expect(stolenClaim.status).toBe(403);
        expect(((await stolenClaim.json()) as { error: { code: string } }).error.code).toBe(
          'runtime_owner_mismatch',
        );
      }

      // Unattributed legacy key CANNOT heartbeat an already-owned runtime (403 runtime_owner_mismatch)
      const unattributedOwnedHb = await invokeRoute(
        '@/routes/api/agent/runtimes/heartbeat',
        new Request('http://localhost/api/agent/runtimes/heartbeat', {
          method: 'POST',
          headers: {
            authorization: `Bearer ${legacyUnattributedKey}`,
            'content-type': 'application/json',
          },
          body: JSON.stringify({
            runtime_uid: rtUidA,
            machine_name: 'legacy-spoof',
            capabilities: ['draft_reply'],
            bound_domains: [siteA1Domain],
            status: 'online',
          }),
        }),
      );
      expect(unattributedOwnedHb.status).toBe(403);
      expect(((await unattributedOwnedHb.json()) as { error: { code: string } }).error.code).toBe(
        'runtime_owner_mismatch',
      );

      // Claimed payload includes runtime_owner_user_id and dispatched_by_* attribution
      const claimRes = await invokeRoute(
        '@/routes/api/agent/jobs/claim',
        new Request('http://localhost/api/agent/jobs/claim', {
          method: 'POST',
          headers: { authorization: `Bearer ${keyMemA}`, 'content-type': 'application/json' },
          body: JSON.stringify({ runtime_uid: rtUidA, kinds: ['fix_issue'] }),
        }),
      );
      expect(claimRes.status).toBe(200);
      const claimBody = (await claimRes.json()) as { claimed: any };
      expect(claimBody.claimed).toBeTruthy();
      expect(claimBody.claimed.runtime_owner_user_id).toBe(memberAId);
      expect(claimBody.claimed.dispatched_by_user_id).toBe(memberBId);
      expect(claimBody.claimed.dispatched_by_email).toBe(`member-b-${marker}@test.dev`);
      expect(claimBody.claimed.dispatched_by_name).toBe('Member Carol');
      const claimedJobUid = claimBody.claimed.job.job_uid as string;
      const claimedLeaseToken = claimBody.claimed.lease_token as string;

      // Member B holding valid lease_token + Member A's runtime_uid CANNOT post logs or complete the job (403 runtime_owner_mismatch)
      const stolenLogRes = await invokeRoute(
        '@/routes/api/agent/jobs/$jobUid/logs',
        new Request(`http://localhost/api/agent/jobs/${claimedJobUid}/logs`, {
          method: 'POST',
          headers: { authorization: `Bearer ${keyMemB}`, 'content-type': 'application/json' },
          body: JSON.stringify({
            runtime_uid: rtUidA,
            lease_token: claimedLeaseToken,
            log_tail: 'spoofed log',
          }),
        }),
        { jobUid: claimedJobUid },
      );
      expect(stolenLogRes.status).toBe(403);
      expect(((await stolenLogRes.json()) as { error: { code: string } }).error.code).toBe(
        'runtime_owner_mismatch',
      );

      const stolenCompleteRes = await invokeRoute(
        '@/routes/api/agent/jobs/$jobUid/complete',
        new Request(`http://localhost/api/agent/jobs/${claimedJobUid}/complete`, {
          method: 'POST',
          headers: { authorization: `Bearer ${keyMemB}`, 'content-type': 'application/json' },
          body: JSON.stringify({
            runtime_uid: rtUidA,
            lease_token: claimedLeaseToken,
            status: 'failed',
            error_message: 'hijack',
          }),
        }),
        { jobUid: claimedJobUid },
      );
      expect(stolenCompleteRes.status).toBe(403);
      expect(((await stolenCompleteRes.json()) as { error: { code: string } }).error.code).toBe(
        'runtime_owner_mismatch',
      );

      // Member B heartbeating an existing unowned legacy runtime MUST NOT silently claim owner_user_id or lock out legacy daemon
      const memBOnLegacyHb = await invokeRoute(
        '@/routes/api/agent/runtimes/heartbeat',
        new Request('http://localhost/api/agent/runtimes/heartbeat', {
          method: 'POST',
          headers: {
            authorization: `Bearer ${keyMemB}`,
            'content-type': 'application/json',
          },
          body: JSON.stringify({
            runtime_uid: legacyRtUid,
            machine_name: 'unowned-box',
            capabilities: ['draft_reply', 'fix_issue'],
            bound_domains: [siteA1Domain],
            status: 'online',
          }),
        }),
      );
      expect(memBOnLegacyHb.status).toBe(200);
      expect(((await memBOnLegacyHb.json()) as { runtime: any }).runtime.owner_user_id).toBeNull();
      const [legacyOwnerRow] = await sql<{ owner_user_id: string | null }[]>`
        SELECT owner_user_id FROM agent_runtimes WHERE runtime_uid = ${legacyRtUid}
      `;
      expect(legacyOwnerRow.owner_user_id).toBeNull();

      // Unattributed legacy key CAN still heartbeat & poll draft_reply on an unowned legacy runtime
      const unownedHb = await invokeRoute(
        '@/routes/api/agent/runtimes/heartbeat',
        new Request('http://localhost/api/agent/runtimes/heartbeat', {
          method: 'POST',
          headers: {
            authorization: `Bearer ${legacyUnattributedKey}`,
            'content-type': 'application/json',
          },
          body: JSON.stringify({
            runtime_uid: legacyRtUid,
            machine_name: 'unowned-box',
            capabilities: ['draft_reply'],
            bound_domains: [siteA1Domain],
            status: 'online',
          }),
        }),
      );
      expect(unownedHb.status).toBe(200);
      const unownedDraftClaim = await invokeRoute(
        '@/routes/api/agent/jobs/claim',
        new Request('http://localhost/api/agent/jobs/claim', {
          method: 'POST',
          headers: {
            authorization: `Bearer ${legacyUnattributedKey}`,
            'content-type': 'application/json',
          },
          body: JSON.stringify({ runtime_uid: legacyRtUid, kinds: ['draft_reply'] }),
        }),
      );
      expect(unownedDraftClaim.status).toBe(200);

      // 5. Preview ?preview=1 reports affected job & issue WITHOUT mutating state
      const previewRes = await invokeRoute(
        '@/routes/api/workspace/agent-runtimes/$runtimeId/policy',
        new Request(`http://localhost/api/workspace/agent-runtimes/${rtAId}/policy?preview=1`, {
          method: 'PATCH',
          headers: { cookie: cookieOwnerA, 'content-type': 'application/json' },
          body: JSON.stringify({ dispatch_policy: 'private' }),
        }),
        { runtimeId: String(rtAId) },
      );
      expect(previewRes.status).toBe(200);
      const previewBody = (await previewRes.json()) as {
        preview: boolean;
        affected_jobs_count: number;
        affected_issue_ids: number[];
      };
      expect(previewBody.preview).toBe(true);
      expect(previewBody.affected_jobs_count).toBe(1);
      expect(previewBody.affected_issue_ids).toEqual([issueId]);

      // 6. Owner A incident-downgrades to 'private' -> atomically cancels job with runtime_access_revoked & reopens issue
      const downgradeRes = await invokeRoute(
        '@/routes/api/workspace/agent-runtimes/$runtimeId/policy',
        new Request(`http://localhost/api/workspace/agent-runtimes/${rtAId}/policy`, {
          method: 'PATCH',
          headers: { cookie: cookieOwnerA, 'content-type': 'application/json' },
          body: JSON.stringify({ dispatch_policy: 'private' }),
        }),
        { runtimeId: String(rtAId) },
      );
      expect(downgradeRes.status).toBe(200);
      const downgradeBody = (await downgradeRes.json()) as {
        preview: boolean;
        affected_jobs_count: number;
        affected_issue_ids: number[];
        runtime: any;
      };
      expect(downgradeBody.preview).toBe(false);
      expect(downgradeBody.affected_jobs_count).toBe(1);
      expect(downgradeBody.affected_issue_ids).toEqual([issueId]);
      expect(downgradeBody.runtime.dispatchPolicy).toBe('private');

      const [jobRow] = await sql<
        { status: string; error_message: string | null; lease_token: string | null }[]
      >`
      SELECT status, error_message, lease_token FROM agent_jobs WHERE job_uid = ${claimedJobUid}
    `;
      expect(jobRow.status).toBe('canceled');
      expect(jobRow.error_message).toBe('runtime_access_revoked');
      expect(jobRow.lease_token).toBeNull();

      const [reopenedIssue] = await sql<{ status: string; claimed_by_type: string | null }[]>`
      SELECT status, claimed_by_type FROM ops_issues WHERE id = ${issueId}
    `;
      expect(reopenedIssue.status).toBe('open');
      expect(reopenedIssue.claimed_by_type).toBeNull();

      // Daemon holding old lease token can no longer report logs or complete the canceled job
      const staleLogRes = await invokeRoute(
        '@/routes/api/agent/jobs/$jobUid/logs',
        new Request(`http://localhost/api/agent/jobs/${claimedJobUid}/logs`, {
          method: 'POST',
          headers: { authorization: `Bearer ${keyMemA}`, 'content-type': 'application/json' },
          body: JSON.stringify({
            runtime_uid: rtUidA,
            lease_token: claimedLeaseToken,
            log_tail: 'late output',
          }),
        }),
        { jobUid: claimedJobUid },
      );
      expect(staleLogRes.status).toBe(409);

      // Unowned runtime refuses fix_issue claim (403 runtime_owner_required) while still able to poll draft_reply
      const unownedFixClaim = await invokeRoute(
        '@/routes/api/agent/jobs/claim',
        new Request('http://localhost/api/agent/jobs/claim', {
          method: 'POST',
          headers: { authorization: `Bearer ${keyMemB}`, 'content-type': 'application/json' },
          body: JSON.stringify({ runtime_uid: legacyRtUid, kinds: ['fix_issue'] }),
        }),
      );
      expect(unownedFixClaim.status).toBe(403);
      expect(((await unownedFixClaim.json()) as { error: { code: string } }).error.code).toBe(
        'runtime_owner_required',
      );

      // Unowned runtime polling ['draft_reply', 'fix_issue'] does not claim queued fix_issue jobs
      await sql`
      INSERT INTO agent_jobs (job_uid, org_id, site_id, kind, issue_id, dispatched_by_user_id, target_runtime_id, status)
      VALUES (${`job_unowned_skip_${marker}`}, ${orgAId}, ${siteA1Id}, 'fix_issue', ${issueId}, ${ownerAId}, NULL, 'queued')
    `;
      const unownedMixedClaim = await invokeRoute(
        '@/routes/api/agent/jobs/claim',
        new Request('http://localhost/api/agent/jobs/claim', {
          method: 'POST',
          headers: { authorization: `Bearer ${keyMemB}`, 'content-type': 'application/json' },
          body: JSON.stringify({ runtime_uid: legacyRtUid, kinds: ['draft_reply', 'fix_issue'] }),
        }),
      );
      expect(unownedMixedClaim.status).toBe(200);
      expect(((await unownedMixedClaim.json()) as { claimed: any }).claimed).toBeNull();

      // Private runtime owned by Member A does NOT claim a target_runtime_id=NULL job dispatched by Owner A
      const privateClaimOther = await invokeRoute(
        '@/routes/api/agent/jobs/claim',
        new Request('http://localhost/api/agent/jobs/claim', {
          method: 'POST',
          headers: { authorization: `Bearer ${keyMemA}`, 'content-type': 'application/json' },
          body: JSON.stringify({ runtime_uid: rtUidA, kinds: ['fix_issue'] }),
        }),
      );
      expect(privateClaimOther.status).toBe(200);
      expect(((await privateClaimOther.json()) as { claimed: any }).claimed).toBeNull();

      await sql`DELETE FROM agent_jobs WHERE job_uid = ${`job_unowned_skip_${marker}`}`;

      // 7. Multi-site claim isolation: siteA3 job is NOT claimed by [siteA1, siteA2] runtime, siteA2 job IS claimed
      const [jobA3] = await sql<{ id: number }[]>`
      INSERT INTO agent_jobs (job_uid, org_id, site_id, kind, thread_id, dispatched_by_user_id, status)
      SELECT ${`job_a3_${marker}`}, ${orgAId}, ${siteA3Id}, 'draft_reply',
        (SELECT id FROM inbox_threads LIMIT 1), NULL, 'queued'
      WHERE EXISTS (SELECT 1 FROM inbox_threads)
      RETURNING id
    `;
      void jobA3;
      const issueA3Res = await invokeRoute(
        '@/routes/api/workspace/issues/index',
        new Request('http://localhost/api/workspace/issues', {
          method: 'POST',
          headers: { authorization: `Bearer ${orgAWriteKey}`, 'content-type': 'application/json' },
          body: JSON.stringify({
            site_id: siteA3Id,
            kind: 'manual',
            severity: 'warning',
            fingerprint: `manual:rp-a3-${marker}`,
            title: 'Site A3 issue',
            summary: 'Should not be claimable by [siteA1, siteA2] key.',
            verification_mode: 'manual',
          }),
        }),
      );
      expect(issueA3Res.status).toBe(201);
      const issueA3Id = ((await issueA3Res.json()) as { issue: { id: number } }).issue.id;
      await sql`
      INSERT INTO agent_jobs (job_uid, org_id, site_id, kind, issue_id, dispatched_by_user_id, status)
      VALUES (${`job_fix_a3_${marker}`}, ${orgAId}, ${siteA3Id}, 'fix_issue', ${issueA3Id}, ${memberAId}, 'queued')
    `;

      const claimSiteA3Res = await invokeRoute(
        '@/routes/api/agent/jobs/claim',
        new Request('http://localhost/api/agent/jobs/claim', {
          method: 'POST',
          headers: { authorization: `Bearer ${keyMemA}`, 'content-type': 'application/json' },
          body: JSON.stringify({ runtime_uid: rtUidA, kinds: ['fix_issue'] }),
        }),
      );
      expect(claimSiteA3Res.status).toBe(200);
      expect(((await claimSiteA3Res.json()) as { claimed: any }).claimed).toBeNull();

      // 8. Re-registering with a personal key and a new runtime_uid binds owner_user_id and unlocks fix_issue dispatch + claim
      const reregUid = `rt_rereg_${marker}`;
      const reregHbRes = await invokeRoute(
        '@/routes/api/agent/runtimes/heartbeat',
        new Request('http://localhost/api/agent/runtimes/heartbeat', {
          method: 'POST',
          headers: { authorization: `Bearer ${keyMemB}`, 'content-type': 'application/json' },
          body: JSON.stringify({
            runtime_uid: reregUid,
            machine_name: 'member-b-new-box',
            capabilities: ['draft_reply', 'fix_issue'],
            bound_domains: [siteA1Domain],
            driver: 'claude',
            status: 'online',
          }),
        }),
      );
      expect(reregHbRes.status).toBe(200);
      const reregHbBody = (await reregHbRes.json()) as {
        runtime: { id: number; owner_user_id: string | null };
      };
      expect(reregHbBody.runtime.owner_user_id).toBe(memberBId);

      const reregDispatchRes = await invokeRoute(
        '@/routes/api/workspace/issues/$issueId/dispatch',
        new Request(`http://localhost/api/workspace/issues/${issueId}/dispatch`, {
          method: 'POST',
          headers: { cookie: cookieMemberB, 'content-type': 'application/json' },
          body: JSON.stringify({ runtime_id: reregHbBody.runtime.id }),
        }),
        { issueId: String(issueId) },
      );
      expect(reregDispatchRes.status).toBe(200);

      const reregClaimRes = await invokeRoute(
        '@/routes/api/agent/jobs/claim',
        new Request('http://localhost/api/agent/jobs/claim', {
          method: 'POST',
          headers: { authorization: `Bearer ${keyMemB}`, 'content-type': 'application/json' },
          body: JSON.stringify({ runtime_uid: reregUid, kinds: ['fix_issue'] }),
        }),
      );
      expect(reregClaimRes.status).toBe(200);
      const reregClaimBody = (await reregClaimRes.json()) as {
        claimed: { runtime_owner_user_id: string | null; job: { kind: string } } | null;
      };
      expect(reregClaimBody.claimed).toBeTruthy();
      expect(reregClaimBody.claimed?.runtime_owner_user_id).toBe(memberBId);
      expect(reregClaimBody.claimed?.job.kind).toBe('fix_issue');
    });

    test('multi-site read key enforces siteIds on MCP integration_list and integration_doctor', async () => {
      const mintRead = await invokeRoute(
        '@/routes/api/auth/api-keys/index',
        new Request('http://localhost/api/auth/api-keys', {
          method: 'POST',
          headers: { cookie: cookieOwnerA, 'content-type': 'application/json' },
          body: JSON.stringify({
            name: `multi-read-${marker}`,
            scope: 'read',
            siteIds: [siteA1Id, siteA2Id],
            organizationId: orgAId,
          }),
        }),
      );
      expect(mintRead.status).toBe(201);
      const multiReadKey = ((await mintRead.json()) as { apiKey: { key: string } }).apiKey.key;

      const callMcp = async (name: string, args: Record<string, unknown>, id: string) => {
        const res = await invokeRoute(
          '@/routes/api/mcp',
          new Request('http://localhost/api/mcp', {
            method: 'POST',
            headers: {
              authorization: `Bearer ${multiReadKey}`,
              accept: 'application/json, text/event-stream',
              'content-type': 'application/json',
              'mcp-protocol-version': '2025-03-26',
            },
            body: JSON.stringify({
              jsonrpc: '2.0',
              id,
              method: 'tools/call',
              params: { name, arguments: args },
            }),
          }),
        );
        const raw = await res.text();
        const msg = res.headers.get('content-type')?.includes('text/event-stream')
          ? JSON.parse(
              raw
                .split('\n')
                .find((line) => line.startsWith('data: '))
                ?.slice('data: '.length) ?? 'null',
            )
          : JSON.parse(raw);
        return msg.result as { isError?: boolean; content: Array<{ text: string }> };
      };

      for (const [tool, baseArgs] of [
        ['integration_list', {}],
        ['integration_doctor', { provider: 'email' }],
      ] as const) {
        const omittedRes = await callMcp(tool, { ...baseArgs }, `${tool}-omitted`);
        expect(omittedRes.isError).toBe(true);
        expect(omittedRes.content[0]?.text).toContain('site_constraint_violation');

        const unauthorizedRes = await callMcp(
          tool,
          { ...baseArgs, siteId: siteA3Id },
          `${tool}-unauthorized`,
        );
        expect(unauthorizedRes.isError).toBe(true);
        expect(unauthorizedRes.content[0]?.text).toContain('site_constraint_violation');

        const authorizedRes = await callMcp(
          tool,
          { ...baseArgs, siteId: siteA1Id },
          `${tool}-authorized`,
        );
        expect(authorizedRes.isError).not.toBe(true);
      }
    });

    test('multi-site write key omits foreign sibling channels on authority placements GET and POST (verify_live & upsert)', async () => {
      // Seed a placement on siteA3 (outside [siteA1Id, siteA2Id]) using org-wide write key
      const seedRes = await invokeRoute(
        '@/routes/api/sites/$id/authority/placements',
        new Request(`http://localhost/api/sites/${siteA3Id}/authority/placements`, {
          method: 'POST',
          headers: { authorization: `Bearer ${orgAWriteKey}`, 'content-type': 'application/json' },
          body: JSON.stringify({
            kind: 'directory',
            source_domain: 'sibling-only-dir.test',
            title: 'Sibling Only Directory',
            status: 'submitted',
          }),
        }),
        { id: String(siteA3Id) },
      );
      expect(seedRes.status).toBe(200);

      // Mint a multi-site write key scoped to [siteA1Id, siteA2Id]
      const mintWrite = await invokeRoute(
        '@/routes/api/auth/api-keys/index',
        new Request('http://localhost/api/auth/api-keys', {
          method: 'POST',
          headers: { cookie: cookieOwnerA, 'content-type': 'application/json' },
          body: JSON.stringify({
            name: `multi-write-${marker}`,
            scope: 'write',
            siteIds: [siteA1Id, siteA2Id],
            organizationId: orgAId,
          }),
        }),
      );
      expect(mintWrite.status).toBe(201);
      const multiWriteKey = ((await mintWrite.json()) as { apiKey: { key: string } }).apiKey.key;

      const getRes = await invokeRoute(
        '@/routes/api/sites/$id/authority/placements',
        new Request(`http://localhost/api/sites/${siteA1Id}/authority/placements`, {
          method: 'GET',
          headers: { authorization: `Bearer ${multiWriteKey}` },
        }),
        { id: String(siteA1Id) },
      );
      expect(getRes.status).toBe(200);
      const getBody = (await getRes.json()) as { unclaimedChannels?: Array<{ domain?: string }> };
      expect(JSON.stringify(getBody.unclaimedChannels ?? [])).not.toContain(
        'sibling-only-dir.test',
      );

      const verifyRes = await invokeRoute(
        '@/routes/api/sites/$id/authority/placements',
        new Request(`http://localhost/api/sites/${siteA1Id}/authority/placements`, {
          method: 'POST',
          headers: { authorization: `Bearer ${multiWriteKey}`, 'content-type': 'application/json' },
          body: JSON.stringify({ action: 'verify_live' }),
        }),
        { id: String(siteA1Id) },
      );
      expect(verifyRes.status).toBe(200);
      const verifyBody = (await verifyRes.json()) as {
        unclaimedChannels?: Array<{ domain?: string }>;
      };
      expect(JSON.stringify(verifyBody.unclaimedChannels ?? [])).not.toContain(
        'sibling-only-dir.test',
      );

      const upsertRes = await invokeRoute(
        '@/routes/api/sites/$id/authority/placements',
        new Request(`http://localhost/api/sites/${siteA1Id}/authority/placements`, {
          method: 'POST',
          headers: { authorization: `Bearer ${multiWriteKey}`, 'content-type': 'application/json' },
          body: JSON.stringify({
            kind: 'directory',
            source_domain: 'allowed-site-a1.test',
            title: 'Allowed Site A1 Directory',
            status: 'submitted',
          }),
        }),
        { id: String(siteA1Id) },
      );
      expect(upsertRes.status).toBe(200);
      const upsertBody = (await upsertRes.json()) as {
        unclaimedChannels?: Array<{ domain?: string }>;
      };
      expect(JSON.stringify(upsertBody.unclaimedChannels ?? [])).not.toContain(
        'sibling-only-dir.test',
      );
    });

    test('native Better Auth /api/auth/api-key/* endpoints are disabled (404) so admins cannot spoof metadata', async () => {
      const updateRes = await invokeRoute(
        '@/routes/api/auth/$',
        new Request('http://localhost/api/auth/api-key/update', {
          method: 'POST',
          headers: { cookie: cookieOwnerA, 'content-type': 'application/json' },
          body: JSON.stringify({
            keyId: 'any-key-id',
            metadata: { createdByUserId: memberAId },
          }),
        }),
      );
      expect(updateRes.status).toBe(404);

      const createRes = await invokeRoute(
        '@/routes/api/auth/$',
        new Request('http://localhost/api/auth/api-key/create', {
          method: 'POST',
          headers: { cookie: cookieOwnerA, 'content-type': 'application/json' },
          body: JSON.stringify({
            name: 'spoof-native-key',
            organizationId: orgAId,
            metadata: { createdByUserId: memberAId },
          }),
        }),
      );
      expect(createRes.status).toBe(404);

      const listRes = await invokeRoute(
        '@/routes/api/auth/$',
        new Request('http://localhost/api/auth/api-key/list', {
          method: 'GET',
          headers: { cookie: cookieOwnerA },
        }),
      );
      expect(listRes.status).toBe(404);
    });

    test('removing a workspace member revokes their personal runtime keys and fails closed on live membership', async () => {
      const removedUserId = `rp_removed_${marker}`;
      const removedEmail = `removed-${marker}@test.dev`;
      const tokRemoved = `rp_sess_rem_${marker}`;
      await sql`
        INSERT INTO "user" (id, name, email, email_verified, created_at, updated_at)
        VALUES (${removedUserId}, 'Removed Member', ${removedEmail}, true, now(), now())
      `;
      await sql`
        INSERT INTO member (id, organization_id, user_id, role, created_at)
        VALUES (${`m_rem_${marker}`}, ${orgAId}, ${removedUserId}, 'member', now())
      `;
      await sql`
        INSERT INTO session (id, expires_at, token, created_at, updated_at, user_id, active_organization_id)
        VALUES (${`s_rem_${marker}`}, now() + interval '7 days', ${tokRemoved}, now(), now(), ${removedUserId}, ${orgAId})
      `;
      const cookieRemoved = `arcops.session_token=${await signSessionCookie(tokRemoved, TEST_SECRET)}`;

      // Member mints two personal agent_runtime keys and registers a runtime while active
      const mint1 = await invokeRoute(
        '@/routes/api/auth/api-keys/index',
        new Request('http://localhost/api/auth/api-keys', {
          method: 'POST',
          headers: { cookie: cookieRemoved, 'content-type': 'application/json' },
          body: JSON.stringify({
            name: `rem-rt-1-${marker}`,
            scope: 'agent_runtime',
            siteIds: [siteA1Id],
            organizationId: orgAId,
          }),
        }),
      );
      expect(mint1.status).toBe(201);
      const key1Json = (await mint1.json()) as { apiKey: { id: string; key: string } };

      const mint2 = await invokeRoute(
        '@/routes/api/auth/api-keys/index',
        new Request('http://localhost/api/auth/api-keys', {
          method: 'POST',
          headers: { cookie: cookieRemoved, 'content-type': 'application/json' },
          body: JSON.stringify({
            name: `rem-rt-2-${marker}`,
            scope: 'agent_runtime',
            siteIds: [siteA1Id],
            organizationId: orgAId,
          }),
        }),
      );
      expect(mint2.status).toBe(201);
      const key2Json = (await mint2.json()) as { apiKey: { id: string; key: string } };

      const remRtUid = `rt_removed_${marker}`;
      const activeHb = await invokeRoute(
        '@/routes/api/agent/runtimes/heartbeat',
        new Request('http://localhost/api/agent/runtimes/heartbeat', {
          method: 'POST',
          headers: {
            authorization: `Bearer ${key1Json.apiKey.key}`,
            'content-type': 'application/json',
          },
          body: JSON.stringify({
            runtime_uid: remRtUid,
            machine_name: 'rem-box',
            capabilities: ['draft_reply'],
            bound_domains: [siteA1Domain],
            status: 'online',
          }),
        }),
      );
      expect(activeHb.status).toBe(200);

      // Owner removes member via Better Auth endpoint -> organizationHooks.afterRemoveMember disables personal runtime keys
      const removeRes = await invokeRoute(
        '@/routes/api/auth/$',
        new Request('http://localhost:8080/api/auth/organization/remove-member', {
          method: 'POST',
          headers: {
            cookie: cookieOwnerA,
            origin: 'http://localhost:8080',
            'content-type': 'application/json',
          },
          body: JSON.stringify({ memberIdOrEmail: removedEmail, organizationId: orgAId }),
        }),
      );
      expect(removeRes.status).toBe(200);

      const dbKeyRows = await sql<{ id: string; enabled: boolean }[]>`
        SELECT id, enabled FROM apikey WHERE id IN (${key1Json.apiKey.id}, ${key2Json.apiKey.id})
      `;
      expect(dbKeyRows).toHaveLength(2);
      expect(dbKeyRows.every((r) => r.enabled === false)).toBe(true);

      // Disabled key -> 401
      const deadHb = await invokeRoute(
        '@/routes/api/agent/runtimes/heartbeat',
        new Request('http://localhost/api/agent/runtimes/heartbeat', {
          method: 'POST',
          headers: {
            authorization: `Bearer ${key1Json.apiKey.key}`,
            'content-type': 'application/json',
          },
          body: JSON.stringify({
            runtime_uid: remRtUid,
            machine_name: 'rem-box',
            capabilities: ['draft_reply'],
            bound_domains: [siteA1Domain],
            status: 'online',
          }),
        }),
      );
      expect(deadHb.status).toBe(401);

      // Defense-in-depth: even if key2 were somehow still enabled=true while member row is gone, resolveApiKey rejects it (401)
      await sql`UPDATE apikey SET enabled = true WHERE id = ${key2Json.apiKey.id}`;
      const noMemberClaim = await invokeRoute(
        '@/routes/api/agent/jobs/claim',
        new Request('http://localhost/api/agent/jobs/claim', {
          method: 'POST',
          headers: {
            authorization: `Bearer ${key2Json.apiKey.key}`,
            'content-type': 'application/json',
          },
          body: JSON.stringify({ runtime_uid: remRtUid, kinds: ['draft_reply'] }),
        }),
      );
      expect(noMemberClaim.status).toBe(401);

      // Legacy unattributed org key (no createdByUserId) still works on unowned runtime (200)
      const legacyUnownedRes = await (
        await import('@/lib/auth')
      ).auth.api.createApiKey({
        body: {
          name: `legacy-rem-compat-${marker}`,
          organizationId: orgAId,
          userId: ownerAId,
          permissions: { arcops: ['agent_runtime'] },
          metadata: {},
          rateLimitEnabled: false,
        },
      });
      const legacyHb = await invokeRoute(
        '@/routes/api/agent/runtimes/heartbeat',
        new Request('http://localhost/api/agent/runtimes/heartbeat', {
          method: 'POST',
          headers: {
            authorization: `Bearer ${legacyUnownedRes.key}`,
            'content-type': 'application/json',
          },
          body: JSON.stringify({
            runtime_uid: `rt_leg_ok_${marker}`,
            machine_name: 'legacy-ok-box',
            capabilities: ['draft_reply'],
            status: 'online',
          }),
        }),
      );
      expect(legacyHb.status).toBe(200);
    });
  },
);
