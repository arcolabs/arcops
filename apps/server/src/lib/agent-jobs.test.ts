import { afterAll, beforeEach, describe, expect, mock, spyOn, test } from 'bun:test';
import type { SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import type { InboxEvent } from '@/lib/inbox-bus';

mock.module('@/db/client', () => ({ db: {} }));

const {
  AGENT_DRAFT_MAX_CHARS,
  AgentJobError,
  bindAgentRuntimeScope,
  checkAgentDraftSafety,
  claimNextAgentJob,
  completeAgentJob,
  constantTimeTokenMatch,
  downloadAgentJobAttachment,
  enqueueDraftReplyJob,
  extractClaimedMessageAttachments,
  heartbeatAgentRuntime,
  isAutoDraftEnabledByPolicy,
  listAgentRuntimesForSite,
  MAX_AGENT_ATTACHMENT_BYTES,
  MAX_LOG_TAIL_CHARS,
  maybeAutoEnqueueDraftReplyJob,
  reportAgentJobLog,
  sanitizeAgentLogTail,
  sniffRasterImageMime,
} = await import('@/lib/agent-jobs');
const { auth } = await import('@/lib/auth');
const { subscribe } = await import('@/lib/inbox-bus');
const { createCompleteAgentJobHandler, routeHandler: completeRouteHandler } =
  await import('@/routes/api/agent/jobs/$jobUid/complete');
const { createAgentJobAttachmentHandler, routeHandler: attachmentRouteHandler } =
  await import('@/routes/api/agent/jobs/$jobUid/attachments/$attachmentId');
const { routeHandler: logsRouteHandler } = await import('@/routes/api/agent/jobs/$jobUid/logs');
const { routeHandler: claimRouteHandler } = await import('@/routes/api/agent/jobs/claim');
const { routeHandler: heartbeatRouteHandler } =
  await import('@/routes/api/agent/runtimes/heartbeat');
const { routeHandler: siteRuntimesRouteHandler } =
  await import('@/routes/api/sites/$id/agent/runtimes');
const { routeHandler: enqueueDraftJobRouteHandler } =
  await import('@/routes/api/sites/$id/inbox/threads/$threadId/draft-job');
const { routeHandler: listDraftJobsRouteHandler } =
  await import('@/routes/api/sites/$id/inbox/threads/$threadId/draft-jobs');
const { withAuthOrToken } = await import('@/lib/withAuthOrToken');

function makeMockRes() {
  const out: { statusCode: number; body: any; headers: Record<string, string> } = {
    statusCode: 0,
    body: null,
    headers: {},
  };
  const res: any = {
    status(code: number) {
      out.statusCode = code;
      return res;
    },
    json(payload: any) {
      out.body = payload;
      return res;
    },
    setHeader(name: string, val: string) {
      out.headers[name.toLowerCase()] = String(val);
      return res;
    },
  };
  return { res, out };
}

function makeChainMockDb(steps: Array<{ op: 'select' | 'insert' | 'update'; result: any }>) {
  const queue = [...steps];
  const next = (op: 'select' | 'insert' | 'update') => {
    const step = queue.shift();
    if (!step) throw new Error(`Unexpected DB ${op} step (queue empty)`);
    if (step.op !== op) throw new Error(`Expected DB ${step.op} step, got ${op}`);
    return step.result;
  };
  const chainFor = (op: 'select' | 'insert' | 'update') => {
    const promise = Promise.resolve().then(() => next(op));
    const builder: any = {
      from: () => builder,
      where: () => builder,
      limit: () => builder,
      orderBy: () => builder,
      for: () => builder,
      innerJoin: () => builder,
      leftJoin: () => builder,
      values: () => builder,
      set: () => builder,
      onConflictDoNothing: () => builder,
      returning: () => builder,
      then: (onFulfilled: any, onRejected: any) => promise.then(onFulfilled, onRejected),
    };
    return builder;
  };
  const db: any = {
    select: () => chainFor('select'),
    insert: () => chainFor('insert'),
    update: () => chainFor('update'),
    transaction: async (fn: (tx: any) => Promise<any>) => fn(db),
  };
  return { db, remaining: () => queue.length };
}

describe('checkAgentDraftSafety & leak guard', () => {
  test('flags secrets, local workstation paths, external URLs, and length > 4000', () => {
    const savedAllow = process.env.ARCOPS_AGENT_URL_ALLOWLIST;
    delete process.env.ARCOPS_AGENT_URL_ALLOWLIST;
    try {
      const secretResult = checkAgentDraftSafety({
        bodyText: 'Use key arcops_secret_123456789 or sk-proj-abcdefghij1234',
        siteDomain: 'example.org',
      });
      expect(secretResult.blocked).toBe(true);
      expect(secretResult.safetyFlags).toContain('secret_pattern');

      for (const pathSample of [
        'Check ~/.ssh/id_rsa for auth',
        'Located at /home/alice/secrets/key.json',
        'Saved in /Users/bob/.arcops/token',
        'Found under C:\\Users\\bob\\AppData\\secret.txt',
      ]) {
        const pathRes = checkAgentDraftSafety({
          bodyText: pathSample,
          siteDomain: 'example.org',
        });
        expect(pathRes.blocked).toBe(true);
        expect(pathRes.safetyFlags).toContain('local_file_path');
      }

      const urlBlocked = checkAgentDraftSafety({
        bodyText: 'See https://untrusted.example.net/drop for more details.',
        siteDomain: 'example.org',
      });
      expect(urlBlocked.blocked).toBe(true);
      expect(urlBlocked.safetyFlags).toContain('unallowlisted_external_url');

      const longBody = 'a'.repeat(AGENT_DRAFT_MAX_CHARS + 1);
      const lengthBlocked = checkAgentDraftSafety({
        bodyText: longBody,
        siteDomain: 'example.org',
      });
      expect(lengthBlocked.blocked).toBe(true);
      expect(lengthBlocked.safetyFlags).toContain('draft_length_exceeds_4000');

      const publicPiiBlocked = checkAgentDraftSafety({
        bodyText: 'Hi user@gmail.com, your balance is $49 USD.',
        channel: 'telegram',
        visibility: 'public_group',
        siteDomain: 'example.org',
      });
      expect(publicPiiBlocked.blocked).toBe(true);
      expect(publicPiiBlocked.safetyFlags).toContain('email_address_in_public_group');
      expect(publicPiiBlocked.safetyFlags).toContain('financial_amount_in_public_group');
    } finally {
      if (savedAllow === undefined) delete process.env.ARCOPS_AGENT_URL_ALLOWLIST;
      else process.env.ARCOPS_AGENT_URL_ALLOWLIST = savedAllow;
    }
  });

  test('allows clean drafts with site-domain or allowlisted URLs under 4000 chars', () => {
    const savedAllow = process.env.ARCOPS_AGENT_URL_ALLOWLIST;
    process.env.ARCOPS_AGENT_URL_ALLOWLIST = 'status.partner-docs.org';
    try {
      const clean = checkAgentDraftSafety({
        bodyText:
          'You can inspect our guide at https://docs.example.org/quickstart or https://status.partner-docs.org/uptime.',
        channel: 'email',
        visibility: 'private',
        siteDomain: 'example.org',
      });
      expect(clean.ok).toBe(true);
      expect(clean.blocked).toBe(false);
      expect(clean.safetyFlags).toEqual([]);
    } finally {
      if (savedAllow === undefined) delete process.env.ARCOPS_AGENT_URL_ALLOWLIST;
      else process.env.ARCOPS_AGENT_URL_ALLOWLIST = savedAllow;
    }
  });
});

describe('sanitizeAgentLogTail & constantTimeTokenMatch', () => {
  test('redacts tokens, keeps newlines/tabs, and keeps tail up to MAX_LOG_TAIL_CHARS', () => {
    const raw =
      'step 1\tstarting\n' +
      'Authorization: Bearer supersecret_token_abcdef123\n' +
      'db=postgresql://app:secretpass@10.0.0.1/arcops\n' +
      'lease=lease_1234567890abcdef1234\n' +
      'x'.repeat(MAX_LOG_TAIL_CHARS + 200);
    const cleaned = sanitizeAgentLogTail(raw);
    expect(cleaned.length).toBe(MAX_LOG_TAIL_CHARS);
    expect(cleaned).not.toContain('supersecret_token');
    expect(cleaned).not.toContain('secretpass');
    expect(cleaned).not.toContain('lease_1234567890');

    const shortSanitized = sanitizeAgentLogTail(
      'ok\nBearer mysecret12345\tsk-live-abcdef123456\u0007',
    );
    expect(shortSanitized).toBe('ok\n[REDACTED]\t[REDACTED]');
  });

  test('constantTimeTokenMatch checks exact byte equality', () => {
    expect(constantTimeTokenMatch('lease_abc123', 'lease_abc123')).toBe(true);
    expect(constantTimeTokenMatch('lease_abc123', 'lease_abc124')).toBe(false);
    expect(constantTimeTokenMatch('lease_abc123', 'lease_abc')).toBe(false);
    expect(constantTimeTokenMatch(null, 'lease_abc123')).toBe(false);
  });
});

describe('agent jobs service invariants (unit)', () => {
  test('heartbeatAgentRuntime rejects cross-org runtime_uid collision with 409', async () => {
    const { db } = makeChainMockDb([
      {
        op: 'select',
        result: [{ id: 1, orgId: 'org-other', runtimeUid: 'rt-shared' }],
      },
    ]);
    await expect(
      heartbeatAgentRuntime(db, {
        orgId: 'org-mine',
        runtimeUid: 'rt-shared',
        machineName: 'box-1',
      }),
    ).rejects.toMatchObject({ code: 'runtime_uid_conflict', httpStatus: 409 });
  });

  test('enqueueDraftReplyJob returns reused=true when an active job exists', async () => {
    const now = new Date();
    const { db, remaining } = makeChainMockDb([
      { op: 'select', result: [{ id: 10 }] },
      { op: 'select', result: [{ id: 20 }] },
      { op: 'update', result: [] },
      {
        op: 'select',
        result: [
          {
            id: 99,
            jobUid: 'job_existing',
            orgId: 'org-a',
            siteId: 10,
            kind: 'draft_reply',
            threadId: 20,
            manualOverride: true,
            status: 'queued',
            claimedByRuntimeId: null,
            leaseToken: null,
            leaseExpiresAt: null,
            resultDraftId: null,
            logTail: null,
            errorMessage: null,
            createdAt: now,
            updatedAt: now,
          },
        ],
      },
    ]);
    const res = await enqueueDraftReplyJob(db, { orgId: 'org-a', siteId: 10, threadId: 20 });
    expect(res.reused).toBe(true);
    expect(res.job.job_uid).toBe('job_existing');
    expect(remaining()).toBe(0);

    // Reusing an existing queued auto-job advances triggerMessageId when a newer eligible inbound arrives.
    const { db: bumpDb, remaining: bumpRemaining } = makeChainMockDb([
      { op: 'select', result: [{ id: 10 }] },
      { op: 'select', result: [{ id: 20 }] },
      { op: 'update', result: [] },
      {
        op: 'select',
        result: [
          {
            id: 101,
            jobUid: 'job_queued_auto',
            orgId: 'org-a',
            siteId: 10,
            kind: 'draft_reply',
            threadId: 20,
            triggerMessageId: 501,
            status: 'queued',
            claimedByRuntimeId: null,
            leaseToken: null,
            leaseExpiresAt: null,
            resultDraftId: null,
            logTail: null,
            errorMessage: null,
            createdAt: now,
            updatedAt: now,
          },
        ],
      },
      {
        op: 'update',
        result: [
          {
            id: 101,
            jobUid: 'job_queued_auto',
            orgId: 'org-a',
            siteId: 10,
            kind: 'draft_reply',
            threadId: 20,
            triggerMessageId: 502,
            status: 'queued',
            claimedByRuntimeId: null,
            leaseToken: null,
            leaseExpiresAt: null,
            resultDraftId: null,
            logTail: null,
            errorMessage: null,
            createdAt: now,
            updatedAt: now,
          },
        ],
      },
    ]);
    const bumpedRes = await enqueueDraftReplyJob(bumpDb, {
      orgId: 'org-a',
      siteId: 10,
      threadId: 20,
      allowQueueWhileInFlight: true,
      triggerMessageId: 502,
    });
    expect(bumpedRes.reused).toBe(true);
    expect(bumpedRes.job.job_uid).toBe('job_queued_auto');
    expect(bumpRemaining()).toBe(0);

    // Auto-enqueue for triggerMessageId=502 reuses an already-claimed/completed job for 502 (idempotent).
    const { db: idempotentDb, remaining: idempotentRemaining } = makeChainMockDb([
      { op: 'select', result: [{ id: 10 }] },
      { op: 'select', result: [{ id: 20 }] },
      { op: 'update', result: [] },
      {
        op: 'select',
        result: [
          {
            id: 105,
            jobUid: 'job_claimed_502',
            orgId: 'org-a',
            siteId: 10,
            kind: 'draft_reply',
            threadId: 20,
            triggerMessageId: 502,
            status: 'claimed',
            claimedByRuntimeId: 5,
            leaseToken: 'lease_x',
            leaseExpiresAt: now,
            resultDraftId: null,
            logTail: null,
            errorMessage: null,
            createdAt: now,
            updatedAt: now,
          },
        ],
      },
    ]);
    const idempotentRes = await enqueueDraftReplyJob(idempotentDb, {
      orgId: 'org-a',
      siteId: 10,
      threadId: 20,
      allowQueueWhileInFlight: true,
      triggerMessageId: 502,
    });
    expect(idempotentRes.reused).toBe(true);
    expect(idempotentRes.job.job_uid).toBe('job_claimed_502');
    expect(idempotentRemaining()).toBe(0);

    // Manual enqueue promotes a queued auto-job in place via manualOverride=true while keeping triggerMessageId.
    const capturedPromotePatches: Array<Record<string, unknown>> = [];
    const promoteBase = makeChainMockDb([
      { op: 'select', result: [{ id: 10 }] },
      { op: 'select', result: [{ id: 20 }] },
      { op: 'update', result: [] },
      {
        op: 'select',
        result: [
          {
            id: 106,
            jobUid: 'job_auto_to_manual',
            orgId: 'org-a',
            siteId: 10,
            kind: 'draft_reply',
            threadId: 20,
            triggerMessageId: 502,
            manualOverride: false,
            status: 'queued',
            claimedByRuntimeId: null,
            leaseToken: null,
            leaseExpiresAt: null,
            resultDraftId: null,
            logTail: null,
            errorMessage: null,
            createdAt: now,
            updatedAt: now,
          },
        ],
      },
      {
        op: 'update',
        result: [
          {
            id: 106,
            jobUid: 'job_auto_to_manual',
            orgId: 'org-a',
            siteId: 10,
            kind: 'draft_reply',
            threadId: 20,
            triggerMessageId: 502,
            manualOverride: true,
            status: 'queued',
            claimedByRuntimeId: null,
            leaseToken: null,
            leaseExpiresAt: null,
            resultDraftId: null,
            logTail: null,
            errorMessage: null,
            createdAt: now,
            updatedAt: now,
          },
        ],
      },
    ]);
    const origPromoteUpdate = promoteBase.db.update;
    promoteBase.db.update = () => {
      const chain = origPromoteUpdate();
      const origSet = chain.set;
      chain.set = (patch: Record<string, unknown>) => {
        capturedPromotePatches.push(patch);
        return origSet(patch);
      };
      return chain;
    };
    const promoteRes = await enqueueDraftReplyJob(promoteBase.db, {
      orgId: 'org-a',
      siteId: 10,
      threadId: 20,
    });
    expect(promoteRes.reused).toBe(true);
    expect(promoteRes.job.job_uid).toBe('job_auto_to_manual');
    expect(
      capturedPromotePatches.some((p) => p.manualOverride === true && !('triggerMessageId' in p)),
    ).toBe(true);
    expect(promoteBase.remaining()).toBe(0);
  });

  test('reportAgentJobLog rejects bad or expired lease tokens', async () => {
    const future = new Date(Date.now() + 60_000);
    const past = new Date(Date.now() - 60_000);

    const { db: badLeaseDb } = makeChainMockDb([
      { op: 'select', result: [{ id: 5, orgId: 'org-a', runtimeUid: 'rt-1' }] },
      {
        op: 'select',
        result: [
          {
            id: 7,
            jobUid: 'job_1',
            orgId: 'org-a',
            status: 'claimed',
            claimedByRuntimeId: 5,
            leaseToken: 'lease_expected',
            leaseExpiresAt: future,
          },
        ],
      },
    ]);
    await expect(
      reportAgentJobLog(badLeaseDb, {
        orgId: 'org-a',
        jobUid: 'job_1',
        runtimeUid: 'rt-1',
        leaseToken: 'lease_wrong',
        logTail: 'hello',
      }),
    ).rejects.toMatchObject({ code: 'invalid_job_lease', httpStatus: 403 });

    const { db: expiredDb } = makeChainMockDb([
      { op: 'select', result: [{ id: 5, orgId: 'org-a', runtimeUid: 'rt-1' }] },
      {
        op: 'select',
        result: [
          {
            id: 7,
            jobUid: 'job_1',
            orgId: 'org-a',
            status: 'claimed',
            claimedByRuntimeId: 5,
            leaseToken: 'lease_expected',
            leaseExpiresAt: past,
          },
        ],
      },
    ]);
    await expect(
      reportAgentJobLog(expiredDb, {
        orgId: 'org-a',
        jobUid: 'job_1',
        runtimeUid: 'rt-1',
        leaseToken: 'lease_expected',
        logTail: 'hello',
      }),
    ).rejects.toMatchObject({ code: 'job_lease_expired', httpStatus: 409 });
  });

  test('completeAgentJob writes pending_approval agent_daemon draft with safety flags and rejects replay', async () => {
    const now = new Date();
    const future = new Date(Date.now() + 60_000);
    const { db } = makeChainMockDb([
      { op: 'select', result: [{ id: 5, orgId: 'org-a', runtimeUid: 'rt-1' }] },
      {
        op: 'select',
        result: [
          {
            id: 7,
            jobUid: 'job_1',
            orgId: 'org-a',
            siteId: 10,
            threadId: 20,
            kind: 'draft_reply',
            status: 'claimed',
            claimedByRuntimeId: 5,
            leaseToken: 'lease_secret',
            leaseExpiresAt: future,
            logTail: null,
          },
        ],
      },
      { op: 'select', result: [{ id: 10, domain: 'example.org' }] },
      {
        op: 'select',
        result: [
          {
            id: 20,
            channel: 'email',
            visibility: 'private',
            tgBotId: null,
            tgUsername: null,
          },
        ],
      },
      // resolveSiteForbiddenTerms: siteContextNodes + telegramBots
      { op: 'select', result: [] },
      { op: 'select', result: [] },
      { op: 'select', result: [{ status: 'open', humanTakeoverUntil: null }] },
      { op: 'update', result: [] },
      {
        op: 'insert',
        result: [
          {
            id: 301,
            siteId: 10,
            threadId: 20,
            approvalStatus: 'pending_approval',
            source: 'agent_daemon',
            safetyFlagsJson: ['secret_pattern', 'unallowlisted_external_url'],
          },
        ],
      },
      {
        op: 'update',
        result: [
          {
            id: 7,
            jobUid: 'job_1',
            orgId: 'org-a',
            siteId: 10,
            threadId: 20,
            kind: 'draft_reply',
            status: 'completed',
            claimedByRuntimeId: 5,
            leaseToken: null,
            leaseExpiresAt: null,
            resultDraftId: 301,
            logTail: 'ran ok',
            errorMessage: null,
            createdAt: now,
            updatedAt: now,
          },
        ],
      },
    ]);

    const emitted: Array<{
      type: string;
      orgId: string;
      siteId?: number | null;
      data: Record<string, unknown>;
    }> = [];
    const outcome = await completeAgentJob(
      db,
      {
        orgId: 'org-a',
        jobUid: 'job_1',
        runtimeUid: 'rt-1',
        leaseToken: 'lease_secret',
        bodyText: 'Here is sk-live-secret999 and https://evil.example.net/payload',
        logTail: 'ran ok',
      },
      {
        emitEventFn: async (evt) => {
          emitted.push(evt);
          return null;
        },
      },
    );

    expect(emitted).toHaveLength(1);
    expect(emitted[0]).toMatchObject({
      orgId: 'org-a',
      siteId: 10,
      type: 'inbox.draft.ready',
      data: {
        threadId: 20,
        draftId: 301,
        jobUid: 'job_1',
        channel: 'email',
        visibility: 'private',
        draftPreview: '[Preview withheld due to safety flags — review in Arcops]',
        safetyFlags: ['secret_pattern', 'unallowlisted_external_url'],
      },
    });
    expect(String(emitted[0]?.data.draftPreview ?? '')).not.toContain('sk-live-secret999');

    // Clean draft emits bodyText preview directly when no safety flags tripped.
    const { db: cleanDb } = makeChainMockDb([
      { op: 'select', result: [{ id: 5, orgId: 'org-a', runtimeUid: 'rt-1' }] },
      {
        op: 'select',
        result: [
          {
            id: 8,
            jobUid: 'job_clean',
            orgId: 'org-a',
            siteId: 10,
            threadId: 21,
            kind: 'draft_reply',
            status: 'claimed',
            claimedByRuntimeId: 5,
            leaseToken: 'lease_clean',
            leaseExpiresAt: future,
            logTail: null,
          },
        ],
      },
      { op: 'select', result: [{ id: 10, domain: 'example.org' }] },
      {
        op: 'select',
        result: [
          {
            id: 21,
            channel: 'email',
            visibility: 'private',
            subject: 'Billing inquiry',
            participantEmailsJson: ['alice@example.com'],
            tgBotId: null,
            tgUserId: null,
            tgUsername: null,
          },
        ],
      },
      // resolveSiteForbiddenTerms: siteContextNodes + telegramBots
      { op: 'select', result: [] },
      { op: 'select', result: [] },
      { op: 'select', result: [{ status: 'open', humanTakeoverUntil: null }] },
      { op: 'update', result: [] },
      {
        op: 'insert',
        result: [
          {
            id: 302,
            siteId: 10,
            threadId: 21,
            approvalStatus: 'pending_approval',
            source: 'agent_daemon',
            safetyFlagsJson: [],
          },
        ],
      },
      {
        op: 'update',
        result: [
          {
            id: 8,
            jobUid: 'job_clean',
            orgId: 'org-a',
            siteId: 10,
            threadId: 21,
            kind: 'draft_reply',
            status: 'completed',
            claimedByRuntimeId: 5,
            leaseToken: null,
            leaseExpiresAt: null,
            resultDraftId: 302,
            logTail: null,
            errorMessage: null,
            createdAt: now,
            updatedAt: now,
          },
        ],
      },
    ]);
    const cleanEmitted: Array<{
      type: string;
      orgId: string;
      siteId?: number | null;
      data: Record<string, unknown>;
    }> = [];
    await completeAgentJob(
      cleanDb,
      {
        orgId: 'org-a',
        jobUid: 'job_clean',
        runtimeUid: 'rt-1',
        leaseToken: 'lease_clean',
        bodyText: 'Hi Alice, your account is active and billing looks good.',
      },
      {
        emitEventFn: async (evt) => {
          cleanEmitted.push(evt);
          return null;
        },
      },
    );
    expect(cleanEmitted).toHaveLength(1);
    expect(cleanEmitted[0]).toMatchObject({
      type: 'inbox.draft.ready',
      data: {
        draftId: 302,
        fromEmail: 'alice@example.com',
        draftPreview: 'Hi Alice, your account is active and billing looks good.',
        safetyFlags: [],
      },
    });

    expect(outcome.job.status).toBe('completed');
    expect(outcome.job.result_draft_id).toBe(301);
    expect(outcome.draft?.approval_status).toBe('pending_approval');
    expect(outcome.draft?.source).toBe('agent_daemon');
    expect(outcome.safety?.safetyFlags).toEqual(['secret_pattern', 'unallowlisted_external_url']);

    // Replaying completion against finalized job must reject 409 without creating a second draft.
    const { db: replayDb } = makeChainMockDb([
      { op: 'select', result: [{ id: 5, orgId: 'org-a', runtimeUid: 'rt-1' }] },
      {
        op: 'select',
        result: [
          {
            id: 7,
            jobUid: 'job_1',
            orgId: 'org-a',
            siteId: 10,
            threadId: 20,
            status: 'completed',
            claimedByRuntimeId: 5,
            leaseToken: null,
            leaseExpiresAt: null,
          },
        ],
      },
    ]);
    await expect(
      completeAgentJob(replayDb, {
        orgId: 'org-a',
        jobUid: 'job_1',
        runtimeUid: 'rt-1',
        leaseToken: 'lease_secret',
        bodyText: 'Replay attempt',
      }),
    ).rejects.toBeInstanceOf(AgentJobError);
  });

  test('siteConstraint rejects reportAgentJobLog and completeAgentJob for foreign-site jobs with 403', async () => {
    const future = new Date(Date.now() + 60_000);
    const foreignJobRow = {
      id: 7,
      jobUid: 'job_foreign',
      orgId: 'org-a',
      siteId: 20,
      threadId: 30,
      kind: 'draft_reply',
      status: 'claimed',
      claimedByRuntimeId: 5,
      leaseToken: 'lease_secret',
      leaseExpiresAt: future,
      logTail: null,
    };

    const { db: logDb } = makeChainMockDb([
      { op: 'select', result: [{ id: 5, orgId: 'org-a', runtimeUid: 'rt-1' }] },
      { op: 'select', result: [foreignJobRow] },
    ]);
    await expect(
      reportAgentJobLog(logDb, {
        orgId: 'org-a',
        jobUid: 'job_foreign',
        runtimeUid: 'rt-1',
        leaseToken: 'lease_secret',
        logTail: 'should not persist',
        siteConstraint: 10,
      }),
    ).rejects.toMatchObject({ code: 'site_constraint_violation', httpStatus: 403 });

    const { db: completeDb } = makeChainMockDb([
      { op: 'select', result: [{ id: 5, orgId: 'org-a', runtimeUid: 'rt-1' }] },
      { op: 'select', result: [foreignJobRow] },
    ]);
    await expect(
      completeAgentJob(completeDb, {
        orgId: 'org-a',
        jobUid: 'job_foreign',
        runtimeUid: 'rt-1',
        leaseToken: 'lease_secret',
        siteConstraint: 10,
        bodyText: 'Should not create draft for site 20',
      }),
    ).rejects.toMatchObject({ code: 'site_constraint_violation', httpStatus: 403 });

    const { db: hbForeignDomainDb } = makeChainMockDb([
      { op: 'select', result: [{ domain: 'site-a.example' }] },
    ]);
    await expect(
      heartbeatAgentRuntime(hbForeignDomainDb, {
        orgId: 'org-a',
        siteConstraint: 10,
        runtimeUid: 'rt-site-b',
        machineName: 'box-b',
        capabilities: ['fix_issue'],
        boundDomains: ['site-b.example'],
      }),
    ).rejects.toMatchObject({ code: 'site_constraint_violation', httpStatus: 403 });

    const { db: hbForeignRuntimeDb } = makeChainMockDb([
      { op: 'select', result: [{ domain: 'site-a.example' }] },
      {
        op: 'select',
        result: [
          {
            id: 9,
            orgId: 'org-a',
            siteId: null,
            runtimeUid: 'rt-shared',
            boundDomainsJson: [],
          },
        ],
      },
    ]);
    await expect(
      heartbeatAgentRuntime(hbForeignRuntimeDb, {
        orgId: 'org-a',
        siteConstraint: 10,
        runtimeUid: 'rt-shared',
        machineName: 'box-shared',
        capabilities: ['draft_reply'],
        status: 'offline',
      }),
    ).rejects.toMatchObject({ code: 'site_constraint_violation', httpStatus: 403 });

    const { db: concurrentBumpMissedDb, remaining: concurrentBumpRemaining } = makeChainMockDb([
      { op: 'select', result: [{ id: 10, orgId: 'org-a' }] },
      { op: 'select', result: [{ id: 20, siteId: 10, status: 'open' }] },
      { op: 'update', result: [] }, // expire stale leases
      {
        op: 'select',
        result: [
          {
            id: 77,
            jobUid: 'job_claimed_midflight',
            orgId: 'org-a',
            siteId: 10,
            threadId: 20,
            triggerMessageId: 100,
            manualOverride: false,
            kind: 'draft_reply',
            status: 'queued',
            createdAt: new Date(),
            updatedAt: new Date(),
          },
        ],
      },
      { op: 'update', result: [] }, // queued update returns 0 rows because claim won race
      {
        op: 'insert',
        result: [
          {
            id: 78,
            jobUid: 'job_followup',
            orgId: 'org-a',
            siteId: 10,
            threadId: 20,
            triggerMessageId: 101,
            manualOverride: false,
            kind: 'draft_reply',
            status: 'queued',
            createdAt: new Date(),
            updatedAt: new Date(),
          },
        ],
      },
    ]);
    const followupOut = await enqueueDraftReplyJob(concurrentBumpMissedDb, {
      orgId: 'org-a',
      siteId: 10,
      threadId: 20,
      triggerMessageId: 101,
    });
    expect(followupOut.reused).toBe(false);
    expect(followupOut.job.job_uid).toBe('job_followup');
    expect(concurrentBumpRemaining()).toBe(0);
  });

  test('isAutoDraftEnabledByPolicy only returns true when auto_draft_on_inbound === true', () => {
    expect(isAutoDraftEnabledByPolicy(null)).toBe(false);
    expect(isAutoDraftEnabledByPolicy([])).toBe(false);
    expect(isAutoDraftEnabledByPolicy({ inbox_triage: true })).toBe(false);
    expect(isAutoDraftEnabledByPolicy({ auto_draft_on_inbound: 'true' })).toBe(false);
    expect(isAutoDraftEnabledByPolicy({ auto_draft_on_inbound: false })).toBe(false);
    expect(isAutoDraftEnabledByPolicy({ auto_draft_on_inbound: true })).toBe(true);
  });

  test('maybeAutoEnqueueDraftReplyJob gates on policy, thread eligibility, human takeover, and online runtime', async () => {
    const { db: disabledDb } = makeChainMockDb([
      { op: 'select', result: [{ id: 10, orgId: 'org-a' }] },
      { op: 'select', result: [{ enabledWorkflowsJson: { inbox_triage: false } }] },
    ]);
    expect(await maybeAutoEnqueueDraftReplyJob(disabledDb, { siteId: 10, threadId: 20 })).toEqual({
      enqueued: false,
      reason: 'disabled',
    });

    const { db: takeoverDb } = makeChainMockDb([
      { op: 'select', result: [{ id: 10, orgId: 'org-a' }] },
      { op: 'select', result: [{ enabledWorkflowsJson: { auto_draft_on_inbound: true } }] },
      {
        op: 'select',
        result: [{ id: 20, status: 'open', humanTakeoverUntil: new Date(Date.now() + 60_000) }],
      },
    ]);
    expect(await maybeAutoEnqueueDraftReplyJob(takeoverDb, { siteId: 10, threadId: 20 })).toEqual({
      enqueued: false,
      reason: 'thread_ineligible',
    });

    const { db: offlineDb } = makeChainMockDb([
      { op: 'select', result: [{ id: 10, orgId: 'org-a' }] },
      { op: 'select', result: [{ enabledWorkflowsJson: { auto_draft_on_inbound: true } }] },
      { op: 'select', result: [{ id: 20, status: 'open', humanTakeoverUntil: null }] },
      { op: 'select', result: [] },
    ]);
    expect(await maybeAutoEnqueueDraftReplyJob(offlineDb, { siteId: 10, threadId: 20 })).toEqual({
      enqueued: false,
      reason: 'no_online_runtime',
    });

    const now = new Date();
    const { db: enqueuedDb } = makeChainMockDb([
      { op: 'select', result: [{ id: 10, orgId: 'org-a' }] },
      { op: 'select', result: [{ enabledWorkflowsJson: { auto_draft_on_inbound: true } }] },
      { op: 'select', result: [{ id: 20, status: 'open', humanTakeoverUntil: null }] },
      { op: 'select', result: [{ id: 5 }] },
      // Inside enqueueDraftReplyJob:
      { op: 'select', result: [{ id: 10 }] },
      { op: 'select', result: [{ id: 20 }] },
      { op: 'update', result: [] },
      { op: 'select', result: [] },
      {
        op: 'insert',
        result: [
          {
            id: 99,
            jobUid: 'job_auto_1',
            orgId: 'org-a',
            siteId: 10,
            threadId: 20,
            kind: 'draft_reply',
            status: 'queued',
            claimedByRuntimeId: null,
            resultDraftId: null,
            logTail: null,
            errorMessage: null,
            leaseExpiresAt: null,
            createdAt: now,
            updatedAt: now,
          },
        ],
      },
    ]);
    const queued = await maybeAutoEnqueueDraftReplyJob(enqueuedDb, { siteId: 10, threadId: 20 });
    expect(queued.enqueued).toBe(true);
    expect(queued.reason).toBe('enqueued');
    expect(queued.job?.job_uid).toBe('job_auto_1');

    // Follow-up inbound message arriving while an earlier job is claimed/running
    // must enqueue a fresh queued job (dedup only against queued, not claimed/running).
    const { db: inFlightFollowUpDb, remaining: inFlightRemaining } = makeChainMockDb([
      { op: 'select', result: [{ id: 10, orgId: 'org-a' }] },
      { op: 'select', result: [{ enabledWorkflowsJson: { auto_draft_on_inbound: true } }] },
      { op: 'select', result: [{ id: 20, status: 'open', humanTakeoverUntil: null }] },
      { op: 'select', result: [{ id: 5 }] },
      { op: 'select', result: [{ id: 10 }] },
      { op: 'select', result: [{ id: 20 }] },
      { op: 'update', result: [] },
      { op: 'select', result: [] }, // no queued job exists (the claimed job is ignored)
      {
        op: 'insert',
        result: [
          {
            id: 100,
            jobUid: 'job_followup_1',
            orgId: 'org-a',
            siteId: 10,
            threadId: 20,
            kind: 'draft_reply',
            status: 'queued',
            claimedByRuntimeId: null,
            resultDraftId: null,
            logTail: null,
            errorMessage: null,
            leaseExpiresAt: null,
            createdAt: now,
            updatedAt: now,
          },
        ],
      },
    ]);
    const followUp = await maybeAutoEnqueueDraftReplyJob(inFlightFollowUpDb, {
      siteId: 10,
      threadId: 20,
    });
    expect(followUp.enqueued).toBe(true);
    expect(followUp.reason).toBe('enqueued');
    expect(followUp.job?.job_uid).toBe('job_followup_1');
    expect(inFlightRemaining()).toBe(0);

    // Concurrent thread close/spam detected inside FOR UPDATE tx returns thread_ineligible without inserting.
    const { db: racedRetireDb, remaining: racedRetireRemaining } = makeChainMockDb([
      { op: 'select', result: [{ id: 10, orgId: 'org-a' }] },
      { op: 'select', result: [{ enabledWorkflowsJson: { auto_draft_on_inbound: true } }] },
      { op: 'select', result: [{ id: 20, status: 'open', humanTakeoverUntil: null }] },
      { op: 'select', result: [{ id: 5 }] },
      // Inside enqueueDraftReplyJob -> site select -> FOR UPDATE locked thread select (now closed!):
      { op: 'select', result: [{ id: 10 }] },
      { op: 'select', result: [{ id: 20, status: 'closed', humanTakeoverUntil: null }] },
    ]);
    expect(
      await maybeAutoEnqueueDraftReplyJob(racedRetireDb, {
        siteId: 10,
        threadId: 20,
        triggerMessageId: 505,
      }),
    ).toEqual({
      enqueued: false,
      reason: 'thread_ineligible',
    });
    expect(racedRetireRemaining()).toBe(0);

    // claimNextAgentJob includes a NOT EXISTS active-lease guard so queued follow-ups wait.
    let capturedClaimSql = '';
    const claimGuardDb: any = {
      select: () => ({
        from: () => ({
          where: () => ({
            limit: async () => [{ id: 5, orgId: 'org-a', runtimeUid: 'rt-1' }],
          }),
        }),
      }),
      update: () => ({
        set: () => ({
          where: () => Object.assign(Promise.resolve([]), { returning: async () => [{ id: 5 }] }),
        }),
      }),
      transaction: async (fn: (tx: any) => Promise<any>) =>
        fn({
          execute: async (query: any) => {
            const flattenChunks = (node: any): string => {
              if (!node) return '';
              if (Array.isArray(node.value)) return node.value.join('');
              if (Array.isArray(node.queryChunks)) {
                return node.queryChunks.map((part: any) => flattenChunks(part)).join(' ');
              }
              return '';
            };
            capturedClaimSql = flattenChunks(query);
            return [];
          },
        }),
    };
    expect(
      await claimNextAgentJob(claimGuardDb, { orgId: 'org-a', runtimeUid: 'rt-1' }),
    ).toBeNull();
    expect(capturedClaimSql).toContain('LEFT JOIN inbox_threads AS t');
    expect(capturedClaimSql).toContain('j.trigger_message_id');
    expect(capturedClaimSql).toContain('NOT EXISTS');
    expect(capturedClaimSql).toContain("active_job.status IN ('claimed', 'running')");
    expect(capturedClaimSql).toContain('FOR UPDATE OF j SKIP LOCKED');

    // claimNextAgentJob cancels auto-jobs whose trigger_message_id became suppressed instead of claiming.
    const cancelPatches: Array<Record<string, unknown>> = [];
    const cancelSuppressedDb: any = {
      select: () => ({
        from: () => ({
          where: () => ({
            limit: async () => [{ id: 5, orgId: 'org-a', runtimeUid: 'rt-1' }],
          }),
        }),
      }),
      update: () => ({
        set: (patch: Record<string, unknown>) => ({
          where: () => {
            cancelPatches.push(patch);
            return Object.assign(Promise.resolve([]), { returning: async () => [{ id: 5 }] });
          },
        }),
      }),
      transaction: async (fn: (tx: any) => Promise<any>) =>
        fn({
          execute: async () => [{ id: 88, site_id: 10, thread_id: 20, trigger_message_id: 502 }],
          select: () => ({
            from: () => ({
              where: () => ({
                limit: async () => [
                  {
                    id: 502,
                    direction: 'inbound',
                    channelMetaJson: {
                      email_shield: { classification: 'auto_reply', suppress_auto_draft: true },
                    },
                  },
                ],
              }),
            }),
          }),
          update: () => ({
            set: (patch: Record<string, unknown>) => ({
              where: async () => {
                cancelPatches.push(patch);
                return [];
              },
            }),
          }),
        }),
    };
    expect(
      await claimNextAgentJob(cancelSuppressedDb, { orgId: 'org-a', runtimeUid: 'rt-1' }),
    ).toBeNull();
    expect(
      cancelPatches.some(
        (p) => p.status === 'canceled' && p.errorMessage === 'trigger_message_ineligible',
      ),
    ).toBe(true);

    // claimNextAgentJob persists covered snapshotMessageId into coveredMessageId (never mutating triggerMessageId)
    // and bounds rawMessages by coveredMessageId for manual jobs too.
    const manualClaimUpdates: Array<Record<string, unknown>> = [];
    let capturedRawMessagesWhere: unknown = null;
    const manualClaimDb: any = {
      select: (cols?: Record<string, unknown>) => ({
        from: () => ({
          where: () => ({
            limit: async () => {
              if (cols && 'domain' in cols) {
                return [{ id: 10, name: 'Example', domain: 'example.org' }];
              }
              return [{ id: 5, orgId: 'org-a', runtimeUid: 'rt-1' }];
            },
          }),
        }),
      }),
      update: () => ({
        set: () => ({
          where: () => Object.assign(Promise.resolve([]), { returning: async () => [{ id: 5 }] }),
        }),
      }),
      transaction: async (fn: (tx: any) => Promise<any>) =>
        fn({
          execute: async () => [
            { id: 91, site_id: 10, thread_id: 20, trigger_message_id: null, manual_override: true },
          ],
          select: () => ({
            from: () => ({
              where: () => ({
                orderBy: () => ({
                  limit: async () => [{ id: 502 }],
                }),
              }),
            }),
          }),
          update: () => ({
            set: (patch: Record<string, unknown>) => ({
              where: () => ({
                returning: async () => {
                  manualClaimUpdates.push(patch);
                  return [
                    {
                      id: 91,
                      jobUid: 'job_manual_502',
                      orgId: 'org-a',
                      siteId: 10,
                      threadId: 20,
                      triggerMessageId: null,
                      coveredMessageId: 502,
                      manualOverride: true,
                      kind: 'draft_reply',
                      status: 'claimed',
                      claimedByRuntimeId: 5,
                      leaseToken: String(patch.leaseToken ?? ''),
                      leaseExpiresAt: patch.leaseExpiresAt,
                      resultDraftId: null,
                      logTail: null,
                      errorMessage: null,
                      createdAt: new Date(),
                      updatedAt: new Date(),
                    },
                  ];
                },
              }),
            }),
          }),
        }),
    };
    const origManualClaimSelect = manualClaimDb.select;
    manualClaimDb.select = (cols?: Record<string, unknown>) => {
      if (cols && 'bodyText' in cols) {
        return {
          from: () => ({
            where: (whereClause: unknown) => {
              capturedRawMessagesWhere = whereClause;
              return {
                orderBy: () => ({
                  limit: async () => [],
                }),
              };
            },
          }),
        };
      }
      if (cols && 'tgUserId' in cols) {
        // Not triggered because full row select uses undefined cols
      }
      const chain = origManualClaimSelect(cols);
      return {
        from: (tbl: unknown) => {
          void chain.from();
          const whereBranch = {
            where: () => ({
              limit: async () => {
                if (cols && 'id' in cols && 'domain' in cols) {
                  return [{ id: 10, name: 'Example', domain: 'example.org', logoUrl: null }];
                }
                if (
                  !cols &&
                  String((tbl as any)?.[Symbol.for('drizzle:Name')] ?? '').includes('threads')
                ) {
                  return [
                    {
                      id: 20,
                      siteId: 10,
                      channel: 'email',
                      visibility: 'private',
                      subject: 'Help',
                      participantEmailsJson: ['user@example.com'],
                      tgBotId: null,
                      tgUserId: null,
                      tgUsername: null,
                    },
                  ];
                }
                if (cols && 'title' in cols) return [];
                if (cols && 'frontmatterJson' in cols) return [];
                if (cols && 'status' in cols && 'runtimeUid' in cols) return [];
                return [{ id: 5, orgId: 'org-a', runtimeUid: 'rt-1' }];
              },
              orderBy: () => ({
                limit: async () => [],
              }),
            }),
          };
          return {
            ...whereBranch,
            leftJoin: () => whereBranch,
          };
        },
      };
    };
    expect(manualClaimUpdates).toEqual([]);
    // Exercise transactional claim path directly up to thread/facts enrichment;
    // catch if mocked optional enrichment returns null and verify the claimed update patch.
    await claimNextAgentJob(manualClaimDb, { orgId: 'org-a', runtimeUid: 'rt-1' }).catch(() => {});
    expect(manualClaimUpdates[0]?.coveredMessageId).toBe(502);
    expect('triggerMessageId' in (manualClaimUpdates[0] ?? {})).toBe(false);
    const rawWhereQuery = new PgDialect().sqlToQuery(capturedRawMessagesWhere as SQL);
    expect(rawWhereQuery.sql).toContain('<=');
    expect(rawWhereQuery.params).toContain(502);

    // completeAgentJob (draft path) cancels an auto-triggered job if its thread/trigger became ineligible,
    // while pre-upgrade legacy manual jobs (triggerMessageId=null, manualOverride=false, coveredMessageId=502)
    // retain independent completion semantics without trigger_message_ineligible.
    const { db: canceledDraftDb, remaining: canceledDraftRemaining } = makeChainMockDb([
      { op: 'select', result: [{ id: 5, orgId: 'org-a', runtimeUid: 'rt-1' }] },
      {
        op: 'select',
        result: [
          {
            id: 19,
            jobUid: 'job_auto_suppressed',
            orgId: 'org-a',
            siteId: 10,
            threadId: 20,
            triggerMessageId: 502,
            kind: 'draft_reply',
            status: 'claimed',
            claimedByRuntimeId: 5,
            leaseToken: 'lease_auto_1',
            leaseExpiresAt: new Date(Date.now() + 60_000),
            logTail: null,
          },
        ],
      },
      { op: 'select', result: [{ id: 10, domain: 'example.org' }] },
      {
        op: 'select',
        result: [
          {
            id: 20,
            channel: 'email',
            visibility: 'private',
            subject: 'Support',
            participantEmailsJson: ['user@example.com'],
            tgBotId: null,
            tgUserId: null,
            tgUsername: null,
          },
        ],
      },
      // resolveSiteForbiddenTerms: siteContextNodes + telegramBots
      { op: 'select', result: [] },
      { op: 'select', result: [] },
      // inside tx: lock thread -> fetch trigger message (suppressed!) -> cancel job
      { op: 'select', result: [{ status: 'open', humanTakeoverUntil: null }] },
      {
        op: 'select',
        result: [
          {
            id: 502,
            direction: 'inbound',
            channelMetaJson: {
              email_shield: { classification: 'auto_reply', suppress_auto_draft: true },
            },
          },
        ],
      },
      { op: 'update', result: [] },
    ]);
    await expect(
      completeAgentJob(canceledDraftDb, {
        orgId: 'org-a',
        jobUid: 'job_auto_suppressed',
        runtimeUid: 'rt-1',
        leaseToken: 'lease_auto_1',
        bodyText: 'Should be canceled instead of drafting for an auto-reply.',
      }),
    ).rejects.toMatchObject({ code: 'trigger_message_ineligible', httpStatus: 409 });
    expect(canceledDraftRemaining()).toBe(0);

    // Pre-upgrade legacy manual job (triggerMessageId=null, manualOverride=false, coveredMessageId=502)
    // completes cleanly on a Waiting thread without hitting trigger_message_ineligible.
    const legacyNow = new Date();
    const { db: legacyManualDb, remaining: legacyManualRemaining } = makeChainMockDb([
      { op: 'select', result: [{ id: 5, orgId: 'org-a', runtimeUid: 'rt-1' }] },
      {
        op: 'select',
        result: [
          {
            id: 21,
            jobUid: 'job_legacy_manual',
            orgId: 'org-a',
            siteId: 10,
            threadId: 20,
            triggerMessageId: null,
            coveredMessageId: 502,
            manualOverride: false,
            kind: 'draft_reply',
            status: 'claimed',
            claimedByRuntimeId: 5,
            leaseToken: 'lease_legacy_manual',
            leaseExpiresAt: new Date(Date.now() + 60_000),
            logTail: null,
          },
        ],
      },
      { op: 'select', result: [{ id: 10, domain: 'example.org' }] },
      {
        op: 'select',
        result: [
          {
            id: 20,
            channel: 'email',
            visibility: 'private',
            subject: 'Waiting follow-up',
            participantEmailsJson: ['user@example.com'],
            tgBotId: null,
            tgUserId: null,
            tgUsername: null,
          },
        ],
      },
      // resolveSiteForbiddenTerms: siteContextNodes + telegramBots
      { op: 'select', result: [] },
      { op: 'select', result: [] },
      { op: 'select', result: [{ status: 'open', humanTakeoverUntil: null }] },
      { op: 'update', result: [] },
      {
        op: 'insert',
        result: [
          {
            id: 309,
            siteId: 10,
            threadId: 20,
            approvalStatus: 'pending_approval',
            source: 'agent_daemon',
            safetyFlagsJson: [],
          },
        ],
      },
      {
        op: 'update',
        result: [
          {
            id: 21,
            jobUid: 'job_legacy_manual',
            orgId: 'org-a',
            siteId: 10,
            threadId: 20,
            triggerMessageId: null,
            coveredMessageId: 502,
            manualOverride: false,
            kind: 'draft_reply',
            status: 'completed',
            claimedByRuntimeId: 5,
            leaseToken: null,
            leaseExpiresAt: null,
            resultDraftId: 309,
            logTail: null,
            errorMessage: null,
            createdAt: legacyNow,
            updatedAt: legacyNow,
          },
        ],
      },
    ]);
    const legacyOutcome = await completeAgentJob(
      legacyManualDb,
      {
        orgId: 'org-a',
        jobUid: 'job_legacy_manual',
        runtimeUid: 'rt-1',
        leaseToken: 'lease_legacy_manual',
        bodyText: 'Follow-up draft on waiting thread.',
      },
      { emitEventFn: async () => null },
    );
    expect(legacyOutcome.job.status).toBe('completed');
    expect(legacyOutcome.draft?.id).toBe(309);
    expect(legacyManualRemaining()).toBe(0);
  });

  test('completeAgentJob verdict=classify_noise classifies cold outreach without draft or event and logs audit', async () => {
    const now = new Date();
    const future = new Date(Date.now() + 60_000);
    const boundNoiseLease = `lease_${'b'.repeat(48)}m501`;
    const { db, remaining } = makeChainMockDb([
      { op: 'select', result: [{ id: 5, orgId: 'org-a', runtimeUid: 'rt-1' }] },
      {
        op: 'select',
        result: [
          {
            id: 11,
            jobUid: 'job_noise_1',
            orgId: 'org-a',
            siteId: 10,
            threadId: 25,
            kind: 'draft_reply',
            status: 'claimed',
            claimedByRuntimeId: 5,
            leaseToken: boundNoiseLease,
            leaseExpiresAt: future,
            logTail: null,
          },
        ],
      },
      { op: 'select', result: [{ id: 10, domain: 'example.org' }] },
      {
        op: 'select',
        result: [
          {
            id: 25,
            channel: 'email',
            participantEmailsJson: ['pitch@cold-agency.io', 'support@example.org'],
          },
        ],
      },
      {
        op: 'select',
        result: [{ id: 501, direction: 'inbound', fromEmail: 'pitch@cold-agency.io' }],
      },
      // isKnownSiteCustomerEmail: stripeCustomers -> [], productUsers -> []
      { op: 'select', result: [] },
      { op: 'select', result: [] },
      { op: 'update', result: [] }, // retireInboxThreadInTx -> update inboxThreads
      { op: 'update', result: [] }, // retireInboxThreadInTx -> retire unsent inboxDrafts
      { op: 'update', result: [] }, // retireInboxThreadInTx -> cancel queued auto-jobs
      {
        op: 'update',
        result: [
          {
            id: 11,
            jobUid: 'job_noise_1',
            orgId: 'org-a',
            siteId: 10,
            threadId: 25,
            kind: 'draft_reply',
            status: 'completed',
            claimedByRuntimeId: 5,
            leaseToken: null,
            leaseExpiresAt: null,
            resultDraftId: null,
            logTail: 'classified cold pitch',
            errorMessage: null,
            createdAt: now,
            updatedAt: now,
          },
        ],
      },
      { op: 'select', result: [{ n: 0 }] }, // unreadCount for SSE thread_updated publish
    ]);

    const busEvents: InboxEvent[] = [];
    const unsubscribe = subscribe(10, (evt) => busEvents.push(evt));
    const emitted: Array<{ type: string }> = [];
    const auditEntries: Array<{ action: string; metadata: unknown }> = [];
    const route = createCompleteAgentJobHandler({
      db,
      resolveOrg: async () => 'org-a',
      logAuditFn: async (entry: any) => {
        auditEntries.push({ action: entry.action, metadata: entry.metadata });
      },
    });
    const { res, out } = makeMockRes();
    try {
      await route(
        {
          method: 'POST',
          query: { jobUid: 'job_noise_1' },
          params: { jobUid: 'job_noise_1' },
          body: {
            runtime_uid: 'rt-1',
            lease_token: boundNoiseLease,
            verdict: 'classify_noise',
            classification: 'marketing',
            classification_reason: 'Cold SEO agency outreach pitch',
            log_tail: 'classified cold pitch',
          },
        },
        res,
      );
    } finally {
      unsubscribe();
    }

    expect(out.statusCode).toBe(200);
    expect(busEvents).toEqual([
      { type: 'thread_updated', siteId: 10, threadId: 25, unreadCount: 0 },
    ]);
    expect(out.body).toMatchObject({
      job: {
        job_uid: 'job_noise_1',
        status: 'completed',
        result_draft_id: null,
      },
      draft: null,
      safety: null,
      classification: 'marketing',
      classification_reason: 'Cold SEO agency outreach pitch',
    });
    expect(emitted).toHaveLength(0);
    expect(auditEntries).toEqual([
      {
        action: 'agent_job.classified_noise',
        metadata: {
          kind: 'draft_reply',
          thread_id: 25,
          issue_id: null,
          runtime_uid: 'rt-1',
          result_draft_id: null,
          result_pr_url: null,
          safety_flags: [],
          classification: 'marketing',
          classification_reason: 'Cold SEO agency outreach pitch',
        },
      },
    ]);
    expect(remaining()).toBe(0);
  });

  test('completeAgentJob verdict=classify_noise enforces anti-prompt-injection guards', async () => {
    const future = new Date(Date.now() + 60_000);
    const guardLease = `lease_${'c'.repeat(48)}m1`;
    const activeJob = {
      id: 12,
      jobUid: 'job_guard',
      orgId: 'org-a',
      siteId: 10,
      threadId: 26,
      kind: 'draft_reply',
      status: 'claimed',
      claimedByRuntimeId: 5,
      leaseToken: guardLease,
      leaseExpiresAt: future,
      logTail: null,
    };

    // 1. Missing classification -> 422 classification_required
    const { db: missingClassDb } = makeChainMockDb([
      { op: 'select', result: [{ id: 5, orgId: 'org-a', runtimeUid: 'rt-1' }] },
      { op: 'select', result: [activeJob] },
    ]);
    await expect(
      completeAgentJob(missingClassDb, {
        orgId: 'org-a',
        jobUid: 'job_guard',
        runtimeUid: 'rt-1',
        leaseToken: guardLease,
        verdict: 'classify_noise',
      }),
    ).rejects.toMatchObject({ code: 'classification_required', httpStatus: 422 });

    // 2. Active thread with outbound reply -> 422 noise_classification_not_allowed
    const outboundGuardLease = `lease_${'d'.repeat(48)}m2`;
    const { db: outboundDb } = makeChainMockDb([
      { op: 'select', result: [{ id: 5, orgId: 'org-a', runtimeUid: 'rt-1' }] },
      { op: 'select', result: [{ ...activeJob, leaseToken: outboundGuardLease }] },
      { op: 'select', result: [{ id: 10, domain: 'example.org' }] },
      {
        op: 'select',
        result: [{ id: 26, channel: 'email', participantEmailsJson: ['user@stranger.test'] }],
      },
      {
        op: 'select',
        result: [
          { id: 2, direction: 'outbound', fromEmail: 'support@example.org' },
          { id: 1, direction: 'inbound', fromEmail: 'user@stranger.test' },
        ],
      },
    ]);
    await expect(
      completeAgentJob(outboundDb, {
        orgId: 'org-a',
        jobUid: 'job_guard',
        runtimeUid: 'rt-1',
        leaseToken: outboundGuardLease,
        verdict: 'classify_noise',
        classification: 'spam',
      }),
    ).rejects.toMatchObject({ code: 'noise_classification_not_allowed', httpStatus: 422 });

    // 3. Known customer (stripe_customers / product_users hit) -> 422 noise_classification_not_allowed
    const { db: customerDb } = makeChainMockDb([
      { op: 'select', result: [{ id: 5, orgId: 'org-a', runtimeUid: 'rt-1' }] },
      { op: 'select', result: [activeJob] },
      { op: 'select', result: [{ id: 10, domain: 'example.org' }] },
      {
        op: 'select',
        result: [
          {
            id: 26,
            channel: 'email',
            participantEmailsJson: ['paying@customer.test', 'support@example.org'],
          },
        ],
      },
      {
        op: 'select',
        result: [{ id: 1, direction: 'inbound', fromEmail: 'paying@customer.test' }],
      },
      { op: 'select', result: [{ id: 99 }] }, // stripeCustomers hit!
    ]);
    await expect(
      completeAgentJob(customerDb, {
        orgId: 'org-a',
        jobUid: 'job_guard',
        runtimeUid: 'rt-1',
        leaseToken: guardLease,
        verdict: 'classify_noise',
        classification: 'spam',
      }),
    ).rejects.toMatchObject({ code: 'noise_classification_not_allowed', httpStatus: 422 });

    // 4. Protected sender (e.g. stripe.com) -> 422 noise_classification_not_allowed
    const { db: protectedDb } = makeChainMockDb([
      { op: 'select', result: [{ id: 5, orgId: 'org-a', runtimeUid: 'rt-1' }] },
      { op: 'select', result: [activeJob] },
      { op: 'select', result: [{ id: 10, domain: 'example.org' }] },
      {
        op: 'select',
        result: [
          {
            id: 26,
            channel: 'email',
            participantEmailsJson: ['alerts@stripe.com', 'support@example.org'],
          },
        ],
      },
      {
        op: 'select',
        result: [{ id: 1, direction: 'inbound', fromEmail: 'alerts@stripe.com' }],
      },
    ]);
    await expect(
      completeAgentJob(protectedDb, {
        orgId: 'org-a',
        jobUid: 'job_guard',
        runtimeUid: 'rt-1',
        leaseToken: guardLease,
        verdict: 'classify_noise',
        classification: 'phishing',
      }),
    ).rejects.toMatchObject({ code: 'noise_classification_not_allowed', httpStatus: 422 });

    // 5. Stale lease snapshot when latest message is a suppressed OOF auto-reply ->
    // fails stale job, skips maybeAutoEnqueueDraftReplyJob, and throws 409 thread_updated_since_claim.
    const boundLease = `lease_${'a'.repeat(48)}m501`;
    const { db: staleAutoReplyDb, remaining: staleAutoReplyRemaining } = makeChainMockDb([
      { op: 'select', result: [{ id: 5, orgId: 'org-a', runtimeUid: 'rt-1' }] },
      {
        op: 'select',
        result: [{ ...activeJob, leaseToken: boundLease }],
      },
      { op: 'select', result: [{ id: 10, domain: 'example.org' }] },
      {
        op: 'select',
        result: [
          {
            id: 26,
            channel: 'email',
            status: 'open',
            humanTakeoverUntil: null,
            participantEmailsJson: ['user@stranger.test', 'support@example.org'],
          },
        ],
      },
      {
        op: 'select',
        result: [
          {
            id: 502,
            direction: 'inbound',
            fromEmail: 'user@stranger.test',
            channelMetaJson: {
              email_shield: { classification: 'auto_reply', suppress_auto_draft: true },
            },
          },
          { id: 501, direction: 'inbound', fromEmail: 'user@stranger.test', channelMetaJson: null },
        ],
      },
      { op: 'update', result: [] }, // marks stale job failed (no re-enqueue attempted!)
    ]);
    await expect(
      completeAgentJob(staleAutoReplyDb, {
        orgId: 'org-a',
        jobUid: 'job_guard',
        runtimeUid: 'rt-1',
        leaseToken: boundLease,
        verdict: 'classify_noise',
        classification: 'spam',
      }),
    ).rejects.toMatchObject({ code: 'thread_updated_since_claim', httpStatus: 409 });
    expect(staleAutoReplyRemaining()).toBe(0);

    // 5b. Stale lease snapshot on an eligible follow-up delegates through maybeAutoEnqueueDraftReplyJob
    // (respecting policy auto_draft_on_inbound=false without inserting).
    const { db: stalePolicyOffDb, remaining: stalePolicyOffRemaining } = makeChainMockDb([
      { op: 'select', result: [{ id: 5, orgId: 'org-a', runtimeUid: 'rt-1' }] },
      { op: 'select', result: [{ ...activeJob, leaseToken: boundLease }] },
      { op: 'select', result: [{ id: 10, domain: 'example.org' }] },
      {
        op: 'select',
        result: [
          {
            id: 26,
            channel: 'email',
            status: 'open',
            humanTakeoverUntil: null,
            participantEmailsJson: ['user@stranger.test', 'support@example.org'],
          },
        ],
      },
      {
        op: 'select',
        result: [
          {
            id: 502,
            direction: 'inbound',
            fromEmail: 'user@stranger.test',
            channelMetaJson: {
              email_shield: { classification: 'support', suppress_auto_draft: false },
            },
          },
          { id: 501, direction: 'inbound', fromEmail: 'user@stranger.test', channelMetaJson: null },
        ],
      },
      { op: 'update', result: [] }, // marks stale job failed
      // maybeAutoEnqueueDraftReplyJob: site -> policy (disabled!)
      { op: 'select', result: [{ id: 10, orgId: 'org-a' }] },
      { op: 'select', result: [{ enabledWorkflowsJson: { auto_draft_on_inbound: false } }] },
    ]);
    await expect(
      completeAgentJob(stalePolicyOffDb, {
        orgId: 'org-a',
        jobUid: 'job_guard',
        runtimeUid: 'rt-1',
        leaseToken: boundLease,
        verdict: 'classify_noise',
        classification: 'spam',
      }),
    ).rejects.toMatchObject({ code: 'thread_updated_since_claim', httpStatus: 409 });
    expect(stalePolicyOffRemaining()).toBe(0);

    // 5c. Stale lease snapshot with m1 -> m2 (eligible) -> m3 (suppressed OOF) re-enqueues targeting m2, NOT m3.
    let capturedRequeueInsert: Record<string, unknown> | null = null;
    const staleEligibleBase = makeChainMockDb([
      { op: 'select', result: [{ id: 5, orgId: 'org-a', runtimeUid: 'rt-1' }] },
      { op: 'select', result: [{ ...activeJob, leaseToken: boundLease }] },
      { op: 'select', result: [{ id: 10, domain: 'example.org' }] },
      {
        op: 'select',
        result: [
          {
            id: 26,
            channel: 'email',
            status: 'open',
            humanTakeoverUntil: null,
            participantEmailsJson: ['user@stranger.test', 'support@example.org'],
          },
        ],
      },
      {
        op: 'select',
        result: [
          {
            id: 503,
            direction: 'inbound',
            fromEmail: 'user@stranger.test',
            channelMetaJson: {
              email_shield: { classification: 'auto_reply', suppress_auto_draft: true },
            },
          },
          {
            id: 502,
            direction: 'inbound',
            fromEmail: 'user@stranger.test',
            channelMetaJson: {
              email_shield: { classification: 'support', suppress_auto_draft: false },
            },
          },
          { id: 501, direction: 'inbound', fromEmail: 'user@stranger.test', channelMetaJson: null },
        ],
      },
      { op: 'update', result: [] }, // marks stale job failed
      // maybeAutoEnqueueDraftReplyJob + enqueueDraftReplyJob:
      { op: 'select', result: [{ id: 10, orgId: 'org-a' }] },
      { op: 'select', result: [{ enabledWorkflowsJson: { auto_draft_on_inbound: true } }] },
      { op: 'select', result: [{ id: 26, status: 'open', humanTakeoverUntil: null }] },
      { op: 'select', result: [{ id: 5 }] },
      { op: 'select', result: [{ id: 10 }] },
      { op: 'select', result: [{ id: 26 }] },
      { op: 'update', result: [] },
      { op: 'select', result: [] },
      {
        op: 'insert',
        result: [
          {
            id: 102,
            jobUid: 'job_requeued',
            orgId: 'org-a',
            siteId: 10,
            threadId: 26,
            triggerMessageId: 502,
            kind: 'draft_reply',
            status: 'queued',
            createdAt: new Date(),
            updatedAt: new Date(),
          },
        ],
      },
    ]);
    const origInsert = staleEligibleBase.db.insert;
    staleEligibleBase.db.insert = () => {
      const chain = origInsert();
      const origValues = chain.values;
      chain.values = (val: Record<string, unknown>) => {
        capturedRequeueInsert = val;
        return origValues(val);
      };
      return chain;
    };
    await expect(
      completeAgentJob(staleEligibleBase.db, {
        orgId: 'org-a',
        jobUid: 'job_guard',
        runtimeUid: 'rt-1',
        leaseToken: boundLease,
        verdict: 'classify_noise',
        classification: 'spam',
      }),
    ).rejects.toMatchObject({ code: 'thread_updated_since_claim', httpStatus: 409 });
    expect((capturedRequeueInsert as { triggerMessageId?: number } | null)?.triggerMessageId).toBe(
      502,
    );
    expect(staleEligibleBase.remaining()).toBe(0);

    // 6. Unversioned legacy lease without last_seen_message_id -> 409 thread_snapshot_version_required
    const { db: unversionedDb } = makeChainMockDb([
      { op: 'select', result: [{ id: 5, orgId: 'org-a', runtimeUid: 'rt-1' }] },
      {
        op: 'select',
        result: [{ ...activeJob, leaseToken: 'lease_legacy_unversioned' }],
      },
      { op: 'select', result: [{ id: 10, domain: 'example.org' }] },
      {
        op: 'select',
        result: [
          {
            id: 26,
            channel: 'email',
            participantEmailsJson: ['user@stranger.test', 'support@example.org'],
          },
        ],
      },
      {
        op: 'select',
        result: [{ id: 1, direction: 'inbound', fromEmail: 'user@stranger.test' }],
      },
    ]);
    await expect(
      completeAgentJob(unversionedDb, {
        orgId: 'org-a',
        jobUid: 'job_guard',
        runtimeUid: 'rt-1',
        leaseToken: 'lease_legacy_unversioned',
        verdict: 'classify_noise',
        classification: 'spam',
      }),
    ).rejects.toMatchObject({ code: 'thread_snapshot_version_required', httpStatus: 409 });
    // 7. Concurrent human resolution (spam/closed or active humanTakeoverUntil) cancels late classify_noise
    // and throws 409 thread_resolved_by_human without overwriting human status.
    const { db: humanResolvedDb, remaining: humanResolvedRemaining } = makeChainMockDb([
      { op: 'select', result: [{ id: 5, orgId: 'org-a', runtimeUid: 'rt-1' }] },
      {
        op: 'select',
        result: [{ ...activeJob, leaseToken: boundLease }],
      },
      { op: 'select', result: [{ id: 10, domain: 'example.org' }] },
      {
        op: 'select',
        result: [
          {
            id: 26,
            channel: 'email',
            status: 'spam',
            humanTakeoverUntil: null,
            participantEmailsJson: ['user@stranger.test', 'support@example.org'],
          },
        ],
      },
      {
        op: 'select',
        result: [
          { id: 501, direction: 'inbound', fromEmail: 'user@stranger.test', channelMetaJson: null },
        ],
      },
      { op: 'update', result: [] }, // marks job canceled with thread_resolved_by_human
    ]);
    await expect(
      completeAgentJob(humanResolvedDb, {
        orgId: 'org-a',
        jobUid: 'job_guard',
        runtimeUid: 'rt-1',
        leaseToken: boundLease,
        verdict: 'classify_noise',
        classification: 'marketing',
      }),
    ).rejects.toMatchObject({ code: 'thread_resolved_by_human', httpStatus: 409 });
    expect(humanResolvedRemaining()).toBe(0);

    // 7b. Operator-reopened thread (status=open, classificationReason=reopened_by_operator) also cancels
    // late classify_noise so reopened threads are not re-closed by an in-flight lease.
    const { db: reopenedDb, remaining: reopenedRemaining } = makeChainMockDb([
      { op: 'select', result: [{ id: 5, orgId: 'org-a', runtimeUid: 'rt-1' }] },
      { op: 'select', result: [{ ...activeJob, leaseToken: boundLease }] },
      { op: 'select', result: [{ id: 10, domain: 'example.org' }] },
      {
        op: 'select',
        result: [
          {
            id: 26,
            channel: 'email',
            status: 'open',
            classificationReason: 'reopened_by_operator',
            humanTakeoverUntil: null,
            participantEmailsJson: ['user@stranger.test', 'support@example.org'],
          },
        ],
      },
      {
        op: 'select',
        result: [
          { id: 501, direction: 'inbound', fromEmail: 'user@stranger.test', channelMetaJson: null },
        ],
      },
      { op: 'update', result: [] },
    ]);
    await expect(
      completeAgentJob(reopenedDb, {
        orgId: 'org-a',
        jobUid: 'job_guard',
        runtimeUid: 'rt-1',
        leaseToken: boundLease,
        verdict: 'classify_noise',
        classification: 'marketing',
      }),
    ).rejects.toMatchObject({ code: 'thread_resolved_by_human', httpStatus: 409 });
    expect(reopenedRemaining()).toBe(0);
  });
});

describe('agent job routes scope enforcement', () => {
  const verifySpy = spyOn(auth.api, 'verifyApiKey');
  let activeScope: string = 'agent_runtime';

  beforeEach(() => {
    verifySpy.mockReset();
    verifySpy.mockImplementation((async () => ({
      valid: true,
      key: {
        id: `key_${activeScope}`,
        referenceId: 'org-test-1',
        enabled: true,
        permissions: { arcops: [activeScope] },
        metadata: null,
      },
    })) as any);
  });

  afterAll(() => {
    verifySpy.mockRestore();
  });

  test('send/write/read tokens are rejected with 403 on agent_runtime endpoints', async () => {
    for (const scope of ['read', 'write', 'send']) {
      activeScope = scope;
      const bearer = `Bearer arcops_${scope}_token`;
      for (const [handler, url] of [
        [heartbeatRouteHandler, '/api/agent/runtimes/heartbeat'],
        [claimRouteHandler, '/api/agent/jobs/claim'],
        [logsRouteHandler, '/api/agent/jobs/job_1/logs'],
        [completeRouteHandler, '/api/agent/jobs/job_1/complete'],
      ] as const) {
        const { res, out } = makeMockRes();
        await handler(
          {
            method: 'POST',
            url,
            headers: { authorization: bearer },
            query: { jobUid: 'job_1' },
            params: { jobUid: 'job_1' },
            body: {},
          },
          res,
        );
        expect(out.statusCode).toBe(403);
        expect(out.body?.error?.code).toBe('insufficient_scope');
      }
    }
  });

  test('agent_runtime token is rejected with 403 on POST draft-job enqueue', async () => {
    activeScope = 'agent_runtime';
    const { res, out } = makeMockRes();
    await enqueueDraftJobRouteHandler(
      {
        method: 'POST',
        url: '/api/sites/1/inbox/threads/10/draft-job',
        headers: { authorization: 'Bearer arcops_agent_runtime_token' },
        query: { id: '1', threadId: '10' },
        params: { id: '1', threadId: '10' },
        body: {},
      },
      res,
    );
    expect(out.statusCode).toBe(403);
    expect(out.body?.error?.code).toBe('insufficient_scope');
  });

  test('route exports wire allowAgentRuntime on read-only status routes', () => {
    expect(typeof siteRuntimesRouteHandler).toBe('function');
    expect(typeof listDraftJobsRouteHandler).toBe('function');
  });

  test('site-constrained agent_runtime token passes /api/agent/* gate and stays fail-closed elsewhere', async () => {
    activeScope = 'agent_runtime';
    verifySpy.mockImplementation((async () => ({
      valid: true,
      key: {
        id: 'key_site_constrained_agent_runtime',
        referenceId: 'org-test-1',
        enabled: true,
        permissions: { arcops: ['agent_runtime'] },
        metadata: { siteId: 10 },
      },
    })) as any);

    const bearer = 'Bearer arcops_site10_agent_runtime';
    for (const [handler, url] of [
      [heartbeatRouteHandler, '/api/agent/runtimes/heartbeat'],
      [claimRouteHandler, '/api/agent/jobs/claim'],
      [logsRouteHandler, '/api/agent/jobs/job_1/logs'],
      [completeRouteHandler, '/api/agent/jobs/job_1/complete'],
    ] as const) {
      const { res, out } = makeMockRes();
      await handler(
        {
          method: 'POST',
          url,
          headers: { authorization: bearer },
          query: { jobUid: 'job_1' },
          params: { jobUid: 'job_1' },
          body: {},
        },
        res,
      );
      // Empty body reaches inner route Zod validation (400), proving withAuthOrToken
      // allowed the site-constrained key without a site param on /api/agent/*.
      expect(out.statusCode).toBe(400);
    }

    // Standard route without allowSiteConstrainedWithoutSiteParam remains fail-closed.
    const standardAgentWrapped = withAuthOrToken(
      async (_req: any, res: any) => res.status(200).json({ ok: true }),
      { requiredScope: 'agent_runtime' },
    );
    const stdRes = makeMockRes();
    await standardAgentWrapped(
      {
        method: 'GET',
        url: '/api/agent/other',
        headers: { authorization: bearer },
        query: {},
        params: {},
      },
      stdRes.res,
    );
    expect(stdRes.out.statusCode).toBe(403);
    expect(stdRes.out.body?.error?.code).toBe('site_constraint_violation');

    // Site-constrained token targeting a different site on a site-scoped route fails 403.
    const foreignSiteRes = makeMockRes();
    await siteRuntimesRouteHandler(
      {
        method: 'GET',
        url: '/api/sites/20/agent/runtimes',
        headers: { authorization: bearer },
        query: { id: '20' },
        params: { id: '20' },
      },
      foreignSiteRes.res,
    );
    expect(foreignSiteRes.out.statusCode).toBe(403);
    expect(foreignSiteRes.out.body?.error?.code).toBe('site_constraint_violation');

    // Site-constrained read key on an org-wide route (no allowSiteConstrainedWithoutSiteParam) fails 403.
    const standardReadWrapped = withAuthOrToken(
      async (_req: any, res: any) => res.status(200).json({ ok: true }),
      { requiredScope: { GET: 'read', POST: 'write' } },
    );
    verifySpy.mockImplementation((async () => ({
      valid: true,
      key: {
        id: 'key_site_constrained_read',
        referenceId: 'org-test-1',
        enabled: true,
        permissions: { arcops: ['read'] },
        metadata: { siteId: 10 },
      },
    })) as any);
    const orgWideSitesRes = makeMockRes();
    await standardReadWrapped(
      {
        method: 'GET',
        url: '/api/sites',
        headers: { authorization: 'Bearer arcops_site10_read' },
        query: {},
        params: {},
      },
      orgWideSitesRes.res,
    );
    expect(orgWideSitesRes.out.statusCode).toBe(403);
    expect(orgWideSitesRes.out.body?.error?.code).toBe('site_constraint_violation');
  });

  test('claimNextAgentJob SQL includes auto-draft debounce window while bypassing it for manual_override', async () => {
    let capturedSql = '';
    const db: any = {
      select: () => ({
        from: () => ({
          where: () => ({
            limit: async () => [{ id: 5, orgId: 'org-a', runtimeUid: 'rt-1' }],
          }),
        }),
      }),
      update: () => ({
        set: () => ({
          where: () => Object.assign(Promise.resolve([]), { returning: async () => [{ id: 5 }] }),
        }),
      }),
      transaction: async (fn: (tx: any) => Promise<any>) =>
        fn({
          execute: async (query: any) => {
            capturedSql = new PgDialect().sqlToQuery(query as SQL).sql;
            return [];
          },
        }),
    };
    await claimNextAgentJob(db, {
      orgId: 'org-a',
      runtimeUid: 'rt-1',
      debounceMs: 15_000,
      maxHoldMs: 60_000,
    });
    expect(capturedSql).toContain('j.manual_override = true');
    expect(capturedSql).toContain('j.trigger_message_id IS NULL');
    expect(capturedSql).toContain('LEAST(');
    expect(capturedSql).toContain('j.updated_at +');
    expect(capturedSql).toContain('j.created_at +');
  });

  test('completeAgentJob supersedes prior unapproved agent_daemon drafts and allowlists bot/thread handles in public_group', async () => {
    const now = new Date();
    const future = new Date(Date.now() + 60_000);
    const { db, remaining } = makeChainMockDb([
      { op: 'select', result: [{ id: 5, orgId: 'org-a', runtimeUid: 'rt-1' }] },
      {
        op: 'select',
        result: [
          {
            id: 31,
            jobUid: 'job_tg_pub',
            orgId: 'org-a',
            siteId: 10,
            threadId: 22,
            kind: 'draft_reply',
            status: 'claimed',
            claimedByRuntimeId: 5,
            leaseToken: 'lease_tg_pub',
            leaseExpiresAt: future,
            logTail: null,
          },
        ],
      },
      { op: 'select', result: [{ id: 10, domain: 'partner.example.com' }] },
      {
        op: 'select',
        result: [
          {
            id: 22,
            channel: 'telegram',
            visibility: 'public_group',
            subject: 'TG Group — @FabianBeas',
            participantEmailsJson: [],
            tgBotId: 3,
            tgUserId: 9001,
            tgUsername: null,
          },
        ],
      },
      // resolveTelegramThreadSafetyContext: telegramBots + fallback inbound messages (since tgUsername is null)
      {
        op: 'select',
        result: [{ botUsername: 'exampleapp_ai_support_bot', forbiddenTermsJson: [] }],
      },
      {
        op: 'select',
        result: [{ senderHandle: '@FabianBeas', channelMetaJson: { tg_username: 'FabianBeas' } }],
      },
      // resolveSiteForbiddenTerms (telegram): siteContextNodes only
      { op: 'select', result: [] },
      // Unconditional inbox_threads FOR UPDATE lock before mutating drafts
      { op: 'select', result: [{ status: 'open', humanTakeoverUntil: null }] },
      // supersedeUnapprovedAgentDraftsInTx
      { op: 'update', result: [{ id: 248 }, { id: 249 }] },
      {
        op: 'insert',
        result: [
          {
            id: 250,
            siteId: 10,
            threadId: 22,
            approvalStatus: 'pending_approval',
            source: 'agent_daemon',
            safetyFlagsJson: [],
          },
        ],
      },
      {
        op: 'update',
        result: [
          {
            id: 31,
            jobUid: 'job_tg_pub',
            orgId: 'org-a',
            siteId: 10,
            threadId: 22,
            kind: 'draft_reply',
            status: 'completed',
            claimedByRuntimeId: 5,
            leaseToken: null,
            leaseExpiresAt: null,
            resultDraftId: 250,
            logTail: null,
            errorMessage: null,
            createdAt: now,
            updatedAt: now,
          },
        ],
      },
    ]);

    const outcome = await completeAgentJob(
      db,
      {
        orgId: 'org-a',
        jobUid: 'job_tg_pub',
        runtimeUid: 'rt-1',
        leaseToken: 'lease_tg_pub',
        bodyText: 'Hi @FabianBeas, please DM @exampleapp_ai_support_bot with your request details.',
      },
      { emitEventFn: async () => null },
    );

    expect(remaining()).toBe(0);
    expect(outcome.safety?.blocked).toBe(false);
    expect(outcome.safety?.safetyFlags).toEqual([]);
    expect(outcome.draft?.id).toBe(250);
    expect(outcome.superseded_draft_ids).toEqual([248, 249]);
  });

  test('completeAgentJob enforces siteContextNodes frontmatter.forbidden_terms on email drafts and flags leaked internal notes', async () => {
    const now = new Date();
    const future = new Date(Date.now() + 60_000);
    const { db, remaining } = makeChainMockDb([
      { op: 'select', result: [{ id: 5, orgId: 'org-a', runtimeUid: 'rt-1' }] },
      {
        op: 'select',
        result: [
          {
            id: 32,
            jobUid: 'job_email_forbidden',
            orgId: 'org-a',
            siteId: 10,
            threadId: 23,
            kind: 'draft_reply',
            status: 'claimed',
            claimedByRuntimeId: 5,
            leaseToken: 'lease_email_forbidden',
            leaseExpiresAt: future,
            logTail: null,
          },
        ],
      },
      { op: 'select', result: [{ id: 10, domain: 'partner.example.com' }] },
      {
        op: 'select',
        result: [
          {
            id: 23,
            channel: 'email',
            visibility: 'private',
            subject: 'Payment',
            participantEmailsJson: ['payer@example.com'],
            tgBotId: null,
            tgUserId: null,
            tgUsername: null,
          },
        ],
      },
      {
        op: 'select',
        result: [{ frontmatter: { forbidden_terms: ['OxaPay', 'Waffo'] } }],
      },
      { op: 'select', result: [{ forbiddenTermsJson: ['PayGate'] }] },
      { op: 'select', result: [{ status: 'open', humanTakeoverUntil: null }] },
      { op: 'update', result: [] },
      {
        op: 'insert',
        result: [
          {
            id: 251,
            siteId: 10,
            threadId: 23,
            approvalStatus: 'pending_approval',
            source: 'agent_daemon',
            safetyFlagsJson: ['forbidden_term', 'internal_notes_in_body'],
          },
        ],
      },
      {
        op: 'update',
        result: [
          {
            id: 32,
            jobUid: 'job_email_forbidden',
            orgId: 'org-a',
            siteId: 10,
            threadId: 23,
            kind: 'draft_reply',
            status: 'completed',
            claimedByRuntimeId: 5,
            leaseToken: null,
            leaseExpiresAt: null,
            resultDraftId: 251,
            logTail: null,
            errorMessage: null,
            createdAt: now,
            updatedAt: now,
          },
        ],
      },
    ]);

    const outcome = await completeAgentJob(
      db,
      {
        orgId: 'org-a',
        jobUid: 'job_email_forbidden',
        runtimeUid: 'rt-1',
        leaseToken: 'lease_email_forbidden',
        bodyText: 'You can retry via OxaPay.\n\n---\n\nNotes: Internal check.',
        investigationSummary: 'Operator check summary',
      },
      { emitEventFn: async () => null },
    );

    expect(remaining()).toBe(0);
    expect(outcome.safety?.blocked).toBe(true);
    expect(outcome.safety?.safetyFlags).toContain('forbidden_term');
    expect(outcome.safety?.safetyFlags).toContain('internal_notes_in_body');
  });

  test('completeAgentJob verdict=noop completes job, supersedes stale agent drafts, clears unread, and emits no draft', async () => {
    const now = new Date();
    const future = new Date(Date.now() + 60_000);
    const noopLease = `lease_${'c'.repeat(48)}m601`;
    const { db, remaining } = makeChainMockDb([
      { op: 'select', result: [{ id: 5, orgId: 'org-a', runtimeUid: 'rt-1' }] },
      {
        op: 'select',
        result: [
          {
            id: 33,
            jobUid: 'job_noop',
            orgId: 'org-a',
            siteId: 10,
            threadId: 24,
            kind: 'draft_reply',
            status: 'claimed',
            claimedByRuntimeId: 5,
            leaseToken: noopLease,
            leaseExpiresAt: future,
            logTail: null,
          },
        ],
      },
      { op: 'select', result: [{ id: 10, domain: 'partner.example.com' }] },
      {
        op: 'select',
        result: [
          {
            id: 24,
            status: 'open',
            classificationReason: null,
            humanTakeoverUntil: null,
          },
        ],
      },
      {
        op: 'select',
        result: [{ id: 601, direction: 'inbound', channelMetaJson: {} }],
      },
      { op: 'update', result: [{ id: 400 }] },
      { op: 'update', result: [] },
      {
        op: 'update',
        result: [
          {
            id: 33,
            jobUid: 'job_noop',
            orgId: 'org-a',
            siteId: 10,
            threadId: 24,
            kind: 'draft_reply',
            status: 'completed',
            claimedByRuntimeId: 5,
            leaseToken: null,
            leaseExpiresAt: null,
            resultDraftId: null,
            resultSummary: 'Customer only sent closing thanks.',
            logTail: null,
            errorMessage: null,
            createdAt: now,
            updatedAt: now,
          },
        ],
      },
      { op: 'select', result: [{ n: 0 }] },
    ]);

    let emitted = 0;
    const outcome = await completeAgentJob(
      db,
      {
        orgId: 'org-a',
        jobUid: 'job_noop',
        runtimeUid: 'rt-1',
        leaseToken: noopLease,
        verdict: 'noop',
        classificationReason: 'Customer only sent closing thanks.',
      },
      {
        emitEventFn: async () => {
          emitted += 1;
          return null;
        },
      },
    );

    expect(remaining()).toBe(0);
    expect(emitted).toBe(0);
    expect(outcome.draft).toBeNull();
    expect(outcome.verdict).toBe('noop');
    expect(outcome.noop_reason).toBe('Customer only sent closing thanks.');
    expect(outcome.superseded_draft_ids).toEqual([400]);
  });

  test('extractClaimedMessageAttachments unifies Telegram photos and Email image attachments and gates unsafe/oversized items', () => {
    const refs = extractClaimedMessageAttachments({
      jobUid: 'job_att_1',
      messageId: 700,
      attachmentsJson: [
        {
          filename: 'invoice-err.png',
          content_type: 'image/png',
          size: 12345,
          content_id: null,
          disposition: 'attachment',
          storage_key: 'inbox/6/700/0-invoice-err.png',
          sha256: 'abc',
          attachment_error: null,
        },
        {
          filename: 'vector.svg',
          content_type: 'image/svg+xml',
          size: 512,
          content_id: null,
          disposition: 'inline',
          storage_key: 'inbox/6/700/1-vector.svg',
          sha256: 'def',
          attachment_error: null,
        },
        {
          filename: 'huge.png',
          content_type: 'image/png',
          size: MAX_AGENT_ATTACHMENT_BYTES + 1,
          content_id: null,
          disposition: 'attachment',
          storage_key: 'inbox/6/700/2-huge.png',
          sha256: 'ghi',
          attachment_error: null,
        },
      ],
      channelMetaJson: {
        tg_attachments: [
          {
            kind: 'photo',
            fileId: 'AgAC_tg_photo_1',
            fileUniqueId: 'u1',
            fileName: null,
            mimeType: 'image/jpeg',
          },
          {
            kind: 'document',
            fileId: 'BQAC_tg_doc_img',
            fileUniqueId: 'u2',
            fileName: 'screenshot.webp',
            mimeType: 'application/octet-stream',
            fileSize: 4096,
          },
          {
            kind: 'video',
            fileId: 'BAAC_tg_vid',
            fileUniqueId: 'u3',
            fileName: 'clip.mp4',
            mimeType: 'video/mp4',
          },
        ],
      },
    });

    expect(refs).toEqual([
      {
        id: 'email-700-0',
        message_id: 700,
        source: 'email',
        kind: 'image',
        filename: 'invoice-err.png',
        mime_type: 'image/png',
        size_bytes: 12345,
        disposition: 'attachment',
        is_image: true,
        downloadable: true,
        unavailable_reason: null,
        download_path: '/api/agent/jobs/job_att_1/attachments/email-700-0',
      },
      {
        id: 'email-700-1',
        message_id: 700,
        source: 'email',
        kind: 'file',
        filename: 'vector.svg',
        mime_type: 'image/svg+xml',
        size_bytes: 512,
        disposition: 'inline',
        is_image: false,
        downloadable: false,
        unavailable_reason: 'unsupported_type',
        download_path: null,
      },
      {
        id: 'email-700-2',
        message_id: 700,
        source: 'email',
        kind: 'image',
        filename: 'huge.png',
        mime_type: 'image/png',
        size_bytes: MAX_AGENT_ATTACHMENT_BYTES + 1,
        disposition: 'attachment',
        is_image: true,
        downloadable: false,
        unavailable_reason: 'oversized',
        download_path: null,
      },
      {
        id: 'tg-700-0',
        message_id: 700,
        source: 'telegram',
        kind: 'image',
        filename: null,
        mime_type: 'image/jpeg',
        size_bytes: null,
        disposition: null,
        is_image: true,
        downloadable: true,
        unavailable_reason: null,
        download_path: '/api/agent/jobs/job_att_1/attachments/tg-700-0',
      },
      {
        id: 'tg-700-1',
        message_id: 700,
        source: 'telegram',
        kind: 'image',
        filename: 'screenshot.webp',
        mime_type: 'image/webp',
        size_bytes: 4096,
        disposition: null,
        is_image: true,
        downloadable: true,
        unavailable_reason: null,
        download_path: '/api/agent/jobs/job_att_1/attachments/tg-700-1',
      },
      {
        id: 'tg-700-2',
        message_id: 700,
        source: 'telegram',
        kind: 'video',
        filename: 'clip.mp4',
        mime_type: 'video/mp4',
        size_bytes: null,
        disposition: null,
        is_image: false,
        downloadable: false,
        unavailable_reason: 'unsupported_type',
        download_path: null,
      },
    ]);
  });

  test('extractClaimedMessageAttachments deduplicates hydrated Telegram attachments via tg_file_id and falls back on missing storage_key', () => {
    const fullyHydrated = extractClaimedMessageAttachments({
      jobUid: 'job_tg_dedup_1',
      messageId: 701,
      attachmentsJson: [
        {
          filename: 'telegram-photo-1.png',
          content_type: 'image/png',
          size: 2048,
          content_id: null,
          disposition: 'inline',
          storage_key: 'inbox/6/701/0-telegram-photo-1.png',
          sha256: 'abc',
          attachment_error: null,
          tg_file_id: 'AgAC_dup_1',
        },
      ],
      channelMetaJson: {
        tg_attachments: [
          {
            kind: 'photo',
            fileId: 'AgAC_dup_1',
            mimeType: 'image/png',
          },
        ],
      },
    });

    expect(fullyHydrated).toHaveLength(1);
    expect(fullyHydrated[0]).toMatchObject({
      id: 'email-701-0',
      source: 'email',
      downloadable: true,
      filename: 'telegram-photo-1.png',
    });

    const partiallyHydrated = extractClaimedMessageAttachments({
      jobUid: 'job_tg_dedup_2',
      messageId: 702,
      attachmentsJson: [
        {
          filename: 'telegram-photo-1.png',
          content_type: 'image/png',
          size: 2048,
          content_id: null,
          disposition: 'inline',
          storage_key: 'inbox/6/702/0-telegram-photo-1.png',
          sha256: 'abc',
          attachment_error: null,
          tg_file_id: 'AgAC_p0',
        },
        {
          filename: 'telegram-photo-2.jpg',
          content_type: 'image/jpeg',
          size: null,
          content_id: null,
          disposition: 'inline',
          storage_key: null,
          sha256: null,
          attachment_error: 'fetch_failed',
          tg_file_id: 'AgAC_p1',
        },
      ],
      channelMetaJson: {
        tg_attachments: [
          { kind: 'photo', fileId: 'AgAC_p0', mimeType: 'image/png' },
          { kind: 'photo', fileId: 'AgAC_p1', mimeType: 'image/jpeg' },
        ],
      },
    });

    expect(partiallyHydrated).toHaveLength(2);
    expect(partiallyHydrated[0]).toMatchObject({
      id: 'email-702-0',
      source: 'email',
      downloadable: true,
    });
    expect(partiallyHydrated[1]).toMatchObject({
      id: 'tg-702-1',
      source: 'telegram',
      downloadable: true,
    });

    const withMalformedLeading = extractClaimedMessageAttachments({
      jobUid: 'job_tg_raw_idx',
      messageId: 703,
      attachmentsJson: null,
      channelMetaJson: {
        tg_attachments: [
          null,
          { kind: 'photo', fileId: 'AgAC_after_null', mimeType: 'image/jpeg' },
        ],
      },
    });
    expect(withMalformedLeading).toHaveLength(1);
    expect(withMalformedLeading[0]).toMatchObject({
      id: 'tg-703-1',
      source: 'telegram',
      downloadable: true,
      download_path: '/api/agent/jobs/job_tg_raw_idx/attachments/tg-703-1',
    });
  });

  test('downloadAgentJobAttachment validates lease, snapshot, magic bytes, and serves Email/Telegram images', async () => {
    const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00]);
    const jpgBytes = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]);
    expect(sniffRasterImageMime(pngBytes)).toBe('image/png');
    expect(sniffRasterImageMime(jpgBytes)).toBe('image/jpeg');
    expect(sniffRasterImageMime(Buffer.from('<svg></svg>'))).toBeNull();

    const future = new Date(Date.now() + 60_000);
    const leaseToken = `lease_${'a'.repeat(48)}m700`;
    const { Readable } = await import('node:stream');

    const { db: emailDb } = makeChainMockDb([
      { op: 'select', result: [{ id: 5, orgId: 'org-a', runtimeUid: 'rt-1' }] },
      {
        op: 'select',
        result: [
          {
            id: 40,
            jobUid: 'job_att_email',
            orgId: 'org-a',
            siteId: 10,
            threadId: 20,
            status: 'claimed',
            claimedByRuntimeId: 5,
            leaseToken,
            leaseExpiresAt: future,
            coveredMessageId: 700,
          },
        ],
      },
      {
        op: 'select',
        result: [
          {
            id: 700,
            attachmentsJson: [
              {
                filename: 'screen.png',
                content_type: 'image/png',
                size: pngBytes.length,
                storage_key: 'inbox/10/700/0-screen.png',
                attachment_error: null,
              },
            ],
            channelMetaJson: null,
          },
        ],
      },
    ]);

    const emailRes = await downloadAgentJobAttachment(
      emailDb,
      {
        orgId: 'org-a',
        jobUid: 'job_att_email',
        attachmentId: 'email-700-0',
        runtimeUid: 'rt-1',
        leaseToken,
      },
      {
        getAttachmentStreamFn: async () => Readable.from([pngBytes]),
      },
    );
    expect(emailRes.contentType).toBe('image/png');
    expect(emailRes.bytes.equals(pngBytes)).toBe(true);

    // Rejects spoofed PNG header (e.g. HTML disguised as image/png)
    const { db: spoofDb } = makeChainMockDb([
      { op: 'select', result: [{ id: 5, orgId: 'org-a', runtimeUid: 'rt-1' }] },
      {
        op: 'select',
        result: [
          {
            id: 41,
            jobUid: 'job_att_spoof',
            orgId: 'org-a',
            siteId: 10,
            threadId: 20,
            status: 'claimed',
            claimedByRuntimeId: 5,
            leaseToken,
            leaseExpiresAt: future,
            coveredMessageId: 700,
          },
        ],
      },
      {
        op: 'select',
        result: [
          {
            id: 700,
            attachmentsJson: [
              {
                filename: 'spoof.png',
                content_type: 'image/png',
                size: 16,
                storage_key: 'inbox/10/700/0-spoof.png',
                attachment_error: null,
              },
            ],
            channelMetaJson: null,
          },
        ],
      },
    ]);
    await expect(
      downloadAgentJobAttachment(
        spoofDb,
        {
          orgId: 'org-a',
          jobUid: 'job_att_spoof',
          attachmentId: 'email-700-0',
          runtimeUid: 'rt-1',
          leaseToken,
        },
        {
          getAttachmentStreamFn: async () => Readable.from([Buffer.from('<html>bad</html>')]),
        },
      ),
    ).rejects.toMatchObject({ code: 'unsupported_media_type', httpStatus: 415 });

    // Rejects message outside claimed snapshot cap
    const { db: snapDb } = makeChainMockDb([
      { op: 'select', result: [{ id: 5, orgId: 'org-a', runtimeUid: 'rt-1' }] },
      {
        op: 'select',
        result: [
          {
            id: 42,
            jobUid: 'job_att_snap',
            orgId: 'org-a',
            siteId: 10,
            threadId: 20,
            status: 'claimed',
            claimedByRuntimeId: 5,
            leaseToken,
            leaseExpiresAt: future,
            coveredMessageId: 700,
          },
        ],
      },
    ]);
    await expect(
      downloadAgentJobAttachment(snapDb, {
        orgId: 'org-a',
        jobUid: 'job_att_snap',
        attachmentId: 'tg-701-0',
        runtimeUid: 'rt-1',
        leaseToken,
      }),
    ).rejects.toMatchObject({ code: 'attachment_not_found', httpStatus: 404 });

    // Route handler requires x-arcops-runtime-uid and x-arcops-lease-token headers and enforces agent_runtime scope
    const routeMissingHeaders = makeMockRes();
    const attHandler = createAgentJobAttachmentHandler({
      resolveOrg: async () => ({ orgId: 'org-a', siteConstraint: null }),
      downloadFn: async () => ({
        bytes: jpgBytes,
        contentType: 'image/jpeg',
        filename: 'photo.jpg',
      }),
    });
    await attHandler(
      {
        method: 'GET',
        url: '/api/agent/jobs/job_1/attachments/tg-700-0',
        headers: {},
        query: { jobUid: 'job_1', attachmentId: 'tg-700-0' },
        params: { jobUid: 'job_1', attachmentId: 'tg-700-0' },
      },
      routeMissingHeaders.res,
    );
    expect(routeMissingHeaders.out.statusCode).toBe(400);
    expect(routeMissingHeaders.out.body?.error?.code).toBe('missing_lease_headers');

    let sentBytes: Buffer | null = null;
    const okRes = {
      ...makeMockRes().res,
      statusCode: 0,
      headers: {} as Record<string, string>,
      status(code: number) {
        this.statusCode = code;
        return this;
      },
      setHeader(name: string, val: string) {
        this.headers[name.toLowerCase()] = String(val);
        return this;
      },
      send(b: Buffer) {
        sentBytes = b;
        return this;
      },
    };
    await attHandler(
      {
        method: 'GET',
        url: '/api/agent/jobs/job_1/attachments/tg-700-0',
        headers: { 'x-arcops-runtime-uid': 'rt-1', 'x-arcops-lease-token': leaseToken },
        query: { jobUid: 'job_1', attachmentId: 'tg-700-0' },
        params: { jobUid: 'job_1', attachmentId: 'tg-700-0' },
      },
      okRes,
    );
    expect(okRes.statusCode).toBe(200);
    expect(okRes.headers['content-type']).toBe('image/jpeg');
    expect(okRes.headers['x-content-type-options']).toBe('nosniff');
    expect(okRes.headers['cache-control']).toBe('private, no-store');
    expect(sentBytes!.equals(jpgBytes)).toBe(true);

    activeScope = 'read';
    const readBlocked = makeMockRes();
    await attachmentRouteHandler(
      {
        method: 'GET',
        url: '/api/agent/jobs/job_1/attachments/tg-700-0',
        headers: {
          authorization: 'Bearer arcops_read_token',
          'x-arcops-runtime-uid': 'rt-1',
          'x-arcops-lease-token': leaseToken,
        },
        query: { jobUid: 'job_1', attachmentId: 'tg-700-0' },
        params: { jobUid: 'job_1', attachmentId: 'tg-700-0' },
      },
      readBlocked.res,
    );
    expect(readBlocked.out.statusCode).toBe(403);
    expect(readBlocked.out.body?.error?.code).toBe('insufficient_scope');

    // Telegram photo attachment download branch decrypts bot token server-side and returns validated JPEG bytes
    const { encryptSlot } = await import('@/lib/crypto');
    const prevKey = process.env.ENCRYPTION_KEY;
    process.env.ENCRYPTION_KEY = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
    try {
      const encryptedBot = encryptSlot('999001:TG_BOT_SECRET_TOKEN');
      let seenBotToken = '';
      const { db: tgDb, remaining: tgRemaining } = makeChainMockDb([
        { op: 'select', result: [{ id: 5, orgId: 'org-a', runtimeUid: 'rt-1' }] },
        {
          op: 'select',
          result: [
            {
              id: 43,
              jobUid: 'job_att_tg',
              orgId: 'org-a',
              siteId: 10,
              threadId: 20,
              status: 'claimed',
              claimedByRuntimeId: 5,
              leaseToken,
              leaseExpiresAt: future,
              coveredMessageId: 700,
            },
          ],
        },
        {
          op: 'select',
          result: [
            {
              id: 700,
              attachmentsJson: null,
              channelMetaJson: {
                tg_attachments: [
                  {
                    kind: 'photo',
                    fileId: 'AgAC_tg_photo_ok',
                    mimeType: 'image/jpeg',
                  },
                ],
              },
            },
          ],
        },
        { op: 'select', result: [{ tgBotId: 3 }] },
        {
          op: 'select',
          result: [
            {
              encryptedBotToken: encryptedBot.ciphertext,
              ciphertextKeyId: encryptedBot.ciphertextKeyId,
            },
          ],
        },
      ]);
      const tgRes = await downloadAgentJobAttachment(
        tgDb,
        {
          orgId: 'org-a',
          jobUid: 'job_att_tg',
          attachmentId: 'tg-700-0',
          runtimeUid: 'rt-1',
          leaseToken,
        },
        {
          downloadTelegramFileFn: async (token, fileId) => {
            seenBotToken = token;
            expect(fileId).toBe('AgAC_tg_photo_ok');
            return { bytes: jpgBytes, filePath: 'photos/file_0.jpg', fileSize: jpgBytes.length };
          },
        },
      );
      expect(tgRemaining()).toBe(0);
      expect(seenBotToken).toBe('999001:TG_BOT_SECRET_TOKEN');
      expect(tgRes.contentType).toBe('image/jpeg');
      expect(tgRes.filename).toBe('tg-700-0.jpg');
      expect(tgRes.bytes.equals(jpgBytes)).toBe(true);
    } finally {
      if (prevKey === undefined) delete process.env.ENCRYPTION_KEY;
      else process.env.ENCRYPTION_KEY = prevKey;
    }
  });

  test('reportAgentJobLog renews fix_issue lease atomically within bounded window and claim/heartbeat honor legacy runtime upgrade rules', async () => {
    const now = new Date();
    // Simulate a job that sat queued for 6 hours before being claimed (leaseMaxExpiresAt is 3.5h from now)
    const createdAt = new Date(now.getTime() - 6 * 60 * 60 * 1000);
    const expiringSoon = new Date(now.getTime() + 30 * 1000);
    const leaseMaxExpiresAt = new Date(now.getTime() + 3.5 * 60 * 60 * 1000);
    const leaseToken = 'lease_fix_renew_test_token_123456';
    let updatedPatch: Record<string, unknown> | undefined;

    const fixRenewDb = {
      select() {
        let n = 0;
        const chain: any = {
          from() {
            return chain;
          },
          where() {
            return chain;
          },
          limit() {
            n += 1;
            return chain;
          },
          then(resolve: (rows: unknown[]) => unknown) {
            if (fixRenewDb._sel === 0) {
              fixRenewDb._sel = 1;
              return Promise.resolve([
                { id: 9, orgId: 'org-a', runtimeUid: 'rt-code', machineName: 'box' },
              ]).then(resolve);
            }
            return Promise.resolve([
              {
                id: 99,
                jobUid: 'job_fix_renew',
                orgId: 'org-a',
                siteId: 10,
                kind: 'fix_issue',
                issueId: 7,
                status: 'running',
                claimedByRuntimeId: 9,
                leaseToken,
                leaseExpiresAt: expiringSoon,
                leaseMaxExpiresAt,
                createdAt,
                updatedAt: now,
              },
            ]).then(resolve);
          },
        };
        return chain;
      },
      _sel: 0,
      update() {
        return {
          set(patch: Record<string, unknown>) {
            if ('logTail' in patch) updatedPatch = patch;
            return {
              where() {
                return {
                  returning: async () => [
                    {
                      id: 99,
                      jobUid: 'job_fix_renew',
                      orgId: 'org-a',
                      siteId: 10,
                      kind: 'fix_issue',
                      issueId: 7,
                      status: 'running',
                      claimedByRuntimeId: 9,
                      leaseExpiresAt: patch.leaseExpiresAt ?? expiringSoon,
                      createdAt,
                      updatedAt: now,
                    },
                  ],
                };
              },
            };
          },
        };
      },
    } as any;

    const renewed = await reportAgentJobLog(fixRenewDb, {
      orgId: 'org-a',
      jobUid: 'job_fix_renew',
      runtimeUid: 'rt-code',
      leaseToken,
      logTail: 'running tests...',
    });
    expect(updatedPatch?.leaseExpiresAt).toBeInstanceOf(Date);
    expect((updatedPatch?.leaseExpiresAt as Date).getTime()).toBeGreaterThan(
      expiringSoon.getTime() + 600_000,
    );
    expect(new Date(renewed.lease_expires_at!).getTime()).toBeGreaterThan(
      expiringSoon.getTime() + 600_000,
    );

    // Site-constrained heartbeat preserves a clean legacy (0115) runtime's legacy scope without stealing ownership
    let legacyHeartbeatPatch: Record<string, unknown> | undefined;
    const { db: legacyClaimDb, remaining: legacyRemaining } = makeChainMockDb([
      { op: 'select', result: [{ domain: 'site-a.example' }] },
      {
        op: 'select',
        result: [
          {
            id: 21,
            orgId: 'org-a',
            siteId: null,
            ownershipScope: 'legacy',
            runtimeUid: 'rt-legacy-0115',
            boundDomainsJson: [],
          },
        ],
      },
      { op: 'select', result: [] }, // no foreign-site jobs
      {
        op: 'update',
        result: [
          {
            id: 21,
            orgId: 'org-a',
            siteId: null,
            ownershipScope: 'legacy',
            runtimeUid: 'rt-legacy-0115',
            machineName: 'legacy-daemon',
            capabilitiesJson: ['draft_reply'],
            boundDomainsJson: [],
            driver: null,
            status: 'online',
            lastHeartbeatAt: now,
            createdAt: now,
            updatedAt: now,
          },
        ],
      },
    ]);
    const origLegacyUpdate = legacyClaimDb.update;
    legacyClaimDb.update = () => {
      const b = origLegacyUpdate();
      const origSet = b.set;
      b.set = (patch: Record<string, unknown>) => {
        legacyHeartbeatPatch = patch;
        return origSet(patch);
      };
      return b;
    };
    const claimedLegacy = await heartbeatAgentRuntime(legacyClaimDb, {
      orgId: 'org-a',
      siteConstraint: 10,
      runtimeUid: 'rt-legacy-0115',
      machineName: 'legacy-daemon',
      capabilities: ['draft_reply'],
      status: 'online',
    });
    expect(claimedLegacy.runtime_uid).toBe('rt-legacy-0115');
    expect('siteId' in (legacyHeartbeatPatch ?? {})).toBe(false);
    expect('ownershipScope' in (legacyHeartbeatPatch ?? {})).toBe(false);
    expect(legacyRemaining()).toBe(0);

    // Site-constrained key cannot call bindAgentRuntimeScope (requires workspace-level write/session)
    await expect(
      bindAgentRuntimeScope(makeChainMockDb([]).db, {
        orgId: 'org-a',
        siteId: 10,
        runtimeUid: 'rt-legacy-0115',
        siteConstraint: 10,
      }),
    ).rejects.toMatchObject({ code: 'site_constraint_violation', httpStatus: 403 });

    // Workspace admin explicit bind sets siteId and ownershipScope='site'
    let adminBindPatch: Record<string, unknown> | undefined;
    const { db: adminBindDb, remaining: adminBindRemaining } = makeChainMockDb([
      { op: 'select', result: [{ id: 10, domain: 'site-a.example' }] },
      {
        op: 'select',
        result: [
          {
            id: 21,
            orgId: 'org-a',
            siteId: null,
            ownershipScope: 'legacy',
            runtimeUid: 'rt-legacy-0115',
            boundDomainsJson: [],
          },
        ],
      },
      {
        op: 'update',
        result: [
          {
            id: 21,
            orgId: 'org-a',
            siteId: 10,
            ownershipScope: 'site',
            runtimeUid: 'rt-legacy-0115',
            machineName: 'legacy-daemon',
            capabilitiesJson: ['draft_reply'],
            boundDomainsJson: [],
            driver: null,
            status: 'online',
            lastHeartbeatAt: now,
            createdAt: now,
            updatedAt: now,
          },
        ],
      },
    ]);
    const origBindUpdate = adminBindDb.update;
    adminBindDb.update = () => {
      const b = origBindUpdate();
      const origSet = b.set;
      b.set = (patch: Record<string, unknown>) => {
        adminBindPatch = patch;
        return origSet(patch);
      };
      return b;
    };
    const boundRt = await bindAgentRuntimeScope(adminBindDb, {
      orgId: 'org-a',
      siteId: 10,
      runtimeUid: 'rt-legacy-0115',
      scope: 'site',
      siteConstraint: null,
      isApiKey: true,
    });
    expect(boundRt.runtime_uid).toBe('rt-legacy-0115');
    expect(adminBindPatch?.siteId).toBe(10);
    expect(adminBindPatch?.ownershipScope).toBe('site');
    expect(adminBindRemaining()).toBe(0);

    // Browser session plain member cannot bind runtime (403 org_admin_required), while owner/admin succeeds
    const { db: memberBindDb } = makeChainMockDb([{ op: 'select', result: [{ role: 'member' }] }]);
    await expect(
      bindAgentRuntimeScope(memberBindDb, {
        orgId: 'org-a',
        siteId: 10,
        runtimeUid: 'rt-legacy-0115',
        scope: 'site',
        siteConstraint: null,
        actorBaUserId: 'ba_plain_member',
        isApiKey: false,
      }),
    ).rejects.toMatchObject({ code: 'org_admin_required', httpStatus: 403 });

    // Org-wide heartbeat preserves existing site binding (does not clear siteId or overwrite ownershipScope)
    let orgHbPreservePatch: Record<string, unknown> | undefined;
    const { db: orgHbPreserveDb, remaining: orgHbPreserveRemaining } = makeChainMockDb([
      {
        op: 'select',
        result: [
          {
            id: 21,
            orgId: 'org-a',
            siteId: 10,
            ownershipScope: 'site',
            runtimeUid: 'rt-site-bound',
            boundDomainsJson: ['site-a.example'],
          },
        ],
      },
      {
        op: 'update',
        result: [
          {
            id: 21,
            orgId: 'org-a',
            siteId: 10,
            ownershipScope: 'site',
            runtimeUid: 'rt-site-bound',
            machineName: 'bound-box',
            capabilitiesJson: ['draft_reply'],
            boundDomainsJson: ['site-a.example'],
            driver: null,
            status: 'online',
            lastHeartbeatAt: now,
            createdAt: now,
            updatedAt: now,
          },
        ],
      },
    ]);
    const origPreserveUpdate = orgHbPreserveDb.update;
    orgHbPreserveDb.update = () => {
      const b = origPreserveUpdate();
      const origSet = b.set;
      b.set = (patch: Record<string, unknown>) => {
        orgHbPreservePatch = patch;
        return origSet(patch);
      };
      return b;
    };
    await heartbeatAgentRuntime(orgHbPreserveDb, {
      orgId: 'org-a',
      siteConstraint: null,
      runtimeUid: 'rt-site-bound',
      machineName: 'bound-box',
      capabilities: ['draft_reply'],
      boundDomains: ['site-a.example'],
      status: 'online',
    });
    expect('siteId' in (orgHbPreservePatch ?? {})).toBe(false);
    expect('ownershipScope' in (orgHbPreservePatch ?? {})).toBe(false);
    expect(orgHbPreserveRemaining()).toBe(0);

    // listAgentRuntimesForSite rejects mismatched siteConstraint with 403
    await expect(
      listAgentRuntimesForSite(makeChainMockDb([]).db, {
        orgId: 'org-a',
        siteId: 10,
        siteConstraint: 20,
      }),
    ).rejects.toMatchObject({ code: 'site_constraint_violation', httpStatus: 403 });

    // Site-constrained claimNextAgentJob cannot borrow an org-wide runtime
    const { db: orgRuntimeClaimDb } = makeChainMockDb([
      {
        op: 'select',
        result: [
          {
            id: 22,
            orgId: 'org-a',
            siteId: null,
            ownershipScope: 'org',
            runtimeUid: 'rt-org-only',
            boundDomainsJson: ['site-a.example'],
          },
        ],
      },
    ]);
    await expect(
      claimNextAgentJob(orgRuntimeClaimDb, {
        orgId: 'org-a',
        siteConstraint: 10,
        runtimeUid: 'rt-org-only',
      }),
    ).rejects.toMatchObject({ code: 'site_constraint_violation', httpStatus: 403 });

    // completeAgentJob (fix_issue) wraps job completion and issue submission in a single transaction
    let txEntered = false;
    const fixLeaseToken = 'lease_fix_atomic_tx_token_123456';
    const { db: atomicFixDb, remaining: atomicFixRemaining } = makeChainMockDb([
      {
        op: 'select',
        result: [{ id: 9, orgId: 'org-a', runtimeUid: 'rt-code', machineName: 'box' }],
      },
      {
        op: 'select',
        result: [
          {
            id: 120,
            jobUid: 'job_fix_atomic',
            orgId: 'org-a',
            siteId: 10,
            kind: 'fix_issue',
            issueId: 44,
            status: 'running',
            claimedByRuntimeId: 9,
            leaseToken: fixLeaseToken,
            leaseExpiresAt: new Date(now.getTime() + 600_000),
            createdAt: now,
            updatedAt: now,
          },
        ],
      },
      {
        op: 'select',
        result: [
          {
            issue: {
              id: 44,
              issueUid: 'iss_44',
              orgId: 'org-a',
              siteId: 10,
              kind: 'url_probe',
              severity: 'warning',
              fingerprint: 'url_probe:test',
              title: 'Probe fail',
              summary: 'Summary',
              status: 'in_progress',
              verificationMode: 'manual',
              evidenceJson: {},
              createdAt: now,
              updatedAt: now,
            },
            siteName: 'Site A',
            siteDomain: 'site-a.example',
            siteLogoUrl: null,
          },
        ],
      },
      {
        op: 'select',
        result: [
          {
            issue: {
              id: 44,
              issueUid: 'iss_44',
              orgId: 'org-a',
              siteId: 10,
              kind: 'url_probe',
              severity: 'warning',
              fingerprint: 'url_probe:test',
              title: 'Probe fail',
              summary: 'Summary',
              status: 'in_progress',
              verificationMode: 'manual',
              evidenceJson: {},
              createdAt: now,
              updatedAt: now,
            },
            siteName: 'Site A',
            siteDomain: 'site-a.example',
            siteLogoUrl: null,
          },
        ],
      },
      {
        op: 'update',
        result: [
          {
            id: 120,
            jobUid: 'job_fix_atomic',
            orgId: 'org-a',
            siteId: 10,
            kind: 'fix_issue',
            issueId: 44,
            status: 'completed',
            claimedByRuntimeId: 9,
            resultPrUrl: 'https://github.com/arcolabs/site-a/pull/1',
            resultSummary: 'Fixed',
            createdAt: now,
            updatedAt: now,
          },
        ],
      },
      {
        op: 'update',
        result: [
          {
            id: 44,
            issueUid: 'iss_44',
            orgId: 'org-a',
            siteId: 10,
            kind: 'url_probe',
            severity: 'warning',
            fingerprint: 'url_probe:test',
            title: 'Probe fail',
            summary: 'Summary',
            status: 'verifying',
            verificationMode: 'manual',
            prUrl: 'https://github.com/arcolabs/site-a/pull/1',
            resolutionNote: 'Fixed',
            evidenceJson: {},
            createdAt: now,
            updatedAt: now,
          },
        ],
      },
    ]);
    const origAtomicTx = atomicFixDb.transaction;
    atomicFixDb.transaction = async (fn: (tx: any) => Promise<any>) => {
      txEntered = true;
      return origAtomicTx(fn);
    };
    const atomicOut = await completeAgentJob(atomicFixDb, {
      orgId: 'org-a',
      jobUid: 'job_fix_atomic',
      runtimeUid: 'rt-code',
      leaseToken: fixLeaseToken,
      status: 'completed',
      prUrl: 'https://github.com/arcolabs/site-a/pull/1',
      summary: 'Fixed',
    });
    expect(txEntered).toBe(true);
    expect(atomicOut.job.status).toBe('completed');
    expect(atomicOut.issue?.status).toBe('verifying');
    expect(atomicFixRemaining()).toBe(0);

    // Worker completion preserves already-resolved issue status instead of reverting it to verifying
    const resolvedAtBefore = new Date(now.getTime() - 60_000);
    const { db: alreadyResolvedDb, remaining: alreadyResolvedRemaining } = makeChainMockDb([
      {
        op: 'select',
        result: [{ id: 9, orgId: 'org-a', runtimeUid: 'rt-code', machineName: 'box' }],
      },
      {
        op: 'select',
        result: [
          {
            id: 121,
            jobUid: 'job_fix_already_resolved',
            orgId: 'org-a',
            siteId: 10,
            kind: 'fix_issue',
            issueId: 45,
            status: 'running',
            claimedByRuntimeId: 9,
            leaseToken: fixLeaseToken,
            leaseExpiresAt: new Date(now.getTime() + 600_000),
            createdAt: now,
            updatedAt: now,
          },
        ],
      },
      {
        op: 'select',
        result: [
          {
            issue: {
              id: 45,
              issueUid: 'iss_45',
              orgId: 'org-a',
              siteId: 10,
              kind: 'url_probe',
              severity: 'warning',
              fingerprint: 'url_probe:test2',
              title: 'Probe fail',
              summary: 'Summary',
              status: 'resolved',
              resolvedAt: resolvedAtBefore,
              verificationMode: 'manual',
              evidenceJson: {},
              createdAt: now,
              updatedAt: now,
            },
            siteName: 'Site A',
            siteDomain: 'site-a.example',
            siteLogoUrl: null,
          },
        ],
      },
      {
        op: 'select',
        result: [
          {
            issue: {
              id: 45,
              issueUid: 'iss_45',
              orgId: 'org-a',
              siteId: 10,
              kind: 'url_probe',
              severity: 'warning',
              fingerprint: 'url_probe:test2',
              title: 'Probe fail',
              summary: 'Summary',
              status: 'resolved',
              resolvedAt: resolvedAtBefore,
              verificationMode: 'manual',
              evidenceJson: {},
              createdAt: now,
              updatedAt: now,
            },
            siteName: 'Site A',
            siteDomain: 'site-a.example',
            siteLogoUrl: null,
          },
        ],
      },
      {
        op: 'update',
        result: [
          {
            id: 121,
            jobUid: 'job_fix_already_resolved',
            orgId: 'org-a',
            siteId: 10,
            kind: 'fix_issue',
            issueId: 45,
            status: 'completed',
            claimedByRuntimeId: 9,
            resultPrUrl: 'https://github.com/arcolabs/site-a/pull/2',
            resultSummary: 'Fixed after operator resolved',
            createdAt: now,
            updatedAt: now,
          },
        ],
      },
    ]);
    const resolvedPreserveOut = await completeAgentJob(alreadyResolvedDb, {
      orgId: 'org-a',
      jobUid: 'job_fix_already_resolved',
      runtimeUid: 'rt-code',
      leaseToken: fixLeaseToken,
      status: 'completed',
      prUrl: 'https://github.com/arcolabs/site-a/pull/2',
      summary: 'Fixed after operator resolved',
    });
    expect(resolvedPreserveOut.job.status).toBe('completed');
    expect(resolvedPreserveOut.issue?.status).toBe('resolved');
    expect(resolvedPreserveOut.issue?.resolved_at).toBe(resolvedAtBefore.toISOString());
    expect(alreadyResolvedRemaining()).toBe(0);
  });

  test('claimNextAgentJob fails closed for unowned fix_issue claims while preserving draft_reply and enforces dispatch_policy in SQL', async () => {
    // 1. Unowned runtime requesting only fix_issue -> 403 runtime_owner_required
    const { db: unownedFixOnlyDb } = makeChainMockDb([
      {
        op: 'select',
        result: [
          {
            id: 20,
            orgId: 'org-a',
            siteId: null,
            siteIdsJson: [],
            ownershipScope: 'org',
            ownerUserId: null,
            dispatchPolicy: 'workspace',
            allowedDispatcherUserIdsJson: [],
            runtimeUid: 'rt-unowned',
            machineName: 'legacy-box',
            capabilitiesJson: ['draft_reply', 'fix_issue'],
            boundDomainsJson: ['site-a.example'],
            status: 'online',
          },
        ],
      },
      { op: 'update', result: [{ id: 20 }] },
      { op: 'update', result: [] },
    ]);
    await expect(
      claimNextAgentJob(unownedFixOnlyDb, {
        orgId: 'org-a',
        runtimeUid: 'rt-unowned',
        kinds: ['fix_issue'],
      }),
    ).rejects.toMatchObject({ code: 'runtime_owner_required', httpStatus: 403 });

    // 2. Unowned runtime polling ['draft_reply', 'fix_issue'] omits fix_issue clause and preserves draft_reply
    let capturedUnownedSql = '';
    const dialect = new PgDialect();
    const { db: unownedMixedDb } = makeChainMockDb([
      {
        op: 'select',
        result: [
          {
            id: 21,
            orgId: 'org-a',
            siteId: null,
            siteIdsJson: [],
            ownershipScope: 'org',
            ownerUserId: null,
            dispatchPolicy: 'workspace',
            allowedDispatcherUserIdsJson: [],
            runtimeUid: 'rt-unowned-mixed',
            machineName: 'legacy-box',
            capabilitiesJson: ['draft_reply', 'fix_issue'],
            boundDomainsJson: ['site-a.example'],
            status: 'online',
          },
        ],
      },
      { op: 'update', result: [{ id: 21 }] },
      { op: 'update', result: [] },
    ]);
    unownedMixedDb.execute = async (q: SQL) => {
      capturedUnownedSql = dialect.sqlToQuery(q).sql;
      return [];
    };
    expect(
      await claimNextAgentJob(unownedMixedDb, {
        orgId: 'org-a',
        runtimeUid: 'rt-unowned-mixed',
        kinds: ['draft_reply', 'fix_issue'],
      }),
    ).toBeNull();
    expect(capturedUnownedSql).toContain("j.kind = 'draft_reply'");
    expect(capturedUnownedSql).not.toContain("j.kind = 'fix_issue'");

    // 3. Owned private runtime enforces dispatched_by_user_id = ownerUserId in SQL even when target_runtime_id IS NULL
    let capturedPrivateSql = '';
    let capturedPrivateParams: unknown[] = [];
    const { db: ownedPrivateDb } = makeChainMockDb([
      {
        op: 'select',
        result: [
          {
            id: 22,
            orgId: 'org-a',
            siteId: 10,
            siteIdsJson: [10],
            ownershipScope: 'site',
            ownerUserId: 'user-owner-1',
            dispatchPolicy: 'private',
            allowedDispatcherUserIdsJson: [],
            runtimeUid: 'rt-owned-priv',
            machineName: 'bob-box',
            capabilitiesJson: ['fix_issue'],
            boundDomainsJson: ['site-a.example'],
            status: 'online',
          },
        ],
      },
      { op: 'update', result: [{ id: 22 }] },
      { op: 'update', result: [] },
    ]);
    ownedPrivateDb.execute = async (q: SQL) => {
      const rendered = dialect.sqlToQuery(q);
      capturedPrivateSql = rendered.sql;
      capturedPrivateParams = rendered.params;
      return [];
    };
    expect(
      await claimNextAgentJob(ownedPrivateDb, {
        orgId: 'org-a',
        runtimeUid: 'rt-owned-priv',
        apiKeyCreatedByUserId: 'user-owner-1',
        kinds: ['fix_issue'],
        siteConstraints: [10],
      }),
    ).toBeNull();
    expect(capturedPrivateSql).toContain('j.dispatched_by_user_id =');
    expect(capturedPrivateParams).toContain('user-owner-1');

    // 4. Non-owner credential and unattributed legacy key are rejected with 403 runtime_owner_mismatch
    for (const callerUserId of ['user-intruder-2', null] as const) {
      const { db: intruderClaimDb } = makeChainMockDb([
        {
          op: 'select',
          result: [
            {
              id: 22,
              orgId: 'org-a',
              siteId: 10,
              siteIdsJson: [10],
              ownershipScope: 'site',
              ownerUserId: 'user-owner-1',
              dispatchPolicy: 'private',
              allowedDispatcherUserIdsJson: [],
              runtimeUid: 'rt-owned-priv',
              machineName: 'bob-box',
              capabilitiesJson: ['fix_issue'],
              boundDomainsJson: ['site-a.example'],
              status: 'online',
            },
          ],
        },
      ]);
      await expect(
        claimNextAgentJob(intruderClaimDb, {
          orgId: 'org-a',
          runtimeUid: 'rt-owned-priv',
          apiKeyCreatedByUserId: callerUserId,
          kinds: ['fix_issue'],
        }),
      ).rejects.toMatchObject({ code: 'runtime_owner_mismatch', httpStatus: 403 });
    }

    // 5. Unattributed key cannot heartbeat an already-owned runtime (403 runtime_owner_mismatch)
    const { db: legacyOnOwnedHbDb } = makeChainMockDb([
      {
        op: 'select',
        result: [
          {
            id: 22,
            orgId: 'org-a',
            siteId: null,
            siteIdsJson: [],
            ownershipScope: 'org',
            ownerUserId: 'user-owner-1',
            dispatchPolicy: 'private',
            allowedDispatcherUserIdsJson: [],
            runtimeUid: 'rt-owned-priv',
            boundDomainsJson: [],
          },
        ],
      },
    ]);
    await expect(
      heartbeatAgentRuntime(legacyOnOwnedHbDb, {
        orgId: 'org-a',
        runtimeUid: 'rt-owned-priv',
        machineName: 'bob-box',
        capabilities: ['draft_reply'],
        apiKeyCreatedByUserId: null,
        status: 'online',
      }),
    ).rejects.toMatchObject({ code: 'runtime_owner_mismatch', httpStatus: 403 });

    // 6. Active lease endpoints (complete/log) reject non-owner credentials with 403 runtime_owner_mismatch
    for (const callerUserId of ['user-intruder-2', null] as const) {
      const { db: intruderLogDb } = makeChainMockDb([
        {
          op: 'select',
          result: [
            { id: 22, orgId: 'org-a', ownerUserId: 'user-owner-1', runtimeUid: 'rt-owned-priv' },
          ],
        },
      ]);
      await expect(
        reportAgentJobLog(intruderLogDb, {
          orgId: 'org-a',
          jobUid: 'job_owned_1',
          runtimeUid: 'rt-owned-priv',
          leaseToken: 'lease_secret',
          logTail: 'hi',
          apiKeyCreatedByUserId: callerUserId,
        }),
      ).rejects.toMatchObject({ code: 'runtime_owner_mismatch', httpStatus: 403 });

      const { db: intruderCompleteDb } = makeChainMockDb([
        {
          op: 'select',
          result: [
            { id: 22, orgId: 'org-a', ownerUserId: 'user-owner-1', runtimeUid: 'rt-owned-priv' },
          ],
        },
      ]);
      await expect(
        completeAgentJob(intruderCompleteDb, {
          orgId: 'org-a',
          jobUid: 'job_owned_1',
          runtimeUid: 'rt-owned-priv',
          leaseToken: 'lease_secret',
          status: 'failed',
          apiKeyCreatedByUserId: callerUserId,
        }),
      ).rejects.toMatchObject({ code: 'runtime_owner_mismatch', httpStatus: 403 });
    }

    // 7. Member heartbeat on an existing unowned legacy runtime NEVER silently backfills ownerUserId
    const nowLegacy = new Date();
    let legacyUpdatePatch: Record<string, unknown> | undefined;
    const { db: unownedHbNoTakeoverDb, remaining: unownedHbNoTakeoverRemaining } = makeChainMockDb([
      {
        op: 'select',
        result: [
          {
            id: 23,
            orgId: 'org-a',
            siteId: 10,
            siteIdsJson: [10],
            ownershipScope: 'site',
            ownerUserId: null,
            dispatchPolicy: 'workspace',
            allowedDispatcherUserIdsJson: [],
            runtimeUid: 'rt-legacy-unowned',
            boundDomainsJson: [],
          },
        ],
      },
      {
        op: 'update',
        result: [
          {
            id: 23,
            orgId: 'org-a',
            siteId: 10,
            siteIdsJson: [10],
            ownershipScope: 'site',
            ownerUserId: null,
            dispatchPolicy: 'workspace',
            allowedDispatcherUserIdsJson: [],
            runtimeUid: 'rt-legacy-unowned',
            machineName: 'legacy-daemon',
            capabilitiesJson: ['draft_reply'],
            boundDomainsJson: [],
            driver: null,
            status: 'online',
            lastHeartbeatAt: nowLegacy,
            createdAt: nowLegacy,
            updatedAt: nowLegacy,
          },
        ],
      },
    ]);
    const origNoTakeoverUpdate = unownedHbNoTakeoverDb.update;
    unownedHbNoTakeoverDb.update = () => {
      const b = origNoTakeoverUpdate();
      const origSet = b.set;
      b.set = (patch: Record<string, unknown>) => {
        legacyUpdatePatch = patch;
        return origSet(patch);
      };
      return b;
    };
    const hbResNoTakeover = await heartbeatAgentRuntime(unownedHbNoTakeoverDb, {
      orgId: 'org-a',
      runtimeUid: 'rt-legacy-unowned',
      machineName: 'legacy-daemon',
      capabilities: ['draft_reply'],
      apiKeyCreatedByUserId: 'user-member-b',
      status: 'online',
    });
    expect('ownerUserId' in (legacyUpdatePatch ?? {})).toBe(false);
    expect(hbResNoTakeover.owner_user_id).toBeNull();
    expect(unownedHbNoTakeoverRemaining()).toBe(0);
  });

  test('claimNextAgentJob resolves Discord speaker identity from latest inbound dc_user_id, never thread starter', async () => {
    const dialect = new PgDialect();
    const now = new Date('2026-12-26T12:00:00.000Z');

    async function runScenario(
      dcLinkRow: {
        id: number;
        productUserId: number | null;
        email: string | null;
      } | null,
    ) {
      const dossierSqlQueries: Array<{ sql: string; params: unknown[] }> = [];
      let executeCall = 0;

      const db: any = {
        async transaction(fn: (tx: any) => Promise<any>) {
          return fn(db);
        },
        async execute(q: SQL) {
          executeCall += 1;
          if (executeCall === 1) {
            return [
              {
                id: 901,
                site_id: 10,
                thread_id: 50,
                trigger_message_id: 602,
                kind: 'draft_reply',
                source: 'manual_override',
              },
            ];
          }
          const rendered = dialect.sqlToQuery(q);
          dossierSqlQueries.push(rendered);
          return [];
        },
        update() {
          const ch: any = {
            set: () => ch,
            where: () => ch,
            returning: async () => [
              {
                id: 901,
                jobUid: 'job_dc_multi',
                orgId: 'org-a',
                siteId: 10,
                threadId: 50,
                issueId: null,
                kind: 'draft_reply',
                status: 'claimed',
                source: 'manual_override',
                triggerMessageId: 602,
                coveredMessageId: 602,
                claimedByRuntimeId: 5,
                leaseToken: 'tok_m602',
                leaseExpiresAt: new Date(now.getTime() + 60_000),
                attempts: 1,
                maxAttempts: 3,
                priority: 100,
                createdAt: now,
                updatedAt: now,
              },
            ],
            then: (resolve: (v: unknown) => unknown) => Promise.resolve(undefined).then(resolve),
          };
          return ch;
        },
        select(cols?: Record<string, any>) {
          let table = '';
          const ch: any = {
            from(tbl: unknown) {
              table = String((tbl as any)?.[Symbol.for('drizzle:Name')] ?? '');
              return ch;
            },
            leftJoin: () => ch,
            where: () => ch,
            orderBy: () => ch,
            limit: async () => {
              if (table === 'agent_runtimes') {
                return [
                  {
                    id: 5,
                    orgId: 'org-a',
                    siteId: 10,
                    siteIdsJson: [10],
                    ownershipScope: 'site',
                    ownerUserId: null,
                    dispatchPolicy: 'workspace',
                    allowedDispatcherUserIdsJson: [],
                    runtimeUid: 'rt-dc-1',
                    machineName: 'box',
                    capabilitiesJson: ['draft_reply'],
                    boundDomainsJson: ['example.org'],
                    status: 'online',
                  },
                ];
              }
              if (table === 'sites') {
                return [{ id: 10, name: 'Example', domain: 'example.org', logoUrl: null }];
              }
              if (table === 'inbox_threads') {
                return [
                  {
                    id: 50,
                    siteId: 10,
                    channel: 'discord',
                    visibility: 'public_group',
                    subject: 'Multi-user thread',
                    status: 'open',
                    externalSenderId: 'userA_verified',
                    externalSenderHandle: '@alice_verified',
                    linkedProductUserId: 111,
                    participantEmailsJson: ['alice@example.com'],
                    tgBotId: null,
                    tgUserId: null,
                    tgUsername: null,
                  },
                ];
              }
              if (table === 'inbox_messages') {
                if (cols && 'id' in cols && Object.keys(cols).length === 1) {
                  return [{ id: 602 }];
                }
                return [
                  {
                    id: 602,
                    direction: 'inbound',
                    fromEmail: null,
                    fromName: '@bob',
                    subject: 'Re: Multi-user thread',
                    bodyText: 'Can you check my account?',
                    receivedAt: now,
                    attachmentsJson: [],
                    channelMetaJson: { dc_user_id: 'userB', dc_username: 'bob_replier' },
                  },
                  {
                    id: 601,
                    direction: 'inbound',
                    fromEmail: null,
                    fromName: '@alice_verified',
                    subject: 'Multi-user thread',
                    bodyText: 'Starting this thread',
                    receivedAt: new Date(now.getTime() - 10_000),
                    attachmentsJson: [],
                    channelMetaJson: {
                      dc_user_id: 'userA_verified',
                      dc_username: 'alice_verified',
                    },
                  },
                ];
              }
              if (table === 'discord_customer_links') {
                return dcLinkRow ? [dcLinkRow] : [];
              }
              return [];
            },
            then: (resolve: (v: unknown) => unknown) => Promise.resolve([]).then(resolve),
          };
          return ch;
        },
      };

      const res = await claimNextAgentJob(db, {
        orgId: 'org-a',
        runtimeUid: 'rt-dc-1',
        kinds: ['draft_reply'],
        siteConstraints: [10],
      });
      return { res, dossierSqlQueries };
    }

    // 1. Unverified User B in verified User A's thread MUST get unverified state + null context
    const unverified = await runScenario(null);
    if (!unverified.res || !('thread' in unverified.res)) {
      throw new Error('Expected draft_reply payload with thread');
    }
    const unverifiedThread = unverified.res.thread as Record<string, unknown>;
    expect(unverifiedThread.discord_user_id).toBe('userB');
    expect(unverifiedThread.discord_username).toBe('bob_replier');
    expect(unverifiedThread.discord_verified).toBe(false);
    expect(unverified.res.context).toBeNull();
    expect(unverified.res.visibility_redlines).toEqual(
      expect.arrayContaining([expect.stringContaining('UNVERIFIED DISCORD USER')]),
    );
    expect(unverified.dossierSqlQueries).toHaveLength(0);

    // 2. Verified User B in verified User A's thread MUST query User B's dossier, NEVER User A's
    const verifiedB = await runScenario({
      id: 77,
      productUserId: 222,
      email: 'bob@example.com',
    });
    if (!verifiedB.res || !('thread' in verifiedB.res)) {
      throw new Error('Expected draft_reply payload with thread');
    }
    const verifiedBThread = verifiedB.res.thread as Record<string, unknown>;
    expect(verifiedBThread.discord_user_id).toBe('userB');
    expect(verifiedBThread.discord_verified).toBe(true);
    const allParams = verifiedB.dossierSqlQueries.flatMap((q) => q.params);
    expect(allParams).toContain('bob@example.com');
    expect(allParams).not.toContain('alice@example.com');
    expect(allParams).not.toContain(111);
  });

  test('claimNextAgentJob preserves web_widget channel, gates guest context, and emits unverified guest redline', async () => {
    const dialect = new PgDialect();
    const now = new Date('2026-12-30T12:00:00.000Z');

    async function runWidgetScenario(input: {
      externalUserId: string;
      channelContextJson: Record<string, unknown>;
      participantEmailsJson: string[];
    }) {
      const dossierSqlQueries: Array<{ sql: string; params: unknown[] }> = [];
      let executeCalls = 0;

      const db: any = {
        async transaction(fn: (tx: any) => Promise<any>) {
          return fn(db);
        },
        async execute(q: any) {
          executeCalls += 1;
          if (executeCalls === 1) {
            return [
              {
                id: 801,
                site_id: 10,
                thread_id: 60,
                trigger_message_id: 701,
                kind: 'draft_reply',
                source: 'manual_override',
              },
            ];
          }
          if (q && typeof q === 'object') {
            dossierSqlQueries.push(dialect.sqlToQuery(q));
          }
          return [];
        },
        update() {
          const ch: any = {
            set: () => ch,
            where: () => ch,
            returning: async () => [
              {
                id: 801,
                jobUid: 'job_ww_1',
                orgId: 'org-a',
                siteId: 10,
                threadId: 60,
                issueId: null,
                kind: 'draft_reply',
                status: 'claimed',
                source: 'manual_override',
                triggerMessageId: 701,
                coveredMessageId: 701,
                claimedByRuntimeId: 6,
                leaseToken: 'tok_m701',
                leaseExpiresAt: new Date(now.getTime() + 60_000),
                attempts: 1,
                maxAttempts: 3,
                priority: 100,
                createdAt: now,
                updatedAt: now,
              },
            ],
            then: (resolve: (v: unknown) => unknown) => Promise.resolve(undefined).then(resolve),
          };
          return ch;
        },
        select(cols?: Record<string, any>) {
          let table = '';
          const ch: any = {
            from(tbl: unknown) {
              table = String((tbl as any)?.[Symbol.for('drizzle:Name')] ?? '');
              return ch;
            },
            leftJoin: () => ch,
            where(expr: any) {
              if (table === 'stripe_customers' || table === 'inbox_threads') {
                if (table === 'stripe_customers' && expr) {
                  dossierSqlQueries.push(dialect.sqlToQuery(expr));
                }
              }
              return ch;
            },
            orderBy: () => ch,
            limit: async () => {
              if (table === 'agent_runtimes') {
                return [
                  {
                    id: 6,
                    orgId: 'org-a',
                    siteId: 10,
                    siteIdsJson: [10],
                    ownershipScope: 'site',
                    ownerUserId: null,
                    dispatchPolicy: 'workspace',
                    allowedDispatcherUserIdsJson: [],
                    runtimeUid: 'rt-ww-1',
                    machineName: 'box',
                    capabilitiesJson: ['draft_reply'],
                    boundDomainsJson: ['example.org'],
                    status: 'online',
                  },
                ];
              }
              if (table === 'sites') {
                return [{ id: 10, name: 'Example', domain: 'example.org', logoUrl: null }];
              }
              if (table === 'inbox_threads') {
                return [
                  {
                    id: 60,
                    siteId: 10,
                    channel: 'web_widget',
                    visibility: 'private',
                    subject: 'Billing question',
                    status: 'open',
                    externalUserId: input.externalUserId,
                    channelContextJson: input.channelContextJson,
                    linkedProductUserId: null,
                    participantEmailsJson: input.participantEmailsJson,
                    tgBotId: null,
                    tgUserId: null,
                    tgUsername: null,
                  },
                ];
              }
              if (table === 'inbox_messages') {
                if (cols && 'id' in cols && Object.keys(cols).length === 1) {
                  return [{ id: 701 }];
                }
                return [
                  {
                    id: 701,
                    direction: 'inbound',
                    fromEmail: String(input.channelContextJson.user_email ?? ''),
                    fromName: 'Visitor',
                    subject: 'Billing question',
                    bodyText: 'Refund my order please',
                    receivedAt: now,
                    attachmentsJson: [],
                    channelMetaJson: { widget_id: 10 },
                  },
                ];
              }
              return [];
            },
            then: (resolve: (v: unknown) => unknown) => Promise.resolve([]).then(resolve),
          };
          return ch;
        },
      };

      const res = await claimNextAgentJob(db, {
        orgId: 'org-a',
        runtimeUid: 'rt-ww-1',
        kinds: ['draft_reply'],
        siteConstraints: [10],
      });
      return { res, dossierSqlQueries };
    }

    // 1. Unverified guest widget thread preserves channel='web_widget', returns null context, and warns model
    const guest = await runWidgetScenario({
      externalUserId: 'guest:0123456789abcdef0123456789abcdef',
      channelContextJson: {
        widget_id: 10,
        user_email: 'victim@example.com',
        guest: true,
        email_verified: false,
      },
      participantEmailsJson: [],
    });
    if (!guest.res || !('thread' in guest.res)) {
      throw new Error('Expected draft_reply payload with thread');
    }
    expect(guest.res.thread.channel).toBe('web_widget');
    expect(guest.res.thread.widget_verified).toBe(false);
    expect(guest.res.context).toBeNull();
    expect(guest.res.visibility_redlines).toEqual(
      expect.arrayContaining([expect.stringContaining('UNVERIFIED WEB WIDGET GUEST')]),
    );
    expect(guest.dossierSqlQueries).toHaveLength(0);

    // 2. Authenticated HMAC widget thread preserves channel='web_widget', widget_verified=true, and queries dossier
    const verified = await runWidgetScenario({
      externalUserId: 'usr_42',
      channelContextJson: {
        widget_id: 10,
        user_email: 'alice@example.com',
      },
      participantEmailsJson: ['alice@example.com'],
    });
    if (!verified.res || !('thread' in verified.res)) {
      throw new Error('Expected draft_reply payload with thread');
    }
    expect(verified.res.thread.channel).toBe('web_widget');
    expect(verified.res.thread.widget_verified).toBe(true);
    expect(verified.res.visibility_redlines).not.toEqual(
      expect.arrayContaining([expect.stringContaining('UNVERIFIED WEB WIDGET GUEST')]),
    );
    expect(verified.dossierSqlQueries.flatMap((q) => q.params)).toContain('alice@example.com');
  });
});
