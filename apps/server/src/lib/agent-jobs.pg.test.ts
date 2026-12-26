import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import postgres from 'postgres';
import { assertDisposablePostgresUrl } from '@/tests/disposable-postgres';

const PG_URL = process.env.ARCOPS_TEST_PG_URL ?? process.env.TEST_DATABASE_URL;
if (PG_URL) assertDisposablePostgresUrl(PG_URL, 'ARCOPS_TEST_PG_URL');
const describePg = PG_URL ? describe : describe.skip;

async function invokeRoute(
  specifier: string,
  request: Request,
  params: Record<string, string>,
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

describePg('site-constrained agent_runtime keys — real Postgres & route handlers', () => {
  const marker = randomUUID().replaceAll('-', '').slice(0, 12);
  const orgId = `agent_sc_org_${marker}`;
  const baUserId = `agent_sc_ba_${marker}`;
  const runtimeUid = `rt-sc-${marker}`;

  let sql: ReturnType<typeof postgres>;
  let appClient: ReturnType<typeof postgres> | undefined;
  let siteAId: number;
  let siteBId: number;
  let threadAId: number;
  let threadBId: number;
  let jobAUid: string;
  let jobBUid: string;
  let siteAAgentKey: string;
  let unconstrainedAgentKey: string;
  let siteAReadKey: string;

  beforeAll(async () => {
    process.env.DATABASE_URL = PG_URL!;
    process.env.BETTER_AUTH_URL ||= 'http://localhost:8080';
    process.env.BETTER_AUTH_SECRET ||= 'x'.repeat(32);
    process.env.ENCRYPTION_KEY ||= 'a'.repeat(64);
    process.env.ORG_API_RATE_LIMIT_PER_MIN = '0';

    sql = postgres(PG_URL!, { max: 2, prepare: false });

    await sql`
      INSERT INTO organization (id, name, slug, created_at)
      VALUES (${orgId}, 'Agent Site Constraint Org', ${orgId}, now())
    `;
    await sql`
      INSERT INTO "user" (id, name, email, email_verified, created_at, updated_at)
      VALUES (${baUserId}, 'Agent Owner', ${`owner-${marker}@test.dev`}, true, now(), now())
    `;
    await sql`
      INSERT INTO member (id, organization_id, user_id, role, created_at)
      VALUES (${`mem_${marker}`}, ${orgId}, ${baUserId}, 'owner', now())
    `;
    const [legacyUser] = await sql<{ id: number }[]>`
      INSERT INTO users (email, name)
      VALUES (${`legacy-${marker}@test.dev`}, 'Agent Legacy Owner')
      RETURNING id
    `;

    const [siteA] = await sql<{ id: number }[]>`
      INSERT INTO sites (org_id, user_id, domain, name)
      VALUES (${orgId}, ${legacyUser.id}, ${`site-a-${marker}.example`}, 'Site A')
      RETURNING id
    `;
    const [siteB] = await sql<{ id: number }[]>`
      INSERT INTO sites (org_id, user_id, domain, name)
      VALUES (${orgId}, ${legacyUser.id}, ${`site-b-${marker}.example`}, 'Site B')
      RETURNING id
    `;
    siteAId = siteA.id;
    siteBId = siteB.id;

    const [threadA] = await sql<{ id: number }[]>`
      INSERT INTO inbox_threads (site_id, subject, status, last_message_at, channel, visibility)
      VALUES (${siteAId}, 'Site A question', 'open', now(), 'email', 'private')
      RETURNING id
    `;
    const [threadB] = await sql<{ id: number }[]>`
      INSERT INTO inbox_threads (site_id, subject, status, last_message_at, channel, visibility)
      VALUES (${siteBId}, 'Site B question', 'open', now(), 'email', 'private')
      RETURNING id
    `;
    threadAId = threadA.id;
    threadBId = threadB.id;

    const { enqueueDraftReplyJob } = await import('@/lib/agent-jobs');
    const { systemDb } = await import('@/lib/db/tenant');
    appClient = (systemDb as any).$client;

    const enqueuedB = await enqueueDraftReplyJob(systemDb, {
      orgId,
      siteId: siteBId,
      threadId: threadBId,
    });
    const enqueuedA = await enqueueDraftReplyJob(systemDb, {
      orgId,
      siteId: siteAId,
      threadId: threadAId,
    });
    jobBUid = enqueuedB.job.job_uid;
    jobAUid = enqueuedA.job.job_uid;

    // Make Site B's job older so an unconstrained FIFO claim would pick it first.
    await sql`
      UPDATE agent_jobs
      SET created_at = now() - interval '10 minutes'
      WHERE job_uid = ${jobBUid}
    `;

    const { auth, API_KEY_SCOPES } = await import('@/lib/auth');
    const siteAKeyRes = await auth.api.createApiKey({
      body: {
        name: `agent-sc-a-${marker}`,
        organizationId: orgId,
        userId: baUserId,
        permissions: { arcops: ['agent_runtime'] },
        metadata: { createdByUserId: baUserId, siteId: siteAId },
        rateLimitEnabled: false,
      },
    });
    const unconstrainedKeyRes = await auth.api.createApiKey({
      body: {
        name: `agent-unconstrained-${marker}`,
        organizationId: orgId,
        userId: baUserId,
        permissions: { arcops: ['agent_runtime'] },
        metadata: { createdByUserId: baUserId },
        rateLimitEnabled: false,
      },
    });
    const siteAReadRes = await auth.api.createApiKey({
      body: {
        name: `read-sc-a-${marker}`,
        organizationId: orgId,
        userId: baUserId,
        permissions: { arcops: [...API_KEY_SCOPES.read.arcops] },
        metadata: { siteId: siteAId },
        rateLimitEnabled: false,
      },
    });

    siteAAgentKey = siteAKeyRes.key;
    unconstrainedAgentKey = unconstrainedKeyRes.key;
    siteAReadKey = siteAReadRes.key;
  }, 60_000);

  afterAll(async () => {
    await appClient?.end({ timeout: 2 }).catch(() => {});
    await sql?.end({ timeout: 2 }).catch(() => {});
  });

  test('site-constrained agent_runtime key succeeds for Site A heartbeat/claim/logs/complete while leaving Site B queued', async () => {
    const headers = {
      authorization: `Bearer ${siteAAgentKey}`,
      'content-type': 'application/json',
    };

    const hbRes = await invokeRoute(
      '@/routes/api/agent/runtimes/heartbeat',
      new Request('http://localhost/api/agent/runtimes/heartbeat', {
        method: 'POST',
        headers,
        body: JSON.stringify({
          runtime_uid: runtimeUid,
          machine_name: 'maco-canary',
          capabilities: ['claude'],
          status: 'online',
        }),
      }),
      {},
    );
    expect(hbRes.status).toBe(200);

    const claimRes = await invokeRoute(
      '@/routes/api/agent/jobs/claim',
      new Request('http://localhost/api/agent/jobs/claim', {
        method: 'POST',
        headers,
        body: JSON.stringify({
          runtime_uid: runtimeUid,
          lease_seconds: 120,
        }),
      }),
      {},
    );
    expect(claimRes.status).toBe(200);
    const claimBody = await claimRes.json();
    expect(claimBody.claimed).toBeTruthy();
    expect(claimBody.claimed.job.job_uid).toBe(jobAUid);
    expect(claimBody.claimed.job.site_id).toBe(siteAId);
    expect(claimBody.claimed.lease_token).toBeString();

    const [jobBRow] = await sql<{ status: string }[]>`
      SELECT status FROM agent_jobs WHERE job_uid = ${jobBUid}
    `;
    expect(jobBRow?.status).toBe('queued');

    const leaseTokenA = claimBody.claimed.lease_token as string;
    const logsRes = await invokeRoute(
      '@/routes/api/agent/jobs/$jobUid/logs',
      new Request(`http://localhost/api/agent/jobs/${jobAUid}/logs`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          runtime_uid: runtimeUid,
          lease_token: leaseTokenA,
          log_tail: 'site-a drafting started',
        }),
      }),
      { jobUid: jobAUid },
    );
    expect(logsRes.status).toBe(200);

    const completeRes = await invokeRoute(
      '@/routes/api/agent/jobs/$jobUid/complete',
      new Request(`http://localhost/api/agent/jobs/${jobAUid}/complete`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          runtime_uid: runtimeUid,
          lease_token: leaseTokenA,
          status: 'completed',
          body_text: 'Draft reply scoped cleanly to Site A.',
          log_tail: 'site-a drafting finished',
        }),
      }),
      { jobUid: jobAUid },
    );
    expect(completeRes.status).toBe(200);
    const completeBody = await completeRes.json();
    expect(completeBody.job?.status).toBe('completed');
    expect(completeBody.draft?.approval_status).toBe('pending_approval');

    // A second claim with the Site A key must return job: null even though Site B is queued.
    const emptyClaimRes = await invokeRoute(
      '@/routes/api/agent/jobs/claim',
      new Request('http://localhost/api/agent/jobs/claim', {
        method: 'POST',
        headers,
        body: JSON.stringify({ runtime_uid: runtimeUid }),
      }),
      {},
    );
    expect(emptyClaimRes.status).toBe(200);
    expect((await emptyClaimRes.json()).claimed).toBeNull();
  });

  test('site-constrained agent_runtime key receives 403 site_constraint_violation when touching Site B job logs/complete even with matching runtime and lease token', async () => {
    // Explicitly rebind runtimeUid to org-wide before claiming a Site B job (heartbeats preserve site bindings).
    const { bindAgentRuntimeScope } = await import('@/lib/agent-jobs');
    const { systemDb } = await import('@/lib/db/tenant');
    await bindAgentRuntimeScope(systemDb, {
      orgId,
      siteId: siteAId,
      runtimeUid,
      scope: 'org',
      isApiKey: true,
    });

    const hbUnconstrainedRes = await invokeRoute(
      '@/routes/api/agent/runtimes/heartbeat',
      new Request('http://localhost/api/agent/runtimes/heartbeat', {
        method: 'POST',
        headers: {
          authorization: `Bearer ${unconstrainedAgentKey}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          runtime_uid: runtimeUid,
          machine_name: 'maco-canary',
          capabilities: ['claude'],
          status: 'online',
        }),
      }),
      {},
    );
    expect(hbUnconstrainedRes.status).toBe(200);

    // Claim Site B job using the unconstrained org key on the SAME runtimeUid.
    const claimBRes = await invokeRoute(
      '@/routes/api/agent/jobs/claim',
      new Request('http://localhost/api/agent/jobs/claim', {
        method: 'POST',
        headers: {
          authorization: `Bearer ${unconstrainedAgentKey}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ runtime_uid: runtimeUid, lease_seconds: 120 }),
      }),
      {},
    );
    expect(claimBRes.status).toBe(200);
    const claimBBody = await claimBRes.json();
    expect(claimBBody.claimed?.job?.job_uid).toBe(jobBUid);
    expect(claimBBody.claimed?.job?.site_id).toBe(siteBId);
    const leaseTokenB = claimBBody.claimed.lease_token as string;

    const siteAHeaders = {
      authorization: `Bearer ${siteAAgentKey}`,
      'content-type': 'application/json',
    };

    const crossLogRes = await invokeRoute(
      '@/routes/api/agent/jobs/$jobUid/logs',
      new Request(`http://localhost/api/agent/jobs/${jobBUid}/logs`, {
        method: 'POST',
        headers: siteAHeaders,
        body: JSON.stringify({
          runtime_uid: runtimeUid,
          lease_token: leaseTokenB,
          log_tail: 'cross-site tamper',
        }),
      }),
      { jobUid: jobBUid },
    );
    expect(crossLogRes.status).toBe(403);
    expect((await crossLogRes.json())?.error?.code).toBe('site_constraint_violation');

    const crossCompleteRes = await invokeRoute(
      '@/routes/api/agent/jobs/$jobUid/complete',
      new Request(`http://localhost/api/agent/jobs/${jobBUid}/complete`, {
        method: 'POST',
        headers: siteAHeaders,
        body: JSON.stringify({
          runtime_uid: runtimeUid,
          lease_token: leaseTokenB,
          status: 'completed',
          body_text: 'Cross-site tampered draft',
        }),
      }),
      { jobUid: jobBUid },
    );
    expect(crossCompleteRes.status).toBe(403);
    expect((await crossCompleteRes.json())?.error?.code).toBe('site_constraint_violation');

    const [jobBRow] = await sql<{ status: string; log_tail: string | null }[]>`
      SELECT status, log_tail FROM agent_jobs WHERE job_uid = ${jobBUid}
    `;
    expect(jobBRow?.status).toBe('claimed');
    expect(jobBRow?.log_tail).toBeNull();

    const draftsB = await sql<{ id: number }[]>`
      SELECT id FROM inbox_drafts WHERE thread_id = ${threadBId}
    `;
    expect(draftsB).toHaveLength(0);
  });

  test('site-constrained keys remain fail-closed on non-agent routes and foreign site routes', async () => {
    const sitesRes = await invokeRoute(
      '@/routes/api/sites/index',
      new Request('http://localhost/api/sites', {
        method: 'GET',
        headers: { authorization: `Bearer ${siteAReadKey}` },
      }),
      {},
    );
    expect(sitesRes.status).toBe(403);
    expect((await sitesRes.json())?.error?.code).toBe('site_constraint_violation');

    const foreignFactsRes = await invokeRoute(
      '@/routes/api/sites/$id/facts/index',
      new Request(`http://localhost/api/sites/${siteBId}/facts`, {
        method: 'GET',
        headers: { authorization: `Bearer ${siteAReadKey}` },
      }),
      { id: String(siteBId) },
    );
    expect(foreignFactsRes.status).toBe(403);
    expect((await foreignFactsRes.json())?.error?.code).toBe('site_constraint_violation');

    const foreignAgentRuntimesRes = await invokeRoute(
      '@/routes/api/sites/$id/agent/runtimes',
      new Request(`http://localhost/api/sites/${siteBId}/agent/runtimes`, {
        method: 'GET',
        headers: { authorization: `Bearer ${siteAAgentKey}` },
      }),
      { id: String(siteBId) },
    );
    expect(foreignAgentRuntimesRes.status).toBe(403);
    expect((await foreignAgentRuntimesRes.json())?.error?.code).toBe('site_constraint_violation');

    const ownFactsRes = await invokeRoute(
      '@/routes/api/sites/$id/facts/index',
      new Request(`http://localhost/api/sites/${siteAId}/facts`, {
        method: 'GET',
        headers: { authorization: `Bearer ${siteAReadKey}` },
      }),
      { id: String(siteAId) },
    );
    expect(ownFactsRes.status).toBe(200);
  });

  test('coalesces 5-message burst with debounce, exposes Telegram photo attachment refs, allowlists bot+author handles, and supersedes prior unapproved agent_daemon drafts', async () => {
    const {
      bindAgentRuntimeScope,
      claimNextAgentJob,
      completeAgentJob,
      maybeAutoEnqueueDraftReplyJob,
    } = await import('@/lib/agent-jobs');
    const { systemDb } = await import('@/lib/db/tenant');

    // Test 2 rebound runtimeUid to org-wide; restore Site A scope before claiming with siteConstraint.
    await bindAgentRuntimeScope(systemDb, {
      orgId,
      siteId: siteAId,
      runtimeUid,
      scope: 'site',
      isApiKey: true,
    });

    await sql`
      INSERT INTO site_agent_policies (site_id, enabled_workflows_json)
      VALUES (${siteAId}, '{"auto_draft_on_inbound":true}'::jsonb)
      ON CONFLICT (site_id) DO UPDATE SET enabled_workflows_json = EXCLUDED.enabled_workflows_json
    `;

    const [bot] = await sql<{ id: number }[]>`
      INSERT INTO telegram_bots (
        org_id, site_id, bot_uid, bot_username, encrypted_bot_token, webhook_secret, ingest_mode, status
      )
      VALUES (
        ${orgId}, ${siteAId}, ${`bot_${marker}`}, 'exampleapp_ai_support_bot', 'enc_dummy', 'wh_dummy', 'webhook', 'active'
      )
      RETURNING id
    `;

    const [tgThread] = await sql<{ id: number }[]>`
      INSERT INTO inbox_threads (
        site_id, subject, status, last_message_at, channel, visibility, tg_bot_id, tg_chat_id, tg_user_id, tg_username
      )
      VALUES (
        ${siteAId}, 'TG Group — @FabianBeas', 'open', now(), 'telegram', 'public_group', ${bot.id}, -100999, 4242, 'FabianBeas'
      )
      RETURNING id
    `;

    // Seed an existing human draft (must NOT be superseded) + an old unapproved agent_daemon draft (MUST be superseded)
    const [humanDraft] = await sql<{ id: number }[]>`
      INSERT INTO inbox_drafts (site_id, thread_id, body_text, approval_status, source)
      VALUES (${siteAId}, ${tgThread.id}, 'Human note draft', 'draft', 'human')
      RETURNING id
    `;
    const [oldAgentDraft] = await sql<{ id: number }[]>`
      INSERT INTO inbox_drafts (site_id, thread_id, body_text, approval_status, source)
      VALUES (${siteAId}, ${tgThread.id}, 'Old stale agent draft', 'pending_approval', 'agent_daemon')
      RETURNING id
    `;

    // Rapid burst of 5 inbound messages (message #3 carries a Telegram screenshot photo)
    const msgIds: number[] = [];
    for (let i = 1; i <= 5; i++) {
      const meta =
        i === 3
          ? JSON.stringify({
              tg_attachments: [
                { kind: 'photo', fileId: 'AgAC_burst_photo', mimeType: 'image/jpeg' },
              ],
            })
          : '{}';
      const [m] = await sql<{ id: number }[]>`
        INSERT INTO inbox_messages (
          thread_id, site_id, direction, sender_handle, body_text, channel_meta_json, received_at
        )
        VALUES (
          ${tgThread.id},
          ${siteAId},
          'inbound',
          '@FabianBeas',
          ${i === 3 ? '[Photo/screenshot attached]' : `Burst message ${i}`},
          ${meta}::jsonb,
          now()
        )
        RETURNING id
      `;
      msgIds.push(m.id);

      const enq = await maybeAutoEnqueueDraftReplyJob(systemDb, {
        siteId: siteAId,
        threadId: tgThread.id,
        triggerMessageId: m.id,
      });
      expect(enq.enqueued).toBe(true);
      expect(enq.reason).toBe(i === 1 ? 'enqueued' : 'reused');
    }

    const jobsAfterBurst = await sql<{ id: number; trigger_message_id: number; status: string }[]>`
      SELECT id, trigger_message_id, status
      FROM agent_jobs
      WHERE site_id = ${siteAId} AND thread_id = ${tgThread.id}
    `;
    expect(jobsAfterBurst).toHaveLength(1);
    expect(jobsAfterBurst[0]!.trigger_message_id).toBe(msgIds[4]);
    expect(jobsAfterBurst[0]!.status).toBe('queued');

    // Inside debounce window -> claim must hold off and return null
    const held = await claimNextAgentJob(systemDb, {
      orgId,
      runtimeUid,
      siteConstraint: siteAId,
      apiKeyCreatedByUserId: baUserId,
      debounceMs: 60_000,
      maxHoldMs: 120_000,
    });
    expect(held).toBeNull();

    // Age updated_at past debounce window -> claim picks up the single coalesced job with all 5 messages + photo ref
    await sql`
      UPDATE agent_jobs
      SET updated_at = now() - interval '30 seconds'
      WHERE id = ${jobsAfterBurst[0]!.id}
    `;
    const claimed = await claimNextAgentJob(systemDb, {
      orgId,
      runtimeUid,
      siteConstraint: siteAId,
      apiKeyCreatedByUserId: baUserId,
      debounceMs: 15_000,
      maxHoldMs: 60_000,
    });
    expect(claimed).toBeTruthy();
    if (!claimed || claimed.job.kind !== 'draft_reply' || !('messages' in claimed)) {
      throw new Error('Expected claimed draft_reply job with messages');
    }
    expect(claimed.messages).toHaveLength(5);
    expect(claimed.messages[2]!.attachments).toEqual([
      {
        id: `tg-${msgIds[2]}-0`,
        message_id: msgIds[2]!,
        source: 'telegram',
        kind: 'image',
        filename: null,
        mime_type: 'image/jpeg',
        size_bytes: null,
        disposition: null,
        is_image: true,
        downloadable: true,
        unavailable_reason: null,
        download_path: `/api/agent/jobs/${claimed!.job.job_uid}/attachments/tg-${msgIds[2]}-0`,
      },
    ]);

    // Completing job allowlists @FabianBeas and @exampleapp_ai_support_bot and supersedes oldAgentDraft
    const completed = await completeAgentJob(systemDb, {
      orgId,
      jobUid: claimed!.job.job_uid,
      runtimeUid,
      leaseToken: claimed!.lease_token,
      siteConstraint: siteAId,
      apiKeyCreatedByUserId: baUserId,
      bodyText: 'Hi @FabianBeas, please DM @exampleapp_ai_support_bot with your request.',
    });
    expect(completed.safety?.blocked).toBe(false);
    expect(completed.safety?.safetyFlags).toEqual([]);
    expect(completed.superseded_draft_ids).toEqual([oldAgentDraft.id]);

    const draftRows = await sql<
      {
        id: number;
        approval_status: string;
        approved_by_email: string | null;
        source: string;
      }[]
    >`
      SELECT id, approval_status, approved_by_email, source
      FROM inbox_drafts
      WHERE thread_id = ${tgThread.id}
      ORDER BY id ASC
    `;
    expect(draftRows).toHaveLength(3);
    expect(draftRows.find((r) => r.id === humanDraft.id)?.approval_status).toBe('draft');
    expect(draftRows.find((r) => r.id === oldAgentDraft.id)).toMatchObject({
      approval_status: 'rejected',
      approved_by_email: 'system:superseded',
    });
    expect(draftRows.find((r) => r.id === completed.draft?.id)?.approval_status).toBe(
      'pending_approval',
    );
  });
});
