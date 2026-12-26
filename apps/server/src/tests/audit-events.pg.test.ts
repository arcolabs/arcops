// Real-Postgres integration test for the append-only durable audit log
// (DELIVERABLE 2). Asserts against real Postgres:
//   (c) the log REJECTS update/delete (row-level trigger), writes are
//       idempotent on the hashed identity (a retried write never duplicates),
//       and reads paginate by keyset plus filter by actor/action/time range.
//   (d) cross-tenant reads are refused: org B's TenantDB never sees org A's
//       events, even when filtering by org A's site.
//   Integration: the attention-record mechanism (DELIVERABLE 1) writes
//   work_card.blocked + attention_record.opened on park and
//   attention_record.resolved on resolve, each idempotently.
//
// Skips cleanly when ARCOPS_TEST_PG_URL is unset so plain `bun test` stays
// green. Run with BOTH ARCOPS_TEST_PG_URL and DATABASE_URL pointed at a
// disposable database (`ci` or `arcops_test_local`), under the shared flock.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import postgres from 'postgres';
import { assertDisposablePostgresUrl } from '@/tests/disposable-postgres';
import { seedUnrelatedOwner } from '@/tests/unrelated-owner';

const PG_URL = process.env.ARCOPS_TEST_PG_URL;
if (PG_URL) assertDisposablePostgresUrl(PG_URL, 'ARCOPS_TEST_PG_URL');
const describePg = PG_URL ? describe : describe.skip;

const ORG_A = 'org_audit_a';
const ORG_B = 'org_audit_b';
// Row-shape probes (does the column take this literal?) insert one row per
// accepted action. They live in their own workspace because every product read
// is org-scoped: a probe row in ORG_A is indistinguishable from an event ORG_A's
// own tests are counting, which is how the pagination walk and the attention
// resolve assertions first saw a row they never wrote.
const ORG_PROBE = 'org_audit_probe';

describePg('audit events (real Postgres defect surface)', () => {
  let sql: postgres.Sql;
  let TenantDB: typeof import('@/lib/db/tenant').TenantDB;
  let writeAuditEvent: typeof import('@/lib/db/audit-events').writeAuditEvent;
  let drizzleDb: any;
  let siteAId: number;
  let cardAUid: string;
  let handoffUid: string;
  let maxDispatchAttempts: number;

  beforeAll(async () => {
    process.env.DATABASE_URL = PG_URL!;
    process.env.ENCRYPTION_KEY ||= 'b'.repeat(64);
    sql = postgres(PG_URL!, { max: 2, connect_timeout: 15 });

    // A dispatch failure only PARKS the card (and therefore writes the
    // work_card.blocked + attention_record.opened events) once the bounded
    // attempts are exhausted; below that it is a retryable 'created'. The
    // fixture must stand at the exhausted state or it never parks anything.
    maxDispatchAttempts = 5;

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
      [ORG_A, 'audit-a'],
      [ORG_B, 'audit-b'],
      [ORG_PROBE, 'audit-probe'],
    ] as const) {
      await sql`INSERT INTO organization (id, name, slug, created_at)
                VALUES (${orgId}, ${orgId}, ${slug}, now())`;
    }
    // The job's last step asserts zero owner-less organizations across the
    // WHOLE shared database; these synthetic workspaces have no human member.
    for (const ownedOrgId of [ORG_A, ORG_B, ORG_PROBE] as const) {
      await seedUnrelatedOwner(sql, ownedOrgId);
    }
    const [siteA] = await sql`
      INSERT INTO sites (domain, name, org_id) VALUES ('audit-a.test', 'Audit A', ${ORG_A})
      RETURNING id
    `;
    siteAId = siteA.id;
    await sql`
      INSERT INTO sites (domain, name, org_id) VALUES ('audit-b.test', 'Audit B', ${ORG_B})
    `;

    // Attention-record fixtures: a card + handoff so the park/resolve path
    // emits its audit events.
    const [opp] = await sql`
      INSERT INTO organic_opportunities (
        opportunity_uid, site_id, type, dedupe_key, query, page_url,
        score, confidence, evidence_json, status
      ) VALUES (
        'oop_audit_a1', ${siteAId}, 'search_ctr_gap', 'oop_audit_a1',
        'audit a1', 'https://a.test/audit-a1', 1, 'high', '{}'::jsonb, 'open'
      ) RETURNING id
    `;
    cardAUid = 'gwc_audit_a1';
    const [card] = await sql`
      INSERT INTO growth_work_cards (
        work_card_uid, site_id, opportunity_id, title, status,
        change_kind, page_url, primary_query, hypothesis, primary_metric,
        baseline_json, measurement_json, constraints_json
      ) VALUES (
        ${cardAUid}, ${siteAId}, ${opp.id}, 'Audit card A1', 'in_progress',
        'snippet_metadata', 'https://a.test/audit-a1', 'audit a1',
        'audit test', 'search_ctr', '{}'::jsonb, '{}'::jsonb, '{}'::jsonb
      ) RETURNING id
    `;
    handoffUid = 'handoff_audit_a1';
    await sql`
      INSERT INTO coding_handoffs (
        handoff_uid, site_id, work_card_id, bridge_type, status, task_json,
        dispatch_attempts
      ) VALUES (
        ${handoffUid}, ${siteAId}, ${card.id}, 'daytona', 'dispatched', '{}'::jsonb,
        ${maxDispatchAttempts}
      )
    `;

    const tenant = await import('@/lib/db/tenant');
    const auditEvents = await import('@/lib/db/audit-events');
    const client = await import('@/db/client');
    drizzleDb = client.db;
    // Warm up the shared global pool here (its first connection through the
    // tunnel can stall longer than a test's timeout budget); a failed
    // warm-up must fail beforeAll, not a random mid-suite test.
    await (drizzleDb as any).$client`SELECT 1`;
    TenantDB = tenant.TenantDB;
    writeAuditEvent = auditEvents.writeAuditEvent;
  });

  afterAll(async () => {
    // Tear every pool down explicitly: postgres.js keep-alive sockets have
    // otherwise kept bun test alive past completion on the shared tunnel.
    await (drizzleDb as any)?.$client?.end().catch(() => {});
    await sql.end();
  });

  test('(c1) update and delete are rejected: the log is append-only', async () => {
    // Raw-pool probe: even a direct SQL session cannot mutate the log.
    await sql`
      INSERT INTO audit_events (
        event_uid, org_id, site_id, actor, action, subject_type, subject_id,
        payload_json, idempotency_key, occurred_at
      ) VALUES (
        'probe_append_only', ${ORG_A}, ${siteAId}, 'system:test', 'work_card.blocked',
        'growth_work_card', 'gwc_probe', '{"note":"append-only probe"}'::jsonb,
        'probe:append-only', now()
      ) ON CONFLICT DO NOTHING
    `;
    // NOTE: bun 1.4's expect().rejects busy-loops on a rejected postgres.js
    // thenable (hangs the test AND the process exit) - catch explicitly.
    let updateError: unknown = null;
    try {
      await sql`UPDATE audit_events SET action = 'attention_record.opened' WHERE org_id = ${ORG_A}`;
    } catch (e) {
      updateError = e;
    }
    expect(String((updateError as Error | null)?.message)).toMatch(/append-only/i);
    let deleteError: unknown = null;
    try {
      await sql`DELETE FROM audit_events WHERE org_id = ${ORG_A}`;
    } catch (e) {
      deleteError = e;
    }
    expect(String((deleteError as Error | null)?.message)).toMatch(/append-only/i);
    const [row] = await sql`
      SELECT action FROM audit_events
      WHERE org_id = ${ORG_A} AND idempotency_key = ${'probe:append-only'}
    `;
    expect(row.action).toBe('work_card.blocked');
  });

  // 0089: append-only must not mean "the subject can never be deleted". The
  // exemption is narrow (trigger depth > 1, i.e. a foreign-key cascade), and
  // this test is what stops it from widening into "any delete is fine".
  test('(c1b) deleting a site keeps its history; deleting the org takes its rows', async () => {
    await sql`
      INSERT INTO organization (id, name, slug, created_at)
      VALUES ('org_audit_cascade', 'org_audit_cascade', 'audit-cascade', now())
    `;
    const [site] = await sql`
      INSERT INTO sites (domain, name, org_id)
      VALUES ('audit-cascade.test', 'Audit cascade', 'org_audit_cascade')
      RETURNING id
    `;
    await sql`
      INSERT INTO audit_events (
        event_uid, org_id, site_id, actor, action, subject_type, subject_id,
        payload_json, idempotency_key, occurred_at
      ) VALUES (
        'probe_cascade', 'org_audit_cascade', ${site.id}, 'server:test',
        'work_card.blocked', 'growth_work_card', 'gwc_cascade',
        '{"site":"audit-cascade.test"}'::jsonb, 'probe:cascade', now()
      )
    `;

    // The product's site-deletion route does exactly this (`routes/api/sites/$id.ts`),
    // and before 0089 it raised `audit_events is append-only: DELETE is not permitted`.
    await sql`DELETE FROM sites WHERE id = ${site.id}`;

    const [kept] = await sql`
      SELECT site_id, payload_json FROM audit_events WHERE event_uid = 'probe_cascade'
    `;
    expect(kept.site_id).toBeNull();
    expect((kept.payload_json as { site: string }).site).toBe('audit-cascade.test');

    // The org cascade still removes the rows: a deleted workspace has no reader.
    await sql`DELETE FROM organization WHERE id = 'org_audit_cascade'`;
    const [gone] = await sql`
      SELECT count(*)::int AS n FROM audit_events WHERE event_uid = 'probe_cascade'
    `;
    expect(gone.n).toBe(0);
  });

  test('(c1c) the action check takes the product vocabulary and refuses a malformed one', async () => {
    const { AUDIT_EVENT_ACTIONS } = await import('@/db/schema');
    // The ledger's native actions plus actions that already exist on the legacy
    // log: 0089 replaced the closed list with a shape check precisely so a
    // ported call site needs no migration.
    const accepted = [
      ...AUDIT_EVENT_ACTIONS,
      'inbox.thread.close',
      'site.runtime_approval_granted',
      'platform_billing.checkout_confirmed',
    ];
    for (const action of accepted) {
      await sql`
        INSERT INTO audit_events (
          event_uid, org_id, site_id, actor, action, subject_type, subject_id,
          payload_json, idempotency_key, occurred_at
        ) VALUES (
          ${`probe_vocab_${action}`}, ${ORG_PROBE}, ${siteAId}, 'system:test',
          ${action}, 'probe', ${action}, NULL, ${`probe:vocab:${action}`}, now()
        )
      `;
    }
    const [counted] = await sql`
      SELECT count(*)::int AS n FROM audit_events
      WHERE org_id = ${ORG_PROBE} AND idempotency_key LIKE 'probe:vocab:%'
    `;
    expect(counted.n).toBe(accepted.length);

    for (const bad of [
      'mark_read',
      'Inbox.Thread.Close',
      'inbox',
      'inbox..close',
      '.inbox',
      'inbox.',
    ]) {
      let error: unknown = null;
      try {
        await sql`
          INSERT INTO audit_events (
            event_uid, org_id, site_id, actor, action, subject_type, subject_id,
            payload_json, idempotency_key, occurred_at
          ) VALUES (
            ${`probe_bad_${bad}`}, ${ORG_PROBE}, ${siteAId}, 'system:test',
            ${bad}, 'probe', 'probe', NULL, ${`probe:bad:${bad}`}, now()
          )
        `;
      } catch (e) {
        error = e;
      }
      expect(String((error as Error | null)?.message)).toMatch(/audit_events_action_ck/);
    }
  });

  test('(c1d) the actor check admits the api_key namespace and refuses a bare identity', async () => {
    await sql`
      INSERT INTO audit_events (
        event_uid, org_id, site_id, actor, action, subject_type, subject_id,
        payload_json, idempotency_key, occurred_at
      ) VALUES (
        'probe_actor_api_key', ${ORG_PROBE}, NULL, 'api_key:key_probe',
        'api_key.create', 'api_key', 'key_probe', NULL, 'probe:actor:api_key', now()
      )
    `;
    for (const bad of ['nobody', 'api-key:1', 'User:1', 'api_key']) {
      let error: unknown = null;
      try {
        await sql`
          INSERT INTO audit_events (
            event_uid, org_id, site_id, actor, action, subject_type, subject_id,
            payload_json, idempotency_key, occurred_at
          ) VALUES (
            ${`probe_bad_actor_${bad}`}, ${ORG_PROBE}, NULL, ${bad},
            'api_key.create', 'api_key', 'key_probe', NULL, ${`probe:bad:actor:${bad}`}, now()
          )
        `;
      } catch (e) {
        error = e;
      }
      expect(String((error as Error | null)?.message)).toMatch(/audit_events_actor_ck/);
    }
  });

  test('(c2) writes are idempotent on the hashed identity', async () => {
    const input = {
      orgId: ORG_A,
      siteId: siteAId,
      actor: 'employee:runtime',
      action: 'work_card.blocked',
      subjectType: 'growth_work_card',
      subjectId: 'gwc_idem',
      payloadJson: { failureCode: 'coding_sandbox_crashed' },
      idempotencyKey: 'idem:work-card-blocked:gwc_idem',
      occurredAt: new Date('2026-09-11T00:01:00Z'),
    } as const;
    const first = await writeAuditEvent(drizzleDb, { ...input });
    const retry = await writeAuditEvent(drizzleDb, { ...input });
    expect(first.created).toBe(true);
    expect(retry.created).toBe(false);
    const rows = await sql`
      SELECT * FROM audit_events
      WHERE org_id = ${ORG_A} AND action = 'work_card.blocked' AND subject_id = 'gwc_idem'
    `;
    expect(rows.length).toBe(1);
    expect(String(rows[0].idempotency_key)).toMatch(/^[0-9a-f]{64}$/);
  });

  test('(c3) keyset pagination walks all pages without overlap; filters apply', async () => {
    for (let i = 1; i <= 5; i++) {
      await writeAuditEvent(drizzleDb, {
        orgId: ORG_A,
        siteId: siteAId,
        actor: i % 2 === 0 ? 'user:7' : 'employee:runtime',
        action: 'attention_record.opened',
        subjectType: 'attention_record',
        subjectId: `attn_page_${i}`,
        payloadJson: { i },
        idempotencyKey: `page:${ORG_A}:${i}`,
        occurredAt: new Date(`2026-09-11T00:0${i}:00Z`),
      });
    }
    const tdbA = TenantDB.forOrg(ORG_A);
    const seen: string[] = [];
    let cursor: number | null | undefined;
    let pages = 0;
    do {
      // Bounded: a non-advancing cursor must fail here, never spin.
      if (++pages > 10) throw new Error(`keyset cursor did not drain after ${pages} pages`);
      const page = await tdbA.listAuditEvents({
        siteId: siteAId,
        action: 'attention_record.opened',
        beforeId: cursor ?? undefined,
        limit: 2,
      });
      seen.push(...page.events.map((e) => e.subjectId));
      cursor = page.nextCursor;
    } while (cursor);
    expect(seen).toEqual([
      'attn_page_5',
      'attn_page_4',
      'attn_page_3',
      'attn_page_2',
      'attn_page_1',
    ]);

    const byActor = await tdbA.listAuditEvents({ siteId: siteAId, actor: 'user:7', limit: 10 });
    expect(byActor.events.length).toBe(2);
    const byTime = await tdbA.listAuditEvents({
      siteId: siteAId,
      action: 'attention_record.opened',
      from: new Date('2026-09-11T00:02:00Z'),
      to: new Date('2026-09-11T00:04:00Z'),
      limit: 10,
    });
    // from/to are inclusive on occurred_at.
    expect(byTime.events.map((e) => e.subjectId)).toEqual([
      'attn_page_4',
      'attn_page_3',
      'attn_page_2',
    ]);
  });

  test('(d) cross-tenant reads are refused', async () => {
    const tdbB = TenantDB.forOrg(ORG_B);
    const all = await tdbB.listAuditEvents({ limit: 10 });
    expect(all.events.length).toBe(0);
    const filtered = await tdbB.listAuditEvents({ siteId: siteAId, limit: 10 });
    expect(filtered.events.length).toBe(0);
  });

  test('attention park/resolve writes its state transitions idempotently', async () => {
    const tdbA = TenantDB.forOrg(ORG_A);
    const { mintBlockedWorkCardRecord } = await import('@/lib/db/attention-records');
    const [cardRow] = await sql`
      SELECT id FROM growth_work_cards WHERE work_card_uid = ${cardAUid}
    `;
    await mintBlockedWorkCardRecord(drizzleDb, {
      orgId: ORG_A,
      siteId: siteAId,
      workCardId: cardRow.id,
      failureCode: 'coding_sandbox_crashed',
      actor: 'server:employee-control',
    });

    let events = await sql`
      SELECT * FROM audit_events
      WHERE org_id = ${ORG_A} AND action = 'work_card.blocked' AND subject_id = ${cardAUid}
    `;
    expect(events.length).toBe(1);
    expect(events[0].actor).toBe('server:employee-control');
    expect(events[0].subject_type).toBe('growth_work_card');
    expect(events[0].subject_id).toBe(cardAUid);
    expect((events[0].payload_json as { failureCode?: string }).failureCode).toBe(
      'coding_sandbox_crashed',
    );
    const opened = await sql`
      SELECT * FROM audit_events
      WHERE org_id = ${ORG_A} AND action = 'attention_record.opened'
        AND subject_type = 'attention_record' AND subject_id NOT LIKE 'attn_page_%'
    `;
    expect(opened.length).toBe(1);

    // A repeat occurrence of the same blocked condition does not duplicate
    // either event (same occurrence identity).
    await mintBlockedWorkCardRecord(drizzleDb, {
      orgId: ORG_A,
      siteId: siteAId,
      workCardId: cardRow.id,
      failureCode: 'coding_sandbox_crashed',
      actor: 'server:employee-control',
    });
    events = await sql`
      SELECT * FROM audit_events
      WHERE org_id = ${ORG_A} AND action = 'work_card.blocked' AND subject_id = ${cardAUid}
    `;
    expect(events.length).toBe(1);

    const [record] = await sql`
      SELECT record_uid FROM attention_records WHERE org_id = ${ORG_A}
    `;
    await tdbA.resolveAttentionRecord({
      recordUid: record.record_uid,
      resolution: 'approved',
      resolvedBy: 'user:3',
    });
    const resolved = await sql`
      SELECT * FROM audit_events WHERE org_id = ${ORG_A} AND action = 'attention_record.resolved'
    `;
    expect(resolved.length).toBe(1);
    expect(resolved[0].actor).toBe('user:3');
    expect(resolved[0].subject_type).toBe('attention_record');

    // Idempotent re-resolve is a no-op: no duplicate resolved event.
    await tdbA.resolveAttentionRecord({
      recordUid: record.record_uid,
      resolution: 'approved',
      resolvedBy: 'user:3',
    });
    const resolvedAgain = await sql`
      SELECT * FROM audit_events WHERE org_id = ${ORG_A} AND action = 'attention_record.resolved'
    `;
    expect(resolvedAgain.length).toBe(1);
  });

  // The Action filter's options come from this read, so its tenant behaviour is
  // part of the surface: a workspace must never be offered another workspace's
  // action names, and a product filter must narrow the options to that product.
  test('(e1) the action facets are org-scoped and honour the site filter', async () => {
    const tdbA = TenantDB.forOrg(ORG_A);
    const tdbB = TenantDB.forOrg(ORG_B);
    await sql`
      INSERT INTO audit_events (
        event_uid, org_id, site_id, actor, action, subject_type, subject_id,
        payload_json, idempotency_key, occurred_at
      ) VALUES
        ('probe_facet_a_site', ${ORG_A}, ${siteAId}, 'user:1', 'facet.only_on_site_a',
         'probe', 'x', NULL, 'probe:facet:a:site', now()),
        ('probe_facet_a_org', ${ORG_A}, NULL, 'user:1', 'facet.only_on_org_a',
         'probe', 'x', NULL, 'probe:facet:a:org', now()),
        ('probe_facet_b', ${ORG_B}, NULL, 'user:1', 'facet.only_on_org_b',
         'probe', 'x', NULL, 'probe:facet:b', now())
    `;

    const all = await tdbA.listAuditEventActions();
    expect(all).toContain('facet.only_on_site_a');
    expect(all).toContain('facet.only_on_org_a');
    expect(all).not.toContain('facet.only_on_org_b');

    const scoped = await tdbA.listAuditEventActions({ siteId: siteAId });
    expect(scoped).toContain('facet.only_on_site_a');
    expect(scoped).not.toContain('facet.only_on_org_a');

    // Sorted, so the operator's list does not reshuffle between reads.
    expect([...all].sort()).toEqual(all);
  });
});
