// Resolving a decision through the REAL route, with the REAL browser actor.
//
// `audit_events` stores a namespaced actor and `writeAuditEvent` validates the
// first segment against user/employee/system/server before any write. The one
// human path that resolves a decision record passes
// `requireCurrentOrgAdminActor(req).actor`, which is `browser:ba-user:<id>` (or
// `ts-token:user:<n>`) - a shape the validator rejects. Because the audit write
// shares the resolution's transaction, the throw rolled the resolution back:
// an operator clicking Resolve in the decision queue got a 422 and the record
// stayed open.
//
// The domain suite stayed green through all of this because it calls
// `resolveAttentionRecord` with a hand-written `user:1`, i.e. an actor shape a
// route never produces. This test closes that gap: it drives the real route
// through the real auth + tenant path with a real session, so the actor is the
// production one, and it asserts both halves - the resolution lands and the
// audit row it writes carries a namespace the schema accepts.
import { beforeAll, describe, expect, test } from 'bun:test';
import postgres from 'postgres';

import { signSessionCookie } from './ba-session-cookie';
import { assertDisposablePostgresUrl } from './disposable-postgres';

const PG_URL = process.env.ARCOPS_TEST_PG_URL ?? process.env.TEST_DATABASE_URL;
const HAS_DB = !!PG_URL;
if (HAS_DB) {
  assertDisposablePostgresUrl(PG_URL!, 'ARCOPS_TEST_PG_URL');
  process.env.DATABASE_URL = PG_URL!;
  process.env.DATABASE_URL_MIGRATE = PG_URL!;
  process.env.BETTER_AUTH_URL ||= 'http://localhost';
  process.env.BETTER_AUTH_SECRET ||= 'x'.repeat(32);
  process.env.ENCRYPTION_KEY ||= 'b'.repeat(64);
}

const maybe = HAS_DB ? describe : describe.skip;

type RouteHandlers = Record<
  string,
  (ctx: { request: Request; params?: Record<string, string | undefined> }) => Promise<Response>
>;

maybe('resolving a decision record as a real browser session (PostgreSQL)', () => {
  let sql: postgres.Sql;
  let handlers: RouteHandlers;
  let recordUid: string;
  let cookie: string;

  const url = (uid: string) => `http://localhost/api/attention-records/${uid}/resolve`;
  const call = (request: Request) =>
    (handlers.POST ?? handlers.GET)({ request, params: { recordUid } });

  beforeAll(async () => {
    process.env.DATABASE_URL = PG_URL!;
    sql = postgres(PG_URL!, { max: 2 });

    const setup = await import('./cross-tenant-setup');
    await setup.resetAndMigrate();
    const fixtures = await setup.seedCrossTenant();
    const signed = await signSessionCookie(
      fixtures.orgASessionToken,
      process.env.BETTER_AUTH_SECRET!,
    );
    cookie = `arcops.session_token=${signed}`;

    const tenantModule = await import('@/lib/db/tenant');
    const { mintAttentionRecord } = await import('@/lib/db/attention-records');
    const minted = await mintAttentionRecord(tenantModule.systemDb, {
      orgId: fixtures.orgAId,
      siteId: fixtures.orgASiteId,
      kind: 'work_card_blocked',
      subjectType: 'growth_work_card',
      subjectId: 'wc_resolve_actor_fixture',
      occurrenceKey: 'resolve-actor-fixture',
      reason: 'A Work card was parked and needs a human decision.',
    });
    expect(minted.record).not.toBeNull();
    recordUid = minted.record!.recordUid;

    const { Route } = await import('@/routes/api/attention-records/$recordUid/resolve');
    handlers = (Route as unknown as { options: { server: { handlers: RouteHandlers } } }).options
      .server.handlers;
  }, 300_000);

  test('the workspace admin resolves it, and the audit row keeps a legal actor namespace', async () => {
    const res = await call(
      new Request(url(recordUid), {
        method: 'POST',
        headers: {
          cookie,
          'content-type': 'application/json',
          // A browser sends both; `withAuth`'s same-origin check compares the
          // Origin host against x-forwarded-host and blocks when the latter is
          // absent, which a constructed Request never carries.
          origin: 'http://localhost',
          'x-forwarded-host': 'localhost',
        },
        body: JSON.stringify({ resolution: 'obeyed' }),
      }),
    );

    // The failure this test exists for: 422 invalid_audit_actor, with the
    // resolution rolled back. Both fields are asserted together so a failure
    // reports which 422 it was, not just that it was one.
    const body = await res.json();
    expect({ status: res.status, code: body?.error?.code }).toEqual({
      status: 200,
      code: undefined,
    });
    expect(body.attention_record.resolution).toBe('obeyed');

    const [stored] = await sql<{ resolved_at: Date | null; resolved_by: string | null }[]>`
      SELECT resolved_at, resolved_by FROM attention_records WHERE record_uid = ${recordUid}
    `;
    expect(stored.resolved_at).not.toBeNull();
    // The product field keeps the route's own actor shape: this test pins the
    // audit boundary, not a rename of the actor the UI/history already stores.
    expect(stored.resolved_by).toMatch(/^(browser|ts-token):/);

    const [audit] = await sql<{ actor: string; action: string; subject_id: string }[]>`
      SELECT actor, action, subject_id FROM audit_events
      WHERE action = 'attention_record.resolved' AND subject_id = ${recordUid}
    `;
    expect(audit?.action).toBe('attention_record.resolved');
    // The schema CHECK and writeAuditEvent both accept only these namespaces;
    // the assertion is on the class, so a future normalization stays free to
    // keep the richer identity.
    expect(audit?.actor).toMatch(/^(user|employee|system|server):/);
  });
});
