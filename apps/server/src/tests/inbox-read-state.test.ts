import { beforeEach, describe, expect, it, mock } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { PgDialect } from 'drizzle-orm/pg-core';
import type { SQL } from 'drizzle-orm';

import { agentJobs, inboxDrafts, inboxThreads, sites } from '@/db/schema';
import { subscribe, type InboxEvent } from '@/lib/inbox-bus';

// Unit coverage for read/unread separation: markThreadRead(), markThreadUnread(),
// and markAllThreadsRead(). Records every write so tests pin that read/unread
// mutations ONLY touch unread_for_ops and never close threads, approve drafts,
// cancel jobs, or send messages.

const pg = new PgDialect();
const compile = (expr: unknown) => pg.sqlToQuery(expr as SQL);

type Write = { table: unknown; values: Record<string, unknown>; where: unknown; inTx: boolean };

const state = {
  threadExists: true,
  unreadCount: 0,
  updatedIds: [] as number[],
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
    execute: async () => [],
    select: (cols?: Record<string, unknown>) => ({
      from: (table: unknown) => {
        const exec = () => {
          if (table === sites) return [{ id: 7, orgId: 'org-test' }];
          if (table === inboxThreads) {
            if (cols && 'n' in cols) return [{ n: state.unreadCount }];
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
          returning: () => thenable(() => state.updatedIds.map((id) => ({ id }))),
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

const realInboxSpecifier: string = '@/lib/inbox?read-state=1';
const realInbox = (await import(realInboxSpecifier)) as typeof import('@/lib/inbox');

beforeEach(() => {
  state.threadExists = true;
  state.unreadCount = 0;
  state.updatedIds = [];
  state.writes.length = 0;
});

describe('markThreadRead & markThreadUnread', () => {
  it('markThreadRead only clears unreadForOps and never touches status or drafts', async () => {
    state.unreadCount = 2;
    const events: InboxEvent[] = [];
    const unsubscribe = subscribe(7, (event) => events.push(event));
    try {
      await realInbox.markThreadRead(7, 1508);
    } finally {
      unsubscribe();
    }

    expect(state.writes).toHaveLength(1);
    expect(state.writes[0]!.table).toBe(inboxThreads);
    expect(state.writes[0]!.values).toEqual({ unreadForOps: false });
    expect(state.writes.some((w) => w.table === inboxDrafts)).toBe(false);
    expect(state.writes.some((w) => w.table === agentJobs)).toBe(false);
    expect(compile(state.writes[0]!.where).params).toEqual([1508]);
    expect(events).toEqual([{ type: 'thread_updated', siteId: 7, threadId: 1508, unreadCount: 2 }]);
  });

  it('markThreadUnread only sets unreadForOps true and never touches status or drafts', async () => {
    state.unreadCount = 3;
    const events: InboxEvent[] = [];
    const unsubscribe = subscribe(7, (event) => events.push(event));
    try {
      await realInbox.markThreadUnread(7, 1508);
    } finally {
      unsubscribe();
    }

    expect(state.writes).toHaveLength(1);
    expect(state.writes[0]!.table).toBe(inboxThreads);
    expect(state.writes[0]!.values).toEqual({ unreadForOps: true });
    expect(state.writes.some((w) => w.table === inboxDrafts)).toBe(false);
    expect(state.writes.some((w) => w.table === agentJobs)).toBe(false);
    expect(events).toEqual([{ type: 'thread_updated', siteId: 7, threadId: 1508, unreadCount: 3 }]);
  });

  it('rejects threads outside the site without writing', async () => {
    state.threadExists = false;
    await expect(realInbox.markThreadRead(7, 999999)).rejects.toThrow('thread_not_found');
    await expect(realInbox.markThreadUnread(7, 999999)).rejects.toThrow('thread_not_found');
    expect(state.writes).toHaveLength(0);
  });
});

describe('markAllThreadsRead', () => {
  it('only sets unreadForOps=false for the given site and excludes spam on Primary view', async () => {
    state.updatedIds = [101, 102];
    state.unreadCount = 0;
    const events: InboxEvent[] = [];
    const unsubscribe = subscribe(7, (event) => events.push(event));
    let result: { updated: number; unreadCount: number };
    try {
      result = await realInbox.markAllThreadsRead(7);
    } finally {
      unsubscribe();
    }

    expect(result).toEqual({ updated: 2, unreadCount: 0 });
    expect(state.writes).toHaveLength(1);
    const write = state.writes[0]!;
    expect(write.table).toBe(inboxThreads);
    expect(write.values).toEqual({ unreadForOps: false });
    expect(state.writes.some((w) => w.table === inboxDrafts)).toBe(false);
    expect(state.writes.some((w) => w.table === agentJobs)).toBe(false);

    const compiled = compile(write.where);
    expect(compiled.sql).toContain('"site_id" = $1');
    expect(compiled.sql).toContain('"unread_for_ops" = $2');
    expect(compiled.sql).toContain('"status" <> $3');
    expect(compiled.params).toEqual([7, true, 'spam']);
    expect(events).toEqual([{ type: 'thread_updated', siteId: 7, threadId: 0, unreadCount: 0 }]);
  });

  it('scopes updates by channel, status, search, assignee, and from filters', async () => {
    state.updatedIds = [201];
    state.unreadCount = 4;
    const events: InboxEvent[] = [];
    const unsubscribe = subscribe(7, (event) => events.push(event));
    let result: { updated: number; unreadCount: number };
    try {
      result = await realInbox.markAllThreadsRead(7, {
        channel: 'discord',
        status: 'open',
        search: `  ${'refund'.repeat(50)}  `,
        assignee: 'Ops@Arcops.cc',
        from: 'Buyer@Example.com',
      });
    } finally {
      unsubscribe();
    }

    expect(result).toEqual({ updated: 1, unreadCount: 4 });
    expect(state.writes).toHaveLength(1);
    const compiled = compile(state.writes[0]!.where);
    expect(compiled.sql).toContain('"site_id" = $1');
    expect(compiled.sql).toContain('"unread_for_ops" = $2');
    expect(compiled.sql).toContain('"status" = $3');
    expect(compiled.sql).toContain('"channel" = $4');
    expect(compiled.sql).toContain('ILIKE');
    expect(compiled.sql).toContain('"external_user_id" ILIKE');
    expect(compiled.sql).toContain('"assignee_email" =');
    expect(compiled.sql).toContain('EXISTS');
    expect(compiled.params).toContain(7);
    expect(compiled.params).toContain('open');
    expect(compiled.params).toContain('discord');
    expect(compiled.params).toContain('ops@arcops.cc');
    expect(compiled.params).toContain('buyer@example.com');
    const searchParam = compiled.params.find(
      (p) => typeof p === 'string' && p.startsWith('%refund') && p.endsWith('%'),
    ) as string;
    expect(searchParam).toBeDefined();
    expect(searchParam.length).toBe(202); // % + 200 chars + %
  });

  it('targets spam explicitly when status is spam and skips SSE publish when nothing updated', async () => {
    state.updatedIds = [];
    state.unreadCount = 1;
    const events: InboxEvent[] = [];
    const unsubscribe = subscribe(7, (event) => events.push(event));
    let result: { updated: number; unreadCount: number };
    try {
      result = await realInbox.markAllThreadsRead(7, { status: 'spam', unassigned: true });
    } finally {
      unsubscribe();
    }

    expect(result).toEqual({ updated: 0, unreadCount: 1 });
    expect(events).toHaveLength(0);
    const compiled = compile(state.writes[0]!.where);
    expect(compiled.sql).toContain('"status" = $3');
    expect(compiled.sql).not.toContain('"status" <>');
    expect(compiled.sql).toContain('"assignee_email" is null');
    expect(compiled.params).toEqual([7, true, 'spam']);
  });
});

describe('mark-all-read route and inbox-view contracts', () => {
  const threadsDir = join(
    import.meta.dir,
    '..',
    'routes',
    'api',
    'sites',
    '$id',
    'inbox',
    'threads',
  );
  const flat = (relPath: string) =>
    readFileSync(join(threadsDir, relPath), 'utf8').replace(/\s+/g, ' ');

  it('POST /api/sites/:id/inbox/threads/mark-all-read enforces auth, tenant org scoping, and audit', () => {
    const src = flat('mark-all-read.ts');
    expect(src).toContain("if (req.method !== 'POST') return methodNotAllowed(res, ['POST']);");
    expect(src).toContain("requiredScope: { POST: 'write' }");
    expect(src).toContain("requireFeature: 'unified_inbox'");
    expect(src).toContain('withAuthOrToken(handler');
    expect(src).toContain('await tdb.assertSiteInOrg(siteId);');
    expect(src.indexOf('assertSiteInOrg')).toBeLessThan(src.indexOf('markAllThreadsRead('));
    expect(src.indexOf('markAllThreadsRead(')).toBeLessThan(src.indexOf('logAudit('));
    expect(src).toContain("action: 'inbox.thread.mark_all_read'");
    expect(src).toContain("createFileRoute('/api/sites/$id/inbox/threads/mark-all-read')");
    expect(src).not.toContain("from '@/lib/db'");
  });

  it('inbox-view.tsx decouples dot and bold styling from needsApproval and wires read actions', () => {
    const viewPath = join(import.meta.dir, '..', 'ui', 'site-dashboard', 'inbox-view.tsx');
    const src = readFileSync(viewPath, 'utf8');
    expect(src).toContain("className={`mika-gmail-row${isUnread ? ' is-unread' : ' is-read'}`}");
    expect(src).toContain("className={`mika-gmail-status-dot${isUnread ? ' is-active' : ''}`}");
    expect(src).not.toContain("needsApproval ? ' is-unread'");
    expect(src).not.toContain("needsApproval ? ' is-active'");
    expect(src).toContain('/inbox/threads/mark-all-read');
    expect(src).toContain('threadStatusBadges(thread, hasDraft)');
    expect(src).toContain('void applyThreadReadState(false, true);');
  });
});
