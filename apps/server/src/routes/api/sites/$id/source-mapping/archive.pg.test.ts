import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import postgres from 'postgres';
import { assertDisposablePostgresUrl } from '@/tests/disposable-postgres';

const PG_URL = process.env.ARCOPS_TEST_PG_URL;
if (PG_URL) assertDisposablePostgresUrl(PG_URL, 'ARCOPS_TEST_PG_URL');
const describePg = PG_URL ? describe : describe.skip;

const ORG_ID = 'source-archive-org';
const OTHER_ORG_ID = 'source-archive-other-org';
const ADMIN_ID = 'source-archive-admin';
const MEMBER_ID = 'source-archive-member';

function response() {
  const value: any = { statusCode: 0, body: null, headers: {} };
  value.status = (code: number) => {
    value.statusCode = code;
    return value;
  };
  value.json = (body: unknown) => {
    value.body = body;
    return value;
  };
  value.setHeader = (name: string, headerValue: string) => {
    value.headers[name] = headerValue;
  };
  return value;
}

describePg('orphaned source mapping archive route', () => {
  let sql: postgres.Sql;
  let archiveSourceMapping: (req: any, res: any) => Promise<unknown>;
  let siteId: number;

  beforeAll(async () => {
    process.env.DATABASE_URL = PG_URL!;
    sql = postgres(PG_URL!, { max: 2 });
    await sql.unsafe('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
    const migrationDir = path.join(import.meta.dir, '../../../../../db/migrations');
    for (const file of readdirSync(migrationDir)
      .filter((f) => f.endsWith('.sql'))
      .sort()) {
      const text = readFileSync(path.join(migrationDir, file), 'utf8');
      for (const statement of text.split('--> statement-breakpoint')) {
        if (statement.trim()) await sql.unsafe(statement);
      }
    }

    await sql`
      INSERT INTO organization (id, name, slug, created_at)
      VALUES (${ORG_ID}, 'Source Archive Org', 'source-archive-org', now()),
             (${OTHER_ORG_ID}, 'Other Org', 'source-archive-other-org', now())
    `;
    await sql`
      INSERT INTO "user" (id, name, email, email_verified, created_at, updated_at)
      VALUES (${ADMIN_ID}, 'Source Admin', 'source-admin@test.dev', true, now(), now()),
             (${MEMBER_ID}, 'Source Member', 'source-member@test.dev', true, now(), now())
    `;
    await sql`
      INSERT INTO member (id, organization_id, user_id, role, created_at)
      VALUES ('source-admin-member', ${ORG_ID}, ${ADMIN_ID}, 'owner', now()),
             ('source-member-member', ${ORG_ID}, ${MEMBER_ID}, 'member', now())
    `;
    const [site] = await sql`
      INSERT INTO sites (org_id, domain, name)
      VALUES (${ORG_ID}, 'source-archive.test', 'Source Archive')
      RETURNING id
    `;
    siteId = site.id;
    await sql`
      INSERT INTO site_git_sources
        (site_id, org_id, repository_url, default_ref, verification_commands, page_mappings)
      VALUES
        (${siteId}, ${ORG_ID}, 'https://github.com/example/source.git', 'main', '[]'::jsonb, '[]'::jsonb)
    `;

    ({ archiveSourceMapping } = await import('@/routes/api/sites/$id/source-mapping/archive'));
  }, 60_000);

  afterAll(async () => {
    await sql?.end({ timeout: 2 });
  });

  test('archives a genuinely orphaned source row and writes an audit record', async () => {
    const res = response();
    await archiveSourceMapping(
      {
        method: 'POST',
        query: { id: String(siteId) },
        body: { reason: 'Repository binding was removed and the source is abandoned.' },
        user: { baUserId: ADMIN_ID, email: 'source-admin@test.dev' },
        org: { orgId: ORG_ID },
      },
      res,
    );

    expect(res.statusCode).toBe(200);
    expect(res.body.archived).toBe(true);
    const [source] = await sql`
      SELECT archived_at FROM site_git_sources WHERE site_id = ${siteId} AND org_id = ${ORG_ID}
    `;
    expect(source.archived_at).not.toBeNull();

    const [audit] = await sql`
      SELECT action, actor, org_id, site_id, payload_json
      FROM audit_events
      WHERE action = 'site.git_source_archived' AND site_id = ${siteId}
      ORDER BY occurred_at DESC LIMIT 1
    `;
    expect(audit.action).toBe('site.git_source_archived');
    expect(audit.actor).toBe('user:source-admin@test.dev');
    expect(audit.org_id).toBe(ORG_ID);
    expect(audit.payload_json.reason).toContain('Repository binding');
    expect(audit.payload_json.archived_at).toBeTruthy();
  });

  test('refuses archive with a typed error while work still references the site source', async () => {
    await sql`
      UPDATE site_git_sources SET archived_at = NULL WHERE site_id = ${siteId}
    `;
    const [opportunity] = await sql`
      INSERT INTO organic_opportunities
        (site_id, opportunity_uid, type, dedupe_key, query, page_url, score, confidence, evidence_json)
      VALUES
        (${siteId}, 'source-archive-opportunity', 'agent_discovered', 'source-archive-dedupe',
         'source query', 'https://source-archive.test/', 1, 'medium', '{}'::jsonb)
      RETURNING id
    `;
    await sql`
      INSERT INTO growth_work_cards
        (work_card_uid, site_id, opportunity_id, title, status, change_kind, page_url,
         primary_query, hypothesis, primary_metric, baseline_json, measurement_json, constraints_json)
      VALUES
        ('source-archive-card', ${siteId}, ${opportunity.id}, 'Live source work', 'in_progress',
         'existing_page', 'https://source-archive.test/', 'source query', 'test', 'search_ctr',
         '{}'::jsonb, '{"schemaVersion":1,"baselineDays":1,"observationDays":1,"dataLagDays":1,"primaryMetric":"search_ctr","guardrails":[]}'::jsonb,
         '{"schemaVersion":1,"allowed":[],"forbidden":[]}'::jsonb)
    `;

    const res = response();
    await archiveSourceMapping(
      {
        method: 'POST',
        query: { id: String(siteId) },
        body: { reason: 'Attempt archive while work is live.' },
        user: { baUserId: ADMIN_ID, email: 'source-admin@test.dev' },
        org: { orgId: ORG_ID },
      },
      res,
    );

    expect(res.statusCode).toBe(409);
    expect(res.body.error.code).toBe('site_git_source_not_orphaned');
    const [source] = await sql`SELECT archived_at FROM site_git_sources WHERE site_id = ${siteId}`;
    expect(source.archived_at).toBeNull();
  });

  test('rejects non-POST methods before authorization or mutation', async () => {
    const [beforeSource] = await sql`
      SELECT archived_at FROM site_git_sources WHERE site_id = ${siteId} AND org_id = ${ORG_ID}
    `;
    const [beforeAudit] = await sql`
      SELECT count(*)::int AS count FROM audit_events
      WHERE action = 'site.git_source_archived' AND site_id = ${siteId}
    `;
    for (const method of ['DELETE', 'PATCH']) {
      const res = response();
      await archiveSourceMapping(
        {
          method,
          query: { id: String(siteId) },
          body: { reason: 'must not be accepted for this route' },
          user: { baUserId: ADMIN_ID, email: 'source-admin@test.dev' },
          org: { orgId: ORG_ID },
        },
        res,
      );
      expect(res.statusCode).toBe(405);
      expect(res.headers.Allow).toBe('POST');
    }
    const [afterSource] = await sql`
      SELECT archived_at FROM site_git_sources WHERE site_id = ${siteId} AND org_id = ${ORG_ID}
    `;
    const [afterAudit] = await sql`
      SELECT count(*)::int AS count FROM audit_events
      WHERE action = 'site.git_source_archived' AND site_id = ${siteId}
    `;
    expect(afterSource.archived_at).toEqual(beforeSource.archived_at);
    expect(afterAudit.count).toBe(beforeAudit.count);
  });

  test('refuses a non-admin and a cross-org caller', async () => {
    const memberRes = response();
    await archiveSourceMapping(
      {
        method: 'POST',
        query: { id: String(siteId) },
        body: { reason: 'Member must not archive.' },
        user: { baUserId: MEMBER_ID },
        org: { orgId: ORG_ID },
      },
      memberRes,
    );
    expect(memberRes.statusCode).toBe(403);
    expect(memberRes.body.error.code).toBe('workspace_admin_required');

    const crossOrgRes = response();
    await archiveSourceMapping(
      {
        method: 'POST',
        query: { id: String(siteId) },
        body: { reason: 'Cross-org access must not archive.' },
        user: { baUserId: ADMIN_ID, email: 'source-admin@test.dev' },
        org: { orgId: OTHER_ORG_ID },
      },
      crossOrgRes,
    );
    expect(crossOrgRes.statusCode).toBe(404);
    expect(crossOrgRes.body.error.code).toBe('not_found');
  });
});
