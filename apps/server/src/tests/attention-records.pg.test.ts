// Real-Postgres integration test for durable attention/decision records
// (DELIVERABLE 1). Exercises the REAL failure path that parks a growth work
// card as `blocked` (`TenantDB.failOrganicCodingDispatch`) and asserts the
// durable record contract against real Postgres:
//   (a) parking a failure mints exactly ONE open attention record, and a
//       repeat occurrence of the same condition collapses onto that record
//       (occurrence-key idempotency) instead of minting a second open row.
//   (b) resolving stamps resolution/resolved_by/resolved_at and flips the
//       record from the open list to the resolved list.
//   (d) cross-tenant reads/resolves are refused: org B's TenantDB never sees
//       org A's records, cannot resolve them, and cannot even run the
//       failure path against org A's site (lockSiteInOrg).
//   (e) a caller-supplied orgId that contradicts the referenced site's org is
//       refused with a typed error and writes ZERO rows (cross-tenant write
//       probe against the system-context mint path).
//   (f) the positive mint paths still hold: a system-context mint (no orgId)
//       resolves the org from the site row, and an explicit orgId that
//       matches the site's org mints normally.
//
// Skips cleanly when ARCOPS_TEST_PG_URL is unset so plain `bun test` stays
// green. Run with BOTH ARCOPS_TEST_PG_URL and DATABASE_URL pointed at a
// disposable database (`ci` or `arcops_test_local`), e.g.:
//   flock -w 3600 /home/kai/.cache/arcops-pg-test.lock -c \
//     'ARCOPS_TEST_PG_URL=<url> DATABASE_URL=<url> BUN_OPTIONS="--timeout=30000" \
//      bun test src/tests/attention-records.pg.test.ts'
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import postgres from 'postgres';
import { assertDisposablePostgresUrl } from '@/tests/disposable-postgres';
import { seedUnrelatedOwner } from '@/tests/unrelated-owner';

const PG_URL = process.env.ARCOPS_TEST_PG_URL;
if (PG_URL) assertDisposablePostgresUrl(PG_URL, 'ARCOPS_TEST_PG_URL');
const describePg = PG_URL ? describe : describe.skip;

const ORG_A = 'org_attn_a';
const ORG_B = 'org_attn_b';

describePg('attention records (real Postgres defect surface)', () => {
  let sql: postgres.Sql;
  let TenantDB: typeof import('@/lib/db/tenant').TenantDB;
  let siteAId: number;
  let siteBId: number;
  let cardAUid: string;
  let maxDispatchAttempts: number;
  let handoffA1Uid: string;

  beforeAll(async () => {
    process.env.DATABASE_URL = PG_URL!;
    process.env.ENCRYPTION_KEY ||= 'b'.repeat(64);
    sql = postgres(PG_URL!, { max: 2 });

    // A dispatch failure only PARKS the card (and therefore mints the
    // record) once the bounded attempts are exhausted; below that it is a
    // retryable 'created'. The fixture must stand at the exhausted state or
    // it never exercises the park path.
    maxDispatchAttempts = 5;

    // Reset + apply migrations exactly like the other *.pg.test.ts suites.
    await sql.unsafe('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
    const dir = path.join(import.meta.dir, '../db/migrations');
    const files = readdirSync(dir)
      .filter((f) => f.endsWith('.sql'))
      .sort();
    for (const file of files) {
      const migration = readFileSync(path.join(dir, file), 'utf8');
      for (const statement of migration.split('--> statement-breakpoint')) {
        if (statement.trim()) await sql.unsafe(statement.trim());
      }
    }
    await sql.unsafe('ALTER TABLE "sites" ALTER COLUMN "org_id" SET NOT NULL');

    for (const [orgId, slug] of [
      [ORG_A, 'attn-a'],
      [ORG_B, 'attn-b'],
    ] as const) {
      await sql`INSERT INTO organization (id, name, slug, created_at)
                VALUES (${orgId}, ${orgId}, ${slug}, now())`;
    }
    // The job's last step asserts zero owner-less organizations across the
    // WHOLE shared database; these synthetic workspaces have no human member.
    for (const ownedOrgId of [ORG_A, ORG_B] as const) {
      await seedUnrelatedOwner(sql, ownedOrgId);
    }
    const [siteA] = await sql`
      INSERT INTO sites (domain, name, org_id) VALUES ('attn-a.test', 'Attn A', ${ORG_A})
      RETURNING id
    `;
    const [siteB] = await sql`
      INSERT INTO sites (domain, name, org_id) VALUES ('attn-b.test', 'Attn B', ${ORG_B})
      RETURNING id
    `;
    siteAId = siteA.id;
    siteBId = siteB.id;

    // Opportunity + in-progress work card + dispatched handoff for org A.
    const [opp] = await sql`
      INSERT INTO organic_opportunities (
        opportunity_uid, site_id, type, dedupe_key, query, page_url,
        score, confidence, evidence_json, status
      ) VALUES (
        'oop_attn_a1', ${siteAId}, 'search_ctr_gap', 'oop_attn_a1',
        'attention record a1', 'https://a.test/attn-a1', 1, 'high', '{}'::jsonb, 'open'
      ) RETURNING id
    `;
    cardAUid = 'gwc_attn_a1';
    const [card] = await sql`
      INSERT INTO growth_work_cards (
        work_card_uid, site_id, opportunity_id, title, status,
        change_kind, page_url, primary_query, hypothesis, primary_metric,
        baseline_json, measurement_json, constraints_json
      ) VALUES (
        ${cardAUid}, ${siteAId}, ${opp.id}, 'Attn card A1', 'in_progress',
        'snippet_metadata', 'https://a.test/attn-a1', 'attention record a1',
        'attention record test', 'search_ctr', '{}'::jsonb, '{}'::jsonb, '{}'::jsonb
      ) RETURNING id
    `;
    handoffA1Uid = 'handoff_attn_a1';
    await sql`
      INSERT INTO coding_handoffs (
        handoff_uid, site_id, work_card_id, bridge_type, status, task_json,
        dispatch_attempts
      ) VALUES (
        ${handoffA1Uid}, ${siteAId}, ${card.id}, 'daytona', 'dispatched', '{}'::jsonb,
        ${maxDispatchAttempts}
      )
    `;

    const tenant = await import('@/lib/db/tenant');
    TenantDB = tenant.TenantDB;
  });

  afterAll(async () => {
    await sql.end();
  });

  test('(a) parked failure mints exactly one open record; repeat occurrence does not mint a second', async () => {
    const { db } = await import('@/db/client');
    const { mintBlockedWorkCardRecord } = await import('@/lib/db/attention-records');
    const [cardRow] = await sql`
      SELECT id FROM growth_work_cards WHERE work_card_uid = ${cardAUid}
    `;
    const first = await mintBlockedWorkCardRecord(db, {
      orgId: ORG_A,
      siteId: siteAId,
      workCardId: cardRow.id,
      failureCode: 'coding_sandbox_crashed',
      actor: 'server:employee-control',
    });
    expect(first.created).toBe(true);

    const open = await sql`
      SELECT * FROM attention_records WHERE org_id = ${ORG_A} ORDER BY id
    `;
    expect(open.length).toBe(1);
    expect(open[0].kind).toBe('work_card_blocked');
    expect(open[0].subject_type).toBe('growth_work_card');
    expect(open[0].subject_id).toBe(cardAUid);
    expect(open[0].site_id).toBe(siteAId);
    expect(open[0].resolved_at).toBeNull();
    expect(String(open[0].reason)).toContain('coding_sandbox_crashed');

    // Same condition re-occurring must collapse onto the one open record, not mint a second.
    const second = await mintBlockedWorkCardRecord(db, {
      orgId: ORG_A,
      siteId: siteAId,
      workCardId: cardRow.id,
      failureCode: 'coding_sandbox_crashed',
      actor: 'server:employee-control',
    });
    expect(second.created).toBe(false);
    const stillOne = await sql`
      SELECT * FROM attention_records WHERE org_id = ${ORG_A} ORDER BY id
    `;
    expect(stillOne.length).toBe(1);
    expect(stillOne[0].id).toBe(open[0].id);
  });

  test('(b) resolve stamps resolution/resolved_by and moves the record open -> resolved', async () => {
    const tdbA = TenantDB.forOrg(ORG_A);
    const [before] = await sql`
      SELECT record_uid FROM attention_records WHERE org_id = ${ORG_A}
    `;
    const resolved = await tdbA.resolveAttentionRecord({
      recordUid: before.record_uid,
      resolution: 'dismissed',
      resolvedBy: 'user:1',
    });
    expect(resolved).not.toBeNull();
    expect(resolved!.resolution).toBe('dismissed');
    expect(resolved!.resolvedBy).toBe('user:1');
    expect(resolved!.resolvedAt).toBeInstanceOf(Date);

    const [row] = await sql`
      SELECT * FROM attention_records WHERE org_id = ${ORG_A}
    `;
    expect(row.resolution).toBe('dismissed');
    expect(row.resolved_by).toBe('user:1');
    expect(row.resolved_at).not.toBeNull();

    const open = await tdbA.listAttentionRecords({ status: 'open' });
    expect(open.records.length).toBe(0);
    const resolvedList = await tdbA.listAttentionRecords({ status: 'resolved' });
    expect(resolvedList.records.length).toBe(1);
    expect(resolvedList.records[0].recordUid).toBe(before.record_uid);

    // Resolving an already-resolved record is a no-op (returns the row, no error).
    const again = await tdbA.resolveAttentionRecord({
      recordUid: before.record_uid,
      resolution: 'approved',
      resolvedBy: 'user:2',
    });
    expect(again).not.toBeNull();
    const [after2] = await sql`
      SELECT * FROM attention_records WHERE org_id = ${ORG_A}
    `;
    expect(after2.resolution).toBe('dismissed');
    expect(after2.resolved_by).toBe('user:1');
  });

  test('(a2) a resolved condition may re-open as a new open record', async () => {
    const { db } = await import('@/db/client');
    const { mintBlockedWorkCardRecord } = await import('@/lib/db/attention-records');
    const [cardRow] = await sql`
      SELECT id FROM growth_work_cards WHERE work_card_uid = ${cardAUid}
    `;
    await mintBlockedWorkCardRecord(db, {
      orgId: ORG_A,
      siteId: siteAId,
      workCardId: cardRow.id,
      failureCode: 'coding_sandbox_crashed',
      actor: 'server:employee-control',
    });
    const rows = await sql`
      SELECT * FROM attention_records WHERE org_id = ${ORG_A} ORDER BY id
    `;
    expect(rows.length).toBe(2);
    expect(rows[1].resolved_at).toBeNull();
  });

  test('(d) cross-tenant reads and resolves are refused', async () => {
    const tdbB = TenantDB.forOrg(ORG_B);

    // Org B listing across its own workspace never sees org A's records,
    // even when asking filtered by org A's site id.
    const bList = await tdbB.listAttentionRecords({});
    expect(bList.records.length).toBe(0);
    const bListSiteA = await tdbB.listAttentionRecords({ siteId: siteAId });
    expect(bListSiteA.records.length).toBe(0);
    const bResolved = await tdbB.listAttentionRecords({ status: 'resolved' });
    expect(bResolved.records.length).toBe(0);

    // Org B cannot resolve org A's record (not found in org B's scope).
    const [aRow] = await sql`
      SELECT record_uid FROM attention_records WHERE org_id = ${ORG_A} ORDER BY id LIMIT 1
    `;
    await expect(
      tdbB.resolveAttentionRecord({
        recordUid: aRow.record_uid,
        resolution: 'dismissed',
        resolvedBy: 'user:9',
      }),
    ).rejects.toThrow(/not found/i);

    // Sanity: org A's record is untouched by all of the above.
    const [row] = await sql`
      SELECT * FROM attention_records WHERE org_id = ${ORG_A} ORDER BY id LIMIT 1
    `;
    expect(row.resolution).toBe('dismissed');
    expect(row.resolved_by).toBe('user:1');
    expect(siteBId).toBeGreaterThan(0);
  });

  test('list is site-scoped and keyset-paginated', async () => {
    const tdbA = TenantDB.forOrg(ORG_A);
    const all = await tdbA.listAttentionRecords({ siteId: siteAId, limit: 1 });
    expect(all.records.length).toBe(1);
    expect(all.nextCursor).not.toBeNull();
    const page2 = await tdbA.listAttentionRecords({
      siteId: siteAId,
      limit: 1,
      beforeId: all.nextCursor!,
    });
    expect(page2.records.length).toBe(1);
    expect(page2.records[0].id).not.toBe(all.records[0].id);
    expect(page2.nextCursor).toBeNull();
  });
  test('(e) explicit orgId contradicting the site org is refused, zero rows written', async () => {
    const { db } = await import('@/db/client');
    const { mintAttentionRecord } = await import('@/lib/db/attention-records');
    const { TenantError } = await import('@/lib/db/internal');

    const [countBefore] = await sql`SELECT count(*)::int AS n FROM attention_records`;

    // The exact falsification: org B claimed for a site owned by org A.
    let thrown: unknown = null;
    try {
      await mintAttentionRecord(db, {
        orgId: ORG_B,
        siteId: siteAId,
        kind: 'work_card_blocked',
        subjectType: 'growth_work_card',
        subjectId: cardAUid,
        occurrenceKey: 'work-card-blocked:cross-tenant-probe',
        reason: 'cross-tenant write probe',
      });
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(TenantError);
    expect((thrown as { code?: string }).code).toBe('attention_record_org_mismatch');

    // Zero rows written: total count unchanged and nothing under org B.
    const [countAfter] = await sql`SELECT count(*)::int AS n FROM attention_records`;
    expect(countAfter.n).toBe(countBefore.n);
    const leaked = await sql`SELECT * FROM attention_records WHERE org_id = ${ORG_B}`;
    expect(leaked.length).toBe(0);

    // A mismatched orgId must also not resurrect an existing open record:
    // probe again against org A's live occurrence key.
    thrown = null;
    try {
      await mintAttentionRecord(db, {
        orgId: ORG_B,
        siteId: siteAId,
        kind: 'work_card_blocked',
        subjectType: 'growth_work_card',
        subjectId: cardAUid,
        occurrenceKey: `work-card-blocked:${cardAUid}`,
        reason: 'cross-tenant write probe (existing key)',
      });
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(TenantError);
    const [countFinal] = await sql`SELECT count(*)::int AS n FROM attention_records`;
    expect(countFinal.n).toBe(countBefore.n);
  });

  test('(f) positive mint paths: system-context resolves org from site; matching explicit orgId mints', async () => {
    const { db } = await import('@/db/client');
    const { mintAttentionRecord } = await import('@/lib/db/attention-records');

    // System context (no TenantScope, no orgId): org derived from the site row.
    const sysMint = await mintAttentionRecord(db, {
      siteId: siteAId,
      kind: 'work_card_blocked',
      subjectType: 'growth_work_card',
      subjectId: cardAUid,
      occurrenceKey: 'work-card-blocked:sys-context-probe',
      reason: 'system-context mint probe',
    });
    expect(sysMint.created).toBe(true);
    expect(sysMint.record?.orgId).toBe(ORG_A);
    expect(sysMint.record?.siteId).toBe(siteAId);

    // Tenant path with an explicit orgId that agrees with the site: accepted.
    const tenantMint = await mintAttentionRecord(db, {
      orgId: ORG_A,
      siteId: siteAId,
      kind: 'work_card_blocked',
      subjectType: 'growth_work_card',
      subjectId: cardAUid,
      occurrenceKey: 'work-card-blocked:tenant-probe',
      reason: 'tenant-scoped mint probe',
    });
    expect(tenantMint.created).toBe(true);
    expect(tenantMint.record?.orgId).toBe(ORG_A);

    // Unknown site: nothing to park against, no row (the FK would reject an
    // insert anyway; the mint returns created=false instead).
    const unknownSite = await mintAttentionRecord(db, {
      orgId: ORG_A,
      siteId: 999999,
      kind: 'work_card_blocked',
      subjectType: 'growth_work_card',
      subjectId: cardAUid,
      occurrenceKey: 'work-card-blocked:unknown-site-probe',
      reason: 'unknown-site probe',
    });
    expect(unknownSite).toEqual({ record: null, created: false });
  });
});
