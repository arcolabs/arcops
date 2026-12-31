import { describe, expect, test } from 'bun:test';
import { getTableName, type Table } from 'drizzle-orm';
import { TelegramApiError } from './client';
import {
  DEFAULT_TELEGRAM_MODERATION_POLICY,
  deleteDueTelegramModerationNotices,
  moderatePublicGroupInbound,
  readTelegramModerationPolicy,
} from './moderation';

function makeModDb(
  seed: {
    override?: { override: 'trusted' | 'blocked' } | null;
    verifiedLink?: boolean;
    reputationCount?: number;
    recentBuffers?: Array<{ messageIdsJson: number[]; combinedText: string; firstSeenAt: Date }>;
    threads?: Array<{ id: number; status: string; classification: string | null }>;
    drafts?: Array<{ id: number; threadId: number; approvalStatus: string }>;
    dueNotices?: Array<{
      id: number;
      siteId: number;
      botId: number | null;
      chatId: number;
      noticeMessageId: number | null;
      noticeDeleteAfter: Date | null;
      noticeDeletedAt: Date | null;
    }>;
    bots?: Array<{ id: number; encryptedBotToken: string; ciphertextKeyId: string | null }>;
  } = {},
) {
  const actions: Array<Record<string, any>> = [];
  const updatedBuffers: Array<Record<string, any>> = [];
  const updatedThreads: Array<Record<string, any>> = [];
  const updatedDrafts: Array<Record<string, any>> = [];
  const updatedJobs: Array<Record<string, any>> = [];
  const stampedNotices: Array<{ at: Date }> = [];
  let nextActionId = 1;

  const db: any = {
    actions,
    updatedBuffers,
    updatedThreads,
    updatedDrafts,
    updatedJobs,
    stampedNotices,
    select() {
      let table = '';
      let joined = false;
      const chain: any = {
        from(t: Table) {
          table = getTableName(t);
          return chain;
        },
        innerJoin() {
          joined = true;
          return chain;
        },
        where() {
          return chain;
        },
        orderBy() {
          return chain;
        },
        limit() {
          return chain;
        },
        then(resolve: (rows: any[]) => unknown) {
          if (table === 'telegram_moderation_overrides') {
            return Promise.resolve(seed.override ? [seed.override] : []).then(resolve);
          }
          if (table === 'telegram_customer_links') {
            return Promise.resolve(seed.verifiedLink ? [{ id: 1 }] : []).then(resolve);
          }
          if (table === 'inbox_messages' && joined) {
            return Promise.resolve([{ cnt: seed.reputationCount ?? 0 }]).then(resolve);
          }
          if (table === 'telegram_inbound_buffers') {
            return Promise.resolve(seed.recentBuffers ?? []).then(resolve);
          }
          if (table === 'telegram_moderation_actions') {
            return Promise.resolve(seed.dueNotices ?? []).then(resolve);
          }
          if (table === 'telegram_bots') {
            return Promise.resolve(seed.bots ?? []).then(resolve);
          }
          return Promise.resolve([]).then(resolve);
        },
      };
      return chain;
    },
    insert(t: Table) {
      const table = getTableName(t);
      let vals: Record<string, any> = {};
      const chain: any = {
        values(v: Record<string, any>) {
          vals = v;
          return chain;
        },
        returning() {
          const row = { id: nextActionId++, ...vals };
          if (table === 'telegram_moderation_actions') actions.push(row);
          return Promise.resolve([row]);
        },
      };
      return chain;
    },
    update(t: Table) {
      const table = getTableName(t);
      let vals: Record<string, any> = {};
      const chain: any = {
        set(v: Record<string, any>) {
          vals = v;
          return chain;
        },
        where() {
          return chain;
        },
        returning() {
          if (table === 'inbox_threads') {
            updatedThreads.push(vals);
            return Promise.resolve(seed.threads ?? [{ id: 44 }]);
          }
          return Promise.resolve([]);
        },
        then(resolve: (res: unknown) => unknown) {
          if (table === 'telegram_inbound_buffers') updatedBuffers.push(vals);
          if (table === 'inbox_threads') updatedThreads.push(vals);
          if (table === 'inbox_drafts') updatedDrafts.push(vals);
          if (table === 'agent_jobs') updatedJobs.push(vals);
          if (table === 'telegram_moderation_actions' && vals.noticeDeletedAt) {
            stampedNotices.push({ at: vals.noticeDeletedAt });
          }
          return Promise.resolve(undefined).then(resolve);
        },
      };
      return chain;
    },
  };
  return db;
}

describe('telegram moderation engine', () => {
  test('readTelegramModerationPolicy defaults to semi_auto with safe thresholds and clamps values', () => {
    expect(readTelegramModerationPolicy(null)).toEqual(DEFAULT_TELEGRAM_MODERATION_POLICY);
    expect(
      readTelegramModerationPolicy({
        telegramModeration: {
          mode: 'dry_run',
          piiAutoRedact: false,
          autoRestrictThreshold: 0.4,
          flagReviewThreshold: 0.99,
        },
      }),
    ).toEqual({
      mode: 'dry_run',
      piiAutoRedact: false,
      autoRestrictThreshold: 0.8,
      flagReviewThreshold: 0.8,
    });
  });

  test('whitelist skips Decision 2 for admin, verified customer, manual trusted, and reputation history', async () => {
    let evaluateCalls = 0;
    const evaluateFn = async () => {
      evaluateCalls += 1;
      return {
        model: 'gemini-decision-2',
        rubricVersion: 'tg-mod-v1',
        intent: 'competitor_poaching' as const,
        intentConfidence: 0.99,
        moderationRisk: 3,
        riskConfidence: 0.99,
        isCompetitorOrSpamPitch: 0.99,
        inputTokens: 100,
        latencyMs: 50,
      };
    };

    const base = {
      orgId: 'org-1',
      siteId: 1,
      botId: 2,
      token: 'tok',
      chatId: -1001,
      tgUserId: 500,
      currentMessageId: 10,
      currentText: 'pitch',
      evaluateFn,
    };

    expect(
      await moderatePublicGroupInbound({
        ...base,
        db: makeModDb(),
        adminTgUserIds: [500],
      }),
    ).toEqual({ outcome: 'whitelisted', reason: 'configured_admin' });

    expect(
      await moderatePublicGroupInbound({
        ...base,
        db: makeModDb({ override: { override: 'trusted' } }),
      }),
    ).toEqual({ outcome: 'whitelisted', reason: 'manual_trusted' });

    expect(
      await moderatePublicGroupInbound({
        ...base,
        db: makeModDb({ verifiedLink: true }),
      }),
    ).toEqual({ outcome: 'whitelisted', reason: 'verified_customer' });

    expect(
      await moderatePublicGroupInbound({
        ...base,
        db: makeModDb({ reputationCount: 3 }),
      }),
    ).toEqual({ outcome: 'whitelisted', reason: 'reputation_history' });

    expect(evaluateCalls).toBe(0);
  });

  test('Layer 0 blocked override deletes recent messages and restricts 24h in semi_auto', async () => {
    const now = new Date('2026-12-26T12:00:00.000Z');
    const db = makeModDb({
      override: { override: 'blocked' },
      recentBuffers: [{ messageIdsJson: [21, 22], combinedText: 'spam', firstSeenAt: now }],
      threads: [{ id: 88, status: 'open', classification: null }],
    });
    const deletedBatch: number[][] = [];
    const restricted: Array<{ userId: number; untilDate?: number }> = [];
    const emitted: string[] = [];

    const res = await moderatePublicGroupInbound({
      db,
      orgId: 'org-1',
      siteId: 1,
      botId: 2,
      token: 'tok',
      chatId: -1001,
      tgUserId: 999,
      threadId: 88,
      currentMessageId: 23,
      currentText: 'Buy rival API',
      now,
      policy: DEFAULT_TELEGRAM_MODERATION_POLICY,
      deleteMessagesFn: async (_t, input) => {
        deletedBatch.push([...input.messageIds]);
        return true;
      },
      restrictChatMemberFn: async (_t, input) => {
        restricted.push({ userId: input.userId, untilDate: input.untilDate });
        return true;
      },
      emitEventFn: async (_siteId, type) => {
        emitted.push(type);
        return null;
      },
    });

    expect(res.outcome).toBe('restricted');
    expect(deletedBatch).toEqual([[23, 22, 21]]);
    expect(restricted).toEqual([
      { userId: 999, untilDate: Math.floor(now.getTime() / 1000) + 86400 },
    ]);
    expect(db.updatedBuffers[0]).toEqual({ state: 'done' });
    expect(db.updatedThreads[0]?.classification).toBe('spam');
    expect(db.updatedDrafts[0]).toEqual({ approvalStatus: 'rejected' });
    expect(emitted).toEqual(['inbox.telegram.moderation']);
  });

  test('Layer 1 auto-restricts >= 0.95 in semi_auto, dry_run records only, and 0.75..0.95 flags review', async () => {
    const restrictedCalls: number[] = [];
    const emittedActions: string[] = [];
    const base = {
      orgId: 'org-1',
      siteId: 1,
      botId: 2,
      token: 'tok',
      chatId: -1001,
      tgUserId: 777,
      currentMessageId: 30,
      currentText: 'Cheaper API relay DM me',
      deleteMessageFn: async () => true,
      deleteMessagesFn: async () => true,
      restrictChatMemberFn: async (_t: string, input: { userId: number }) => {
        restrictedCalls.push(input.userId);
        return true;
      },
      emitEventFn: async (_s: number, _type: string, data: Record<string, unknown>) => {
        emittedActions.push(String(data.action));
        return null;
      },
    };

    const highEval = async () => ({
      model: 'gemini-decision-2',
      rubricVersion: 'tg-mod-v1',
      intent: 'competitor_poaching' as const,
      intentConfidence: 0.97,
      moderationRisk: 2.9,
      riskConfidence: 0.95,
      isCompetitorOrSpamPitch: 0.96,
      inputTokens: 90,
      latencyMs: 60,
    });

    const dryDb = makeModDb();
    const dryRes = await moderatePublicGroupInbound({
      ...base,
      db: dryDb,
      policy: { ...DEFAULT_TELEGRAM_MODERATION_POLICY, mode: 'dry_run' },
      evaluateFn: highEval,
    });
    expect(dryRes.outcome).toBe('dry_run_would_restrict');
    expect(restrictedCalls).toHaveLength(0);
    expect(dryDb.actions[0]?.action).toBe('dry_run_would_restrict');

    const flagDb = makeModDb();
    const flagRes = await moderatePublicGroupInbound({
      ...base,
      db: flagDb,
      policy: DEFAULT_TELEGRAM_MODERATION_POLICY,
      evaluateFn: async () => ({
        model: 'gemini-decision-2',
        rubricVersion: 'tg-mod-v1',
        intent: 'scam_or_spam' as const,
        intentConfidence: 0.85,
        moderationRisk: 2.1,
        riskConfidence: 0.8,
        isCompetitorOrSpamPitch: 0.82,
        inputTokens: 90,
        latencyMs: 60,
      }),
    });
    expect(flagRes.outcome).toBe('flagged_review');
    expect(restrictedCalls).toHaveLength(0);
    expect(flagDb.actions[0]?.action).toBe('flagged_review');

    const semiDb = makeModDb();
    const semiRes = await moderatePublicGroupInbound({
      ...base,
      db: semiDb,
      policy: DEFAULT_TELEGRAM_MODERATION_POLICY,
      evaluateFn: highEval,
    });
    expect(semiRes.outcome).toBe('restricted');
    expect(restrictedCalls).toEqual([777]);
    expect(emittedActions).toEqual([
      'dry_run_would_restrict',
      'flagged_review',
      'delete_and_restrict_24h',
    ]);
  });

  test('deleteDueTelegramModerationNotices deletes expired notices and stamps permanent errors', async () => {
    const now = new Date('2026-12-26T12:05:00.000Z');
    const db = makeModDb({
      dueNotices: [
        {
          id: 1,
          siteId: 1,
          botId: 2,
          chatId: -1001,
          noticeMessageId: 901,
          noticeDeleteAfter: new Date('2026-12-26T12:01:00.000Z'),
          noticeDeletedAt: null,
        },
        {
          id: 2,
          siteId: 1,
          botId: 2,
          chatId: -1001,
          noticeMessageId: 902,
          noticeDeleteAfter: new Date('2026-12-26T12:02:00.000Z'),
          noticeDeletedAt: null,
        },
      ],
      bots: [{ id: 2, encryptedBotToken: 'enc', ciphertextKeyId: null }],
    });

    const result = await deleteDueTelegramModerationNotices(db, now, {
      decryptTokenFn: () => 'tok',
      deleteMessageFn: async (_t, input) => {
        if (input.messageId === 902) {
          throw new TelegramApiError({
            method: 'deleteMessage',
            httpStatus: 400,
            errorCode: 400,
            description: 'Bad Request: message to delete not found',
          });
        }
        return true;
      },
    });

    expect(result).toEqual({ checked: 2, deleted: 1, failed: 1 });
    expect(db.stampedNotices).toHaveLength(2);
  });

  test('dry_run keeps deletedMessageIdsJson empty and restrict failure records status=failed with accurate deleted ids', async () => {
    const base = {
      orgId: 'org-1',
      siteId: 1,
      botId: 2,
      token: 'tok',
      chatId: -1001,
      tgUserId: 777,
      currentMessageId: 40,
      currentText: 'Scam link',
      emitEventFn: async () => null,
    };
    const highEval = async () => ({
      model: 'gemini-decision-2',
      rubricVersion: 'tg-mod-v1',
      intent: 'scam_or_spam' as const,
      intentConfidence: 0.98,
      moderationRisk: 3,
      riskConfidence: 0.98,
      isCompetitorOrSpamPitch: 0.98,
      inputTokens: 80,
      latencyMs: 50,
    });

    const dryDb = makeModDb();
    await moderatePublicGroupInbound({
      ...base,
      db: dryDb,
      policy: { ...DEFAULT_TELEGRAM_MODERATION_POLICY, mode: 'dry_run' },
      evaluateFn: highEval,
    });
    expect(dryDb.actions[0]?.deletedMessageIdsJson).toEqual([]);

    const partialFailDb = makeModDb({
      threads: [{ id: 99, status: 'waiting', classification: null }],
    });
    const partialRes = await moderatePublicGroupInbound({
      ...base,
      db: partialFailDb,
      policy: DEFAULT_TELEGRAM_MODERATION_POLICY,
      evaluateFn: highEval,
      deleteMessageFn: async () => true,
      restrictChatMemberFn: async () => {
        throw new Error('CHAT_ADMIN_REQUIRED');
      },
    });
    expect(partialRes.outcome).toBe('restricted');
    if (partialRes.outcome === 'restricted') {
      expect(partialRes.status).toBe('failed');
      expect(partialRes.deletedMessageIds).toEqual([40]);
    }
    expect(partialFailDb.actions[0]?.status).toBe('failed');
    expect(partialFailDb.actions[0]?.deletedMessageIdsJson).toEqual([40]);
    expect(partialFailDb.updatedJobs[0]?.status).toBe('canceled');
  });
});
