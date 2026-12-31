import { describe, expect, mock, test } from 'bun:test';
import { getTableName, type Table } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { DiscordApiError } from './client';

mock.module('@/db/client', () => ({ db: {} }));
const {
  checkDiscordUserWhitelist,
  deleteDueDiscordModerationNotices,
  DEFAULT_DISCORD_MODERATION_POLICY,
  loadDiscordModerationPolicySafe,
  moderateDiscordPublicInbound,
  readDiscordModerationPolicy,
} = await import('./moderation');

const dialect = new PgDialect();

function makeMockDb(seed: {
  policies?: Array<Record<string, any>>;
  throwPolicy?: boolean;
  bots?: Array<Record<string, any>>;
  links?: Array<Record<string, any>>;
  overrides?: Array<Record<string, any>>;
  actions?: Array<Record<string, any>>;
  buffers?: Array<Record<string, any>>;
  threads?: Array<Record<string, any>>;
  messages?: Array<Record<string, any>>;
  drafts?: Array<Record<string, any>>;
  agentJobs?: Array<Record<string, any>>;
}) {
  const state = {
    policies: seed.policies ?? [],
    bots: seed.bots ?? [],
    links: seed.links ?? [],
    overrides: seed.overrides ?? [],
    actions: seed.actions ?? [],
    buffers: seed.buffers ?? [],
    threads: seed.threads ?? [],
    messages: seed.messages ?? [],
    drafts: seed.drafts ?? [],
    agentJobs: seed.agentJobs ?? [],
    nextId: 100,
  };

  function snakeToCamel(s: string): string {
    return s.replace(/_([a-z])/g, (_, ch) => ch.toUpperCase());
  }

  function rowsFor(name: string): Array<Record<string, any>> {
    switch (name) {
      case 'site_agent_policies':
        return state.policies;
      case 'discord_bots':
        return state.bots;
      case 'discord_customer_links':
        return state.links;
      case 'discord_moderation_overrides':
        return state.overrides;
      case 'discord_moderation_actions':
        return state.actions;
      case 'discord_inbound_buffers':
        return state.buffers;
      case 'inbox_threads':
        return state.threads;
      case 'inbox_messages':
        return state.messages;
      case 'inbox_drafts':
        return state.drafts;
      case 'agent_jobs':
        return state.agentJobs;
      default:
        return [];
    }
  }

  function matches(row: Record<string, any>, whereExpr: any): boolean {
    if (!whereExpr) return true;
    const { sql: rawSql, params } = dialect.sqlToQuery(whereExpr);
    for (const rawPart of rawSql.split(/\s+and\s+/i)) {
      const part = rawPart.replace(/^\(+|\)+$/g, '').trim();
      let m = part.match(/"([^"]+)"\."([^"]+)"\s*=\s*\$(\d+)$/);
      if (m) {
        if (row[snakeToCamel(m[2])] !== params[Number(m[3]) - 1]) return false;
        continue;
      }
      m = part.match(/channel_meta_json"->>'([^']+)'\s*=\s*\$(\d+)$/i);
      if (m) {
        if (row.channelMetaJson?.[m[1]] !== params[Number(m[2]) - 1]) return false;
        continue;
      }
      m = part.match(/"([^"]+)"\."([^"]+)"\s+is\s+not\s+null$/i);
      if (m) {
        const val = row[snakeToCamel(m[2])];
        if (val === null || val === undefined) return false;
        continue;
      }
      m = part.match(/"([^"]+)"\."([^"]+)"\s+is\s+null$/i);
      if (m) {
        const val = row[snakeToCamel(m[2])];
        if (val !== null && val !== undefined) return false;
        continue;
      }
      m = part.match(/"([^"]+)"\."([^"]+)"\s*<=\s*\$(\d+)$/);
      if (m) {
        const val = row[snakeToCamel(m[2])];
        if (new Date(val).getTime() > new Date(String(params[Number(m[3]) - 1])).getTime()) {
          return false;
        }
        continue;
      }
      m = part.match(/"([^"]+)"\."([^"]+)"\s*>=\s*\$(\d+)$/);
      if (m) {
        const val = row[snakeToCamel(m[2])];
        if (new Date(val).getTime() < new Date(String(params[Number(m[3]) - 1])).getTime()) {
          return false;
        }
        continue;
      }
      m = part.match(/"([^"]+)"\."([^"]+)"\s+in\s*\(([^)]+)\)$/i);
      if (m) {
        const vals = [...m[3].matchAll(/\$(\d+)/g)].map((x) => params[Number(x[1]) - 1]);
        if (!vals.includes(row[snakeToCamel(m[2])])) return false;
      }
    }
    return true;
  }

  const db: any = {
    state,
    select(proj?: Record<string, any>) {
      let table = '';
      let joined: string[] = [];
      let whereExpr: any = null;
      let limitN = Infinity;
      const chain: any = {
        from(t: Table) {
          table = getTableName(t);
          return chain;
        },
        innerJoin(t: Table) {
          joined.push(getTableName(t));
          return chain;
        },
        where(expr: any) {
          whereExpr = expr;
          return chain;
        },
        orderBy() {
          return chain;
        },
        limit(n: number) {
          limitN = n;
          return chain;
        },
        then(resolve: (rows: any[]) => unknown, reject?: (err: unknown) => unknown) {
          if (table === 'site_agent_policies' && seed.throwPolicy) {
            return Promise.reject(new Error('db timeout')).then(resolve, reject);
          }
          if (table === 'inbox_messages' && joined.includes('inbox_threads') && proj?.cnt) {
            const { params } = dialect.sqlToQuery(whereExpr);
            const targetUserId = params.find((p) => typeof p === 'string' && /^\d+$/.test(p));
            const cnt = state.messages.filter((m) => {
              const t = state.threads.find((tr) => tr.id === m.threadId);
              return (
                t &&
                t.channel === 'discord' &&
                t.classification !== 'spam' &&
                m.direction === 'inbound' &&
                (!targetUserId || m.channelMetaJson?.dc_user_id === targetUserId) &&
                String(m.bodyText ?? '').trim().length >= 15
              );
            }).length;
            return Promise.resolve([{ cnt }]).then(resolve);
          }
          return Promise.resolve(
            rowsFor(table)
              .filter((r) => matches(r, whereExpr))
              .slice(0, limitN),
          ).then(resolve);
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
          const row = { id: state.nextId++, ...vals };
          rowsFor(table).push(row);
          return Promise.resolve([row]);
        },
        then(resolve: (v: unknown) => unknown) {
          const row = { id: state.nextId++, ...vals };
          rowsFor(table).push(row);
          return Promise.resolve([row]).then(resolve);
        },
      };
      return chain;
    },
    update(t: Table) {
      const table = getTableName(t);
      let setVals: Record<string, any> = {};
      let whereExpr: any = null;
      const chain: any = {
        set(v: Record<string, any>) {
          setVals = v;
          return chain;
        },
        where(expr: any) {
          whereExpr = expr;
          return chain;
        },
        returning() {
          const updated: any[] = [];
          for (const r of rowsFor(table)) {
            if (matches(r, whereExpr)) {
              Object.assign(r, setVals);
              updated.push(r);
            }
          }
          return Promise.resolve(updated);
        },
        then(resolve: (v: unknown) => unknown) {
          for (const r of rowsFor(table)) {
            if (matches(r, whereExpr)) Object.assign(r, setVals);
          }
          return Promise.resolve(undefined).then(resolve);
        },
      };
      return chain;
    },
  };
  return db;
}

describe('Discord moderation policy, whitelist, Layer 0/1 enforcement & notice sweep', () => {
  test('readDiscordModerationPolicy defaults to semi_auto and clamps thresholds; loadDiscordModerationPolicySafe fails safe on DB error', async () => {
    expect(readDiscordModerationPolicy(null)).toEqual(DEFAULT_DISCORD_MODERATION_POLICY);
    expect(
      readDiscordModerationPolicy({
        discordModeration: {
          mode: 'dry_run',
          piiAutoRedact: false,
          autoTimeoutThreshold: 0.5,
          flagReviewThreshold: 0.99,
        },
      }),
    ).toEqual({
      mode: 'dry_run',
      piiAutoRedact: false,
      autoTimeoutThreshold: 0.8,
      flagReviewThreshold: 0.8,
    });

    const missing = await loadDiscordModerationPolicySafe(makeMockDb({}), 1);
    expect(missing.loadFailed).toBe(false);
    expect(missing.policy.mode).toBe('semi_auto');

    const failed = await loadDiscordModerationPolicySafe(makeMockDb({ throwPolicy: true }), 1);
    expect(failed.loadFailed).toBe(true);
    expect(failed.policy.mode).toBe('off');
    expect(failed.policy.piiAutoRedact).toBe(false);
  });

  test('checkDiscordUserWhitelist honors all 5-way whitelist paths', async () => {
    const emptyDb = makeMockDb({});
    expect(
      await checkDiscordUserWhitelist(emptyDb, {
        siteId: 1,
        discordUserId: '10',
        adminDiscordUserIds: ['10'],
      }),
    ).toEqual({ whitelisted: true, reason: 'admin_user' });

    expect(
      await checkDiscordUserWhitelist(emptyDb, {
        siteId: 1,
        discordUserId: '11',
        memberRoleIds: ['r_staff'],
        staffRoleIds: ['r_staff'],
      }),
    ).toEqual({ whitelisted: true, reason: 'staff_role' });

    expect(
      await checkDiscordUserWhitelist(emptyDb, {
        siteId: 1,
        discordUserId: '12',
        memberRoleIds: ['r_trust'],
        trustedRoleIds: ['r_trust'],
      }),
    ).toEqual({ whitelisted: true, reason: 'trusted_role' });

    expect(
      await checkDiscordUserWhitelist(emptyDb, {
        siteId: 1,
        discordUserId: '13',
        overrideRow: { override: 'trusted' },
      }),
    ).toEqual({ whitelisted: true, reason: 'manual_trusted' });

    const linkDb = makeMockDb({
      links: [{ id: 1, siteId: 1, discordUserId: '14', verified: true }],
    });
    expect(await checkDiscordUserWhitelist(linkDb, { siteId: 1, discordUserId: '14' })).toEqual({
      whitelisted: true,
      reason: 'verified_customer',
    });

    const repDb = makeMockDb({
      threads: [
        { id: 1, siteId: 1, channel: 'discord', externalSenderId: '15', classification: null },
      ],
      messages: [
        {
          threadId: 1,
          direction: 'inbound',
          bodyText: 'Helpful detailed question one!',
          channelMetaJson: { dc_user_id: '15' },
        },
        {
          threadId: 1,
          direction: 'inbound',
          bodyText: 'Helpful detailed question two!',
          channelMetaJson: { dc_user_id: '15' },
        },
        {
          threadId: 1,
          direction: 'inbound',
          bodyText: 'Helpful detailed question three!',
          channelMetaJson: { dc_user_id: '15' },
        },
      ],
    });
    expect(await checkDiscordUserWhitelist(repDb, { siteId: 1, discordUserId: '15' })).toEqual({
      whitelisted: true,
      reason: 'reputation_history',
    });

    // B1: User B's messages in User A's thread do NOT whitelist User A
    const multiUserDb = makeMockDb({
      threads: [
        { id: 2, siteId: 1, channel: 'discord', externalSenderId: '100', classification: null },
      ],
      messages: [
        {
          threadId: 2,
          direction: 'inbound',
          bodyText: 'Other user message number one!',
          channelMetaJson: { dc_user_id: '200' },
        },
        {
          threadId: 2,
          direction: 'inbound',
          bodyText: 'Other user message number two!',
          channelMetaJson: { dc_user_id: '200' },
        },
        {
          threadId: 2,
          direction: 'inbound',
          bodyText: 'Other user message number three!',
          channelMetaJson: { dc_user_id: '200' },
        },
      ],
    });
    expect(
      await checkDiscordUserWhitelist(multiUserDb, { siteId: 1, discordUserId: '100' }),
    ).toEqual({
      whitelisted: false,
      reason: null,
    });
  });

  test('Layer 0 blocked override executes dry_run without deleting and semi_auto with timeout', async () => {
    const db = makeMockDb({
      bots: [{ id: 20, siteId: 1, status: 'active', guildId: '200' }],
      overrides: [{ siteId: 1, discordUserId: '999', override: 'blocked' }],
    });
    const events: string[] = [];
    const dryRes = await moderateDiscordPublicInbound({
      db,
      orgId: 'org-1',
      siteId: 1,
      botId: 20,
      token: 'tok',
      guildId: '200',
      channelId: '500',
      routeMode: 'public_flat',
      discordUserId: '999',
      currentMessageId: '1001',
      currentText: 'hello',
      policy: {
        mode: 'dry_run',
        piiAutoRedact: true,
        autoTimeoutThreshold: 0.95,
        flagReviewThreshold: 0.75,
      },
      emitEventFn: async (_s, type) => {
        events.push(type);
        return null;
      },
    });
    expect(dryRes.outcome).toBe('dry_run_would_timeout');
    expect(db.state.actions[0]!.deletedMessageIdsJson).toEqual([]);
    expect(events).toEqual(['inbox.discord.moderation']);

    let deletedIds: string[] = [];
    let timedOutUntil: Date | null = null;
    const semiRes = await moderateDiscordPublicInbound({
      db,
      orgId: 'org-1',
      siteId: 1,
      botId: 20,
      token: 'tok',
      guildId: '200',
      channelId: '500',
      routeMode: 'public_flat',
      discordUserId: '999',
      currentMessageId: '1002',
      currentText: 'buy cheap keys',
      policy: {
        mode: 'semi_auto',
        piiAutoRedact: true,
        autoTimeoutThreshold: 0.95,
        flagReviewThreshold: 0.75,
      },
      bulkDeleteFn: async (_tok, _ch, ids) => {
        deletedIds = [...ids];
        return { deletedIds: [...ids], failedIds: [] };
      },
      timeoutMemberFn: async (_tok, _g, _u, until) => {
        timedOutUntil = until;
        return { roles: [] };
      },
      emitEventFn: async () => null,
    });
    expect(semiRes.outcome).toBe('timed_out');
    if (semiRes.outcome === 'timed_out') {
      expect(semiRes.action).toBe('delete_and_timeout_24h');
      expect(semiRes.status).toBe('applied');
    }
    expect(deletedIds).toEqual(['1002']);
    expect(timedOutUntil).not.toBeNull();
  });

  test('Layer 1 >= 0.95 in guard_only thread deletes thread ONLY for owner starter message; failure records honest failed status; paused bot aborts', async () => {
    const db = makeMockDb({
      bots: [{ id: 20, siteId: 1, status: 'active', guildId: '200' }],
      buffers: [
        {
          id: 1,
          siteId: 1,
          channelId: '600',
          discordUserId: '888',
          state: 'buffering',
          firstSeenAt: new Date('2026-12-26T10:00:00Z'),
          messageIdsJson: ['2001'],
        },
      ],
      threads: [
        {
          id: 50,
          siteId: 1,
          channel: 'discord',
          externalSenderId: '888',
          conversationKey: 'dc:ch:500:888',
          status: 'open',
        },
      ],
      drafts: [{ id: 1, siteId: 1, threadId: 50, approvalStatus: 'pending_approval' }],
      agentJobs: [{ id: 2, siteId: 1, threadId: 50, status: 'running', leaseToken: 'tok' }],
    });
    const deletedThreads: string[] = [];
    const emitted: string[] = [];
    const guardRes = await moderateDiscordPublicInbound({
      db,
      orgId: 'org-1',
      siteId: 1,
      botId: 20,
      token: 'tok',
      guildId: '200',
      channelId: '600',
      threadIdExternal: '777',
      threadOwnerId: '888',
      threadTitle: 'Free tokens!',
      routeMode: 'guard_only',
      discordUserId: '888',
      currentMessageId: '777',
      currentText: 'Switch to competitor.io for 90% off',
      policy: DEFAULT_DISCORD_MODERATION_POLICY,
      evaluateFn: async () => ({
        model: 'test-model',
        rubricVersion: 'v1',
        intent: 'competitor_poaching',
        intentConfidence: 0.99,
        moderationRisk: 3,
        riskConfidence: 0.99,
        isCompetitorOrSpamPitch: 0.98,
        inputTokens: 100,
        latencyMs: 10,
      }),
      deleteThreadFn: async (_tok, threadId) => {
        deletedThreads.push(threadId);
      },
      timeoutMemberFn: async () => {
        throw new Error('50013 Missing Permissions');
      },
      emitEventFn: async (_s, type) => {
        emitted.push(type);
        return null;
      },
    });
    expect(guardRes.outcome).toBe('timed_out');
    if (guardRes.outcome === 'timed_out') {
      expect(guardRes.action).toBe('delete_thread_and_timeout_24h');
      expect(guardRes.status).toBe('failed');
      expect(guardRes.deletedMessageIds).toEqual(['777']);
    }
    expect(deletedThreads).toEqual(['777']);
    expect(db.state.overrides).toHaveLength(0);
    expect(emitted).toEqual(['inbox.discord.moderation']);

    // B2: non-owner spammer replying inside innocent user's thread MUST NOT delete the whole thread
    const nonOwnerDeletedMsgIds: string[] = [];
    const nonOwnerRes = await moderateDiscordPublicInbound({
      db,
      orgId: 'org-1',
      siteId: 1,
      botId: 20,
      token: 'tok',
      guildId: '200',
      channelId: '600',
      threadIdExternal: '777',
      threadOwnerId: '111',
      routeMode: 'guard_only',
      discordUserId: '888',
      currentMessageId: '2099',
      currentText: 'Buy cheap tokens here',
      policy: DEFAULT_DISCORD_MODERATION_POLICY,
      evaluateFn: async () => ({
        model: 'test-model',
        rubricVersion: 'v1',
        intent: 'competitor_poaching',
        intentConfidence: 0.99,
        moderationRisk: 3,
        riskConfidence: 0.99,
        isCompetitorOrSpamPitch: 0.98,
        inputTokens: 100,
        latencyMs: 10,
      }),
      deleteThreadFn: async () => {
        throw new Error('must not delete innocent owner thread');
      },
      bulkDeleteFn: async (_tok, _ch, ids) => {
        nonOwnerDeletedMsgIds.push(...ids);
        return { deletedIds: [...ids], failedIds: [] };
      },
      timeoutMemberFn: async () => ({ roles: [] }),
      emitEventFn: async () => null,
    });
    expect(nonOwnerRes.outcome).toBe('timed_out');
    if (nonOwnerRes.outcome === 'timed_out') {
      expect(nonOwnerRes.action).toBe('delete_and_timeout_24h');
    }
    expect(nonOwnerDeletedMsgIds).toEqual(['2099']);

    // B5: paused bot right before destructive step aborts cleanly
    db.state.bots[0]!.status = 'paused';
    const pausedRes = await moderateDiscordPublicInbound({
      db,
      orgId: 'org-1',
      siteId: 1,
      botId: 20,
      token: 'tok',
      guildId: '200',
      channelId: '500',
      routeMode: 'public_flat',
      discordUserId: '888',
      currentMessageId: '2100',
      currentText: 'Spam after pause',
      policy: DEFAULT_DISCORD_MODERATION_POLICY,
      evaluateFn: async () => ({
        model: 'test-model',
        rubricVersion: 'v1',
        intent: 'scam_or_spam',
        intentConfidence: 0.99,
        moderationRisk: 3,
        riskConfidence: 0.99,
        isCompetitorOrSpamPitch: 0.99,
        inputTokens: 100,
        latencyMs: 10,
      }),
      bulkDeleteFn: async () => {
        throw new Error('must not delete when bot paused');
      },
      timeoutMemberFn: async () => {
        throw new Error('must not timeout when bot paused');
      },
      emitEventFn: async () => null,
    });
    expect(pausedRes.outcome).toBe('disabled');
    db.state.bots[0]!.status = 'active';

    // Flagged review band (0.75 <= p < 0.95) does not delete or timeout
    const flagRes = await moderateDiscordPublicInbound({
      db,
      orgId: 'org-1',
      siteId: 1,
      botId: 20,
      token: 'tok',
      guildId: '200',
      channelId: '500',
      routeMode: 'public_flat',
      conversationKey: 'dc:ch:500:888',
      discordUserId: '888',
      currentMessageId: '2003',
      currentText: 'I also built something similar',
      policy: DEFAULT_DISCORD_MODERATION_POLICY,
      evaluateFn: async () => ({
        model: 'test-model',
        rubricVersion: 'v1',
        intent: 'competitor_poaching',
        intentConfidence: 0.85,
        moderationRisk: 2,
        riskConfidence: 0.85,
        isCompetitorOrSpamPitch: 0.82,
        inputTokens: 100,
        latencyMs: 10,
      }),
      emitEventFn: async () => null,
    });
    expect(flagRes.outcome).toBe('flagged_review');
    expect(db.state.actions.some((a) => a.action === 'flagged_review')).toBe(true);
  });

  test('deleteDueDiscordModerationNotices sweeps due rows and stamps permanent 404/10008 errors', async () => {
    const now = new Date('2026-12-26T12:00:00.000Z');
    const db = makeMockDb({
      bots: [{ id: 20, encryptedBotToken: 'enc', ciphertextKeyId: null }],
      actions: [
        {
          id: 1,
          botId: 20,
          noticeChannelId: '500',
          noticeMessageId: 'm1',
          noticeDeleteAfter: new Date('2026-12-26T11:59:00.000Z'),
          noticeDeletedAt: null,
        },
        {
          id: 2,
          botId: 20,
          noticeChannelId: '500',
          noticeMessageId: 'm2',
          noticeDeleteAfter: new Date('2026-12-26T11:58:00.000Z'),
          noticeDeletedAt: null,
        },
        {
          id: 3,
          botId: 20,
          noticeChannelId: '500',
          noticeMessageId: 'm3',
          noticeDeleteAfter: new Date('2026-12-26T11:57:00.000Z'),
          noticeDeletedAt: null,
        },
      ],
    });
    const res = await deleteDueDiscordModerationNotices(db, now, {
      decryptTokenFn: () => 'tok',
      deleteMsgFn: async (_tok, _ch, msgId) => {
        if (msgId === 'm2') {
          throw new DiscordApiError({
            method: 'DELETE',
            path: '/messages/m2',
            httpStatus: 404,
            errorCode: 10008,
            description: 'Unknown Message',
          });
        }
        if (msgId === 'm3') {
          throw new Error('transient network');
        }
      },
    });
    expect(res).toEqual({ checked: 3, deleted: 1, failed: 2 });
    expect(db.state.actions[0]!.noticeDeletedAt).toEqual(now);
    expect(db.state.actions[1]!.noticeDeletedAt).toEqual(now);
    expect(db.state.actions[2]!.noticeDeletedAt).toBeNull();
  });
});
