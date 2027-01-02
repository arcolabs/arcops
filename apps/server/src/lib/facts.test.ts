import { describe, expect, mock, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { getTableName, type Table } from 'drizzle-orm';
import { getTableConfig, PgDialect } from 'drizzle-orm/pg-core';
import { agentJobs, agentRuntimes, siteContextNodes, siteContextNodeVersions } from '@/db/schema';
import type { DBOrTx } from '@/db/types';

mock.module('@/db/client', () => ({ db: {} }));

const {
  buildVisibilityRedlines,
  getSiteFactSheet,
  POLICY_BODY_MAX_CHARS,
  pushDerivedFacts,
  upsertPolicyCard,
} = await import('@/lib/facts');
const { createGetFactsHandler } = await import('@/routes/api/sites/$id/facts/index');
const { createPushFactsHandler } = await import('@/routes/api/sites/$id/facts/push');
const { createPutPolicyHandler } = await import('@/routes/api/sites/$id/facts/policies/$slug');
const { createThreadContextHandler } =
  await import('@/routes/api/sites/$id/inbox/threads/$threadId/context');

interface FactStore {
  nextId: number;
  nodes: Array<Record<string, any>>;
  versions: Array<Record<string, any>>;
}

const dialect = new PgDialect();

function snakeToCamel(s: string): string {
  return s.replace(/_([a-z])/g, (_, ch) => ch.toUpperCase());
}

function createFakeFactsDb(store: FactStore): DBOrTx {
  function rowsFor(tableName: string): Array<Record<string, any>> {
    if (tableName === 'site_context_nodes') return store.nodes;
    if (tableName === 'site_context_node_versions') return store.versions;
    return [];
  }

  function matchesWhere(row: Record<string, any>, whereExpr: any): boolean {
    if (!whereExpr) return true;
    const { sql: rawSql, params } = dialect.sqlToQuery(whereExpr);
    const clauses = rawSql.split(/\s+and\s+/i);
    let idx = 0;
    for (const clause of clauses) {
      const isNullMatch = clause.match(/"([a-z0-9_]+)"\s+is\s+null/i);
      if (isNullMatch) {
        if (row[snakeToCamel(isNullMatch[1]!)] != null) return false;
        continue;
      }
      const inMatch = clause.match(/"([a-z0-9_]+)"\s+in\s*\(([^)]+)\)/i);
      if (inMatch) {
        const count = (inMatch[2]!.match(/\$\d+/g) ?? []).length;
        const vals = params.slice(idx, idx + count);
        idx += count;
        if (!vals.includes(row[snakeToCamel(inMatch[1]!)])) return false;
        continue;
      }
      const neMatch = clause.match(/"([a-z0-9_]+)"\s*(?:<>|!=)\s*\$\d+/i);
      if (neMatch) {
        const expected = params[idx++];
        if (row[snakeToCamel(neMatch[1]!)] === expected) return false;
        continue;
      }
      const eqMatch = clause.match(/"([a-z0-9_]+)"\s*=\s*\$\d+/i);
      if (eqMatch) {
        const expected = params[idx++];
        if (row[snakeToCamel(eqMatch[1]!)] !== expected) return false;
        continue;
      }
      idx += (clause.match(/\$\d+/g) ?? []).length;
    }
    return true;
  }

  const db: any = {
    transaction: async (fn: (tx: any) => Promise<any>) => fn(db),
    select: () => {
      let target = '';
      let predicate: any;
      let maxRows = Infinity;
      const q: any = {
        from: (t: unknown) => {
          target = getTableName(t as Table);
          return q;
        },
        where: (w: any) => {
          predicate = w;
          return q;
        },
        orderBy: () => q,
        limit: (n: number) => {
          maxRows = n;
          return q;
        },
        then: (resolve: (val: any) => void, reject: (err: any) => void) => {
          try {
            resolve(
              rowsFor(target)
                .filter((r) => matchesWhere(r, predicate))
                .sort((a, b) => String(a.path ?? '').localeCompare(String(b.path ?? '')))
                .slice(0, maxRows)
                .map((r) => ({ ...r })),
            );
          } catch (err) {
            reject(err);
          }
        },
      };
      return q;
    },
    insert: (t: unknown) => {
      const target = getTableName(t as Table);
      return {
        values: (vals: any) => {
          const run = () => {
            const rows = rowsFor(target);
            const list = Array.isArray(vals) ? vals : [vals];
            const out: any[] = [];
            for (const v of list) {
              const row = { id: store.nextId++, ...v };
              rows.push(row);
              out.push({ ...row });
            }
            return out;
          };
          return {
            returning: () => Promise.resolve(run()),
            then: (resolve: (val: any) => void, reject: (err: any) => void) => {
              try {
                resolve(run());
              } catch (err) {
                reject(err);
              }
            },
          };
        },
      };
    },
    update: (t: unknown) => {
      const target = getTableName(t as Table);
      return {
        set: (updates: Record<string, any>) => {
          let predicate: any;
          const run = () => {
            const matched = rowsFor(target).filter((r) => matchesWhere(r, predicate));
            for (const row of matched) Object.assign(row, updates);
            return matched.map((r) => ({ ...r }));
          };
          const chain: any = {
            where: (w: any) => {
              predicate = w;
              return chain;
            },
            returning: () => Promise.resolve(run()),
            then: (resolve: (val: any) => void, reject: (err: any) => void) => {
              try {
                resolve(run());
              } catch (err) {
                reject(err);
              }
            },
          };
          return chain;
        },
      };
    },
  };
  return db as DBOrTx;
}

function makeMockRes() {
  const out: { statusCode: number; body: any } = { statusCode: 0, body: null };
  const res: any = {
    status(code: number) {
      out.statusCode = code;
      return res;
    },
    json(payload: any) {
      out.body = payload;
      return res;
    },
    setHeader() {
      return res;
    },
  };
  return { res, out };
}

describe('M3 schema 0113 & Product Fact Sheet APIs', () => {
  test('schema includes factKind/staleAfter/sourceCommitSha and agent_runtimes / agent_jobs tables + clean 0113 migration', () => {
    const nodesCfg = getTableConfig(siteContextNodes);
    const versionsCfg = getTableConfig(siteContextNodeVersions);
    for (const cfg of [nodesCfg, versionsCfg]) {
      expect(cfg.columns.some((c) => c.name === 'fact_kind')).toBe(true);
      expect(cfg.columns.some((c) => c.name === 'stale_after')).toBe(true);
      expect(cfg.columns.some((c) => c.name === 'source_commit_sha')).toBe(true);
    }

    const runtimesCfg = getTableConfig(agentRuntimes);
    const jobsCfg = getTableConfig(agentJobs);
    expect(runtimesCfg.name).toBe('agent_runtimes');
    expect(jobsCfg.name).toBe('agent_jobs');
    expect(jobsCfg.checks.map((c) => c.name)).toContain('agent_jobs_kind_ck');
    expect(jobsCfg.checks.map((c) => c.name)).toContain('agent_jobs_status_ck');

    const sql0113 = readFileSync(
      join(import.meta.dir, '../db/migrations/0113_facts_and_agent_runtimes.sql'),
      'utf8',
    );
    expect(sql0113).toContain('CREATE TABLE "agent_runtimes"');
    expect(sql0113).toContain('CREATE TABLE "agent_jobs"');
    expect(sql0113).toContain('ADD COLUMN "fact_kind"');
    expect(sql0113).toContain('ADD COLUMN "stale_after"');
    expect(sql0113).toContain('ADD COLUMN "source_commit_sha"');
  });

  test('pushDerivedFacts is deterministic/idempotent and tracks source_commit_sha + version history', async () => {
    const store: FactStore = { nextId: 1, nodes: [], versions: [] };
    const db = createFakeFactsDb(store);
    const t0 = new Date('2026-12-08T08:00:00Z');

    const r1 = await pushDerivedFacts(db, {
      siteId: 1,
      sourceCommitSha: 'deadbeef123',
      facts: [
        {
          slug: 'pricing',
          title: 'Pricing Plans',
          body_md: 'Pro is $29/month.',
          frontmatter: { plans: ['free', 'pro'] },
        },
      ],
      now: t0,
    });
    expect(r1.created).toBe(1);
    expect(r1.updated).toBe(0);
    expect(r1.unchanged).toBe(0);
    expect(r1.fact_sheet.derived[0]?.path).toBe('facts/pricing');
    expect(r1.fact_sheet.derived[0]?.source_commit_sha).toBe('deadbeef123');
    expect(r1.fact_sheet.derived[0]?.version).toBe(1);

    // Identical re-push must be unchanged without bumping version
    const r2 = await pushDerivedFacts(db, {
      siteId: 1,
      sourceCommitSha: 'deadbeef123',
      facts: [
        {
          slug: 'pricing',
          title: 'Pricing Plans',
          body_md: 'Pro is $29/month.',
          frontmatter: { plans: ['free', 'pro'] },
        },
      ],
      now: new Date('2026-12-08T08:05:00Z'),
    });
    expect(r2.created).toBe(0);
    expect(r2.updated).toBe(0);
    expect(r2.unchanged).toBe(1);
    expect(r2.fact_sheet.derived[0]?.version).toBe(1);

    // Changed commit/body increments version
    const r3 = await pushDerivedFacts(db, {
      siteId: 1,
      sourceCommitSha: 'cafebabe999',
      facts: [
        {
          slug: 'pricing',
          title: 'Pricing Plans',
          body_md: 'Pro is $39/month.',
          frontmatter: { plans: ['free', 'pro'] },
        },
      ],
      now: new Date('2026-12-08T08:10:00Z'),
    });
    expect(r3.updated).toBe(1);
    expect(r3.fact_sheet.derived[0]?.version).toBe(2);
    expect(r3.fact_sheet.derived[0]?.source_commit_sha).toBe('cafebabe999');
  });

  test('policy card endpoints enforce 4096-char cap, mandatory stale_after, and compute is_stale + has_stale_policies', async () => {
    const store: FactStore = { nextId: 1, nodes: [], versions: [] };
    const db = createFakeFactsDb(store);

    const mockAdmin = async () => ({
      baUserId: 'ba-admin-1',
      actor: 'browser:ba-user:ba-admin-1',
      source: 'browser' as const,
      orgId: 'org-1',
      role: 'owner' as const,
    });
    const putPolicy = createPutPolicyHandler({
      db: db as any,
      verifySiteAccess: async () => 'org-1',
      logAuditFn: (() => undefined) as any,
      requireAdmin: mockAdmin,
    });
    const getFacts = createGetFactsHandler({
      db: db as any,
      verifySiteAccess: async () => 'org-1',
    });
    const pushFacts = createPushFactsHandler({
      db: db as any,
      verifySiteAccess: async () => 'org-1',
      logAuditFn: (() => undefined) as any,
      requireAdmin: mockAdmin,
    });

    // Reject > 4096 chars
    const tooLong = makeMockRes();
    await putPolicy(
      {
        method: 'PUT',
        query: { id: '1', slug: 'refund-policy' },
        body: {
          title: 'Refund Policy',
          body_md: 'x'.repeat(POLICY_BODY_MAX_CHARS + 1),
          stale_after: '2027-01-01T00:00:00Z',
        },
      },
      tooLong.res,
    );
    expect(tooLong.out.statusCode).toBe(400);
    expect(tooLong.out.body?.error?.code).toBe('policy_body_too_long');

    // Reject invalid / missing stale_after
    const badStale = makeMockRes();
    await putPolicy(
      {
        method: 'PUT',
        query: { id: '1', slug: 'refund-policy' },
        body: {
          title: 'Refund Policy',
          body_md: '14-day no-questions-asked refund.',
          stale_after: 'not-a-date',
        },
      },
      badStale.res,
    );
    expect(badStale.out.statusCode).toBe(400);
    expect(badStale.out.body?.error?.code).toBe('invalid_stale_after');

    // Push derived fact via route
    const pushed = makeMockRes();
    await pushFacts(
      {
        method: 'POST',
        query: { id: '1' },
        body: {
          source_commit_sha: 'abc123',
          facts: [{ slug: 'limits', title: 'Rate Limits', body_md: '100 req/min' }],
        },
      },
      pushed.res,
    );
    expect(pushed.out.statusCode).toBe(200);
    expect(pushed.out.body.created).toBe(1);

    // Put valid past-due policy card -> is_stale should be true on GET /facts
    const pastStale = makeMockRes();
    await putPolicy(
      {
        method: 'PUT',
        query: { id: '1', slug: 'refund-policy' },
        body: {
          title: 'Refund Policy',
          body_md: '14-day refund window.',
          stale_after: '2020-01-01T00:00:00Z',
        },
      },
      pastStale.res,
    );
    expect(pastStale.out.statusCode).toBe(200);
    expect(pastStale.out.body.policy.is_stale).toBe(true);

    const fetched = makeMockRes();
    await getFacts({ method: 'GET', query: { id: '1' } }, fetched.res);
    expect(fetched.out.statusCode).toBe(200);
    expect(fetched.out.body.derived).toHaveLength(1);
    expect(fetched.out.body.policies).toHaveLength(1);
    expect(fetched.out.body.has_stale_policies).toBe(true);

    // Renew stale_after into the future -> has_stale_policies becomes false
    const future = new Date(Date.now() + 30 * 86_400_000).toISOString();
    const renewed = await upsertPolicyCard(db, {
      siteId: 1,
      slug: 'refund-policy',
      title: 'Refund Policy',
      bodyMd: '14-day refund window.',
      staleAfter: new Date(future),
      actorEmail: 'kai@example.com',
    });
    expect(renewed.is_stale).toBe(false);
    const sheet = await getSiteFactSheet(db, 1);
    expect(sheet.has_stale_policies).toBe(false);
  });

  test('context.ts includes fact_sheet and visibility_redlines matching channel/visibility', async () => {
    const store: FactStore = { nextId: 1, nodes: [], versions: [] };
    const factsDb = createFakeFactsDb(store);
    await pushDerivedFacts(factsDb, {
      siteId: 1,
      sourceCommitSha: 'sha111',
      facts: [{ slug: 'auth', title: 'Auth', body_md: 'Supports SSO.' }],
      now: new Date('2026-12-08T08:00:00Z'),
    });

    const db: any = {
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
            if (table === 'sites') {
              return Promise.resolve([{ id: 1, name: 'Demo', domain: 'example.com' }]).then(
                resolve,
              );
            }
            if (table === 'inbox_threads') {
              return Promise.resolve([
                {
                  id: 55,
                  channel: 'telegram',
                  visibility: 'public_group',
                  tgUserId: 999111,
                  tgUsername: 'bob',
                  linkedProductUserId: null,
                  participantEmailsJson: [],
                },
              ]).then(resolve);
            }
            return Promise.resolve([]).then(resolve);
          },
        };
        return chain;
      },
    };

    const handler = createThreadContextHandler({
      db,
      verifySiteAccess: async () => 'org-1',
      resolveVerifiedTgFn: async () => null,
      getFactSheetFn: async (_db, siteId) => getSiteFactSheet(factsDb, siteId),
    });

    const r = makeMockRes();
    await handler({ method: 'GET', query: { id: '1', threadId: '55' } }, r.res);
    expect(r.out.statusCode).toBe(200);
    expect(r.out.body.fact_sheet.derived).toHaveLength(1);
    expect(r.out.body.fact_sheet.derived[0].title).toBe('Auth');
    expect(r.out.body.visibility_redlines).toEqual(
      buildVisibilityRedlines({
        channel: 'telegram',
        visibility: 'public_group',
        tgVerified: false,
      }),
    );
    expect(
      buildVisibilityRedlines({
        channel: 'discord',
        visibility: 'public_group',
        tgVerified: null,
        discordVerified: false,
      }),
    ).toEqual(expect.arrayContaining([expect.stringContaining('UNVERIFIED DISCORD USER')]));
  });
});
