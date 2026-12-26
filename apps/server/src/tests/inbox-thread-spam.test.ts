import { beforeEach, describe, expect, it, mock } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { PgDialect } from 'drizzle-orm/pg-core';
import type { SQL } from 'drizzle-orm';

import { agentJobs, inboxDrafts, inboxThreads, sites } from '@/db/schema';
import { subscribe, type InboxEvent } from '@/lib/inbox-bus';

// Unit coverage for POST /api/sites/:id/inbox/threads/:threadId/spam and
// markThreadSpam(). The fake db records every write so the tests pin the
// exact transition (status, unread, snooze, draft retirement) without PG.

const pg = new PgDialect();
const compile = (expr: unknown) => pg.sqlToQuery(expr as SQL);

type Write = { table: unknown; values: Record<string, unknown>; where: unknown; inTx: boolean };

const state = {
  threadExists: true,
  executed: [] as string[],
  writes: [] as Write[],
};

function thenable<T>(run: () => T) {
  return {
    then(resolve?: (v: T) => unknown, reject?: (err: unknown) => unknown) {
      try {
        return Promise.resolve(run()).then(resolve, reject);
      } catch (err) {
        return Promise.reject(err).then(resolve, reject);
      }
    },
  };
}

function makeDb(inTx: boolean): any {
  const handle: any = {
    execute: async (query: unknown) => {
      state.executed.push(compile(query).sql);
      return [];
    },
    select: (cols?: Record<string, unknown>) => ({
      from: (table: unknown) => {
        const exec = () => {
          if (table === sites) return [{ id: 7, orgId: 'org-test' }];
          if (table === inboxThreads) {
            if (cols && 'n' in cols) return [{ n: 0 }];
            return state.threadExists ? [{ id: 1508 }] : [];
          }
          return [];
        };
        const chain: any = {
          where: () => chain,
          limit: () => chain,
          then: (resolve: (v: unknown) => unknown, reject?: (err: unknown) => unknown) =>
            thenable(exec).then(resolve, reject),
        };
        return chain;
      },
    }),
    update: (table: unknown) => ({
      set: (values: Record<string, unknown>) => {
        const chain: any = {
          where: (where: unknown) => {
            state.writes.push({ table, values, where, inTx });
            return chain;
          },
          then: (resolve: (v: unknown) => unknown, reject?: (err: unknown) => unknown) =>
            thenable(() => []).then(resolve, reject),
        };
        return chain;
      },
    }),
    transaction: async (fn: (tx: any) => Promise<unknown>) => fn(makeDb(true)),
  };
  return handle;
}

mock.module('@/db/client', () => ({ db: makeDb(false) }));

const realInboxSpecifier: string = '@/lib/inbox?thread-spam=1';
const realInbox = (await import(realInboxSpecifier)) as typeof import('@/lib/inbox');

beforeEach(() => {
  state.threadExists = true;
  state.executed.length = 0;
  state.writes.length = 0;
});

describe('markThreadSpam', () => {
  it('locks the thread, marks it spam, clears unread/snooze, and retires unsent drafts', async () => {
    const events: InboxEvent[] = [];
    const unsubscribe = subscribe(7, (event) => events.push(event));
    try {
      await realInbox.markThreadSpam(7, 1508);
    } finally {
      unsubscribe();
    }

    expect(state.executed.some((q) => /FOR UPDATE/.test(q))).toBe(true);

    const threadWrite = state.writes.find((w) => w.table === inboxThreads);
    expect(threadWrite).toBeDefined();
    expect(threadWrite!.inTx).toBe(true);
    expect(threadWrite!.values).toEqual({
      status: 'spam',
      unreadForOps: false,
      snoozedUntil: null,
    });
    expect(compile(threadWrite!.where).params).toEqual([1508]);

    const draftWrite = state.writes.find((w) => w.table === inboxDrafts && w.inTx);
    expect(draftWrite).toBeDefined();
    expect(draftWrite!.values.sentAt).toBeInstanceOf(Date);
    expect(draftWrite!.values.approvalStatus).toBe('sent');
    const draftWhere = compile(draftWrite!.where);
    expect(draftWhere.sql).toContain('"sent_at" is null');
    expect(draftWhere.params).toEqual([7, 1508]);

    const jobWrite = state.writes.find((w) => w.table === agentJobs && w.inTx);
    expect(jobWrite).toBeDefined();
    expect(jobWrite!.values).toMatchObject({
      status: 'canceled',
      errorMessage: 'thread_spam',
      leaseToken: null,
      leaseExpiresAt: null,
    });
    const jobWhere = compile(jobWrite!.where);
    expect(jobWhere.sql).toContain('"trigger_message_id" is not null');
    expect(jobWhere.sql).toContain('"manual_override" = $4');
    expect(jobWhere.params).toEqual([7, 1508, 'queued', false]);

    expect(events).toEqual([{ type: 'thread_updated', siteId: 7, threadId: 1508, unreadCount: 0 }]);
  });

  it('refuses a thread outside the site without writing', async () => {
    state.threadExists = false;
    let message = '';
    try {
      await realInbox.markThreadSpam(7, 999999);
    } catch (err) {
      message = (err as Error).message;
    }
    expect(message).toBe('thread_not_found');
    expect(state.writes).toHaveLength(0);
  });

  it('reopenThread resets status to open and classification to support while clearing snooze', async () => {
    await realInbox.reopenThread(7, 1508);
    const threadWrite = state.writes.find((w) => w.table === inboxThreads);
    expect(threadWrite!.values).toEqual({
      status: 'open',
      snoozedUntil: null,
      classification: 'support',
      classificationReason: 'reopened_by_operator',
    });
  });
});

// The route itself is pinned as a source contract rather than executed: other
// suites in this process mock '@/lib/inbox' with a fixed export list, and Bun
// links a later route import against that earlier mock, so a runtime route
// test here would depend on file order.
describe('POST /api/sites/:id/inbox/threads/:threadId/spam route contract', () => {
  const routesDir = join(
    import.meta.dir,
    '..',
    'routes',
    'api',
    'sites',
    '$id',
    'inbox',
    'threads',
    '$threadId',
  );
  const flat = (name: string) => readFileSync(join(routesDir, name), 'utf8').replace(/\s+/g, ' ');

  it('is POST-only, write-scoped, and gated on the same inbox feature as close', () => {
    const spam = flat('spam.ts');
    const close = flat('close.ts');
    expect(spam).toContain("if (req.method !== 'POST') return methodNotAllowed(res, ['POST']);");
    expect(spam).toContain("requiredScope: { POST: 'write' }");
    const feature = (src: string) => src.match(/requireFeature: '([a-z_]+)'/)?.[1];
    expect(feature(spam)).toBeDefined();
    expect(feature(spam)).toBe(feature(close));
    expect(spam).toContain('withAuthOrToken(handler');
    expect(spam).toContain("createFileRoute('/api/sites/$id/inbox/threads/$threadId/spam')");
  });

  it('marks spam via the tenant-checked helper, audits, and maps thread_not_found to 404', () => {
    const spam = flat('spam.ts');
    expect(spam).toContain('await tdb.assertSiteInOrg(Number(id));');
    expect(spam.indexOf('assertSiteInOrg')).toBeLessThan(spam.indexOf('markThreadSpam(id'));
    expect(spam).toContain('await markThreadSpam(id as string, threadId as string);');
    expect(spam).toContain("action: 'inbox.thread.spam'");
    expect(spam).toContain("targetType: 'inbox_thread'");
    expect(spam.indexOf('markThreadSpam(id')).toBeLessThan(spam.indexOf('logAudit('));
    expect(spam).toContain("if ((err as Error).message === 'thread_not_found') {");
    expect(spam).toContain('return threadNotFound(res, Number(threadId));');
  });

  it('the open route (inbox unarchive) is the undo path and does not filter by status', () => {
    const open = flat('open.ts');
    expect(open).toContain('await reopenThread(id as string, threadId as string);');
    expect(open).toContain("requiredScope: { POST: 'write' }");
  });
});
