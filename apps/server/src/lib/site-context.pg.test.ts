import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import postgres from 'postgres';

const PG_URL = process.env.ARCOPS_TEST_PG_URL;
const describePg = PG_URL ? describe : describe.skip;

describePg('Site Context (PostgreSQL)', () => {
  const orgId = `org_context_${Date.now()}`;
  let sql: ReturnType<typeof postgres>;
  let siteId = 0;

  beforeAll(async () => {
    sql = postgres(PG_URL!, { max: 2, prepare: false });
    await sql`INSERT INTO organization (id, name, slug, created_at) VALUES (${orgId}, 'Context Test', ${orgId}, now())`;
    const [site] = await sql<{ id: number }[]>`
      INSERT INTO sites (org_id, domain, name)
      VALUES (${orgId}, ${`${orgId}.example.test`}, 'Context Test')
      RETURNING id
    `;
    siteId = site.id;
  });

  afterAll(async () => {
    await sql.end({ timeout: 5 });
  });

  test('preserves version history across conflict, archive, and restore', async () => {
    const {
      archiveNode,
      ContextVersionConflictError,
      createNode,
      ensureSiteContext,
      getNodes,
      getNodeVersions,
      renderContextMarkdown,
      restoreNodeVersion,
      updateNode,
    } = await import('./site-context');

    await ensureSiteContext(siteId);
    const seededNodes = await getNodes(siteId);
    const root = seededNodes.find((node) => node.kind === 'root');
    const growthMemory = seededNodes.find((node) => node.path === 'growth-memory');
    expect(root).toBeDefined();
    expect(growthMemory).toMatchObject({
      status: 'active',
      writePolicy: 'system_sync',
      version: 1,
    });

    const created = await createNode({
      siteId,
      parentId: root!.id,
      kind: 'domain',
      title: 'Acceptance document',
      bodyMd: 'Initial body.',
      actor: { type: 'human', email: 'context-test@example.test' },
    });
    const edited = await updateNode(
      siteId,
      created.id,
      { bodyMd: 'Changed body.' },
      { type: 'human', email: 'context-test@example.test' },
      { expectedVersion: created.version },
    );
    expect(edited.version).toBe(2);

    let conflict: unknown;
    try {
      await updateNode(
        siteId,
        created.id,
        { bodyMd: 'Stale overwrite.' },
        { type: 'human', email: 'context-test@example.test' },
        { expectedVersion: created.version },
      );
    } catch (error) {
      conflict = error;
    }
    expect(conflict).toBeInstanceOf(ContextVersionConflictError);
    expect((conflict as InstanceType<typeof ContextVersionConflictError>).currentVersion).toBe(
      edited.version,
    );

    const archived = await archiveNode(
      siteId,
      created.id,
      { type: 'human', email: 'context-test@example.test' },
      edited.version,
    );
    expect(archived).toMatchObject({ status: 'archived', version: 3 });
    expect(await renderContextMarkdown(siteId)).not.toContain('Acceptance document');

    const restored = await restoreNodeVersion(
      siteId,
      created.id,
      edited.version,
      { type: 'human', email: 'context-test@example.test' },
      archived.version,
    );
    expect(restored).toMatchObject({ status: 'active', version: 4, bodyMd: 'Changed body.' });
    expect(await renderContextMarkdown(siteId)).toContain('Changed body.');

    const versions = await getNodeVersions(created.id);
    expect(
      versions.map((version) => [version.version, version.changeType, version.status]),
    ).toEqual([
      [1, 'added', 'active'],
      [2, 'edited', 'active'],
      [3, 'removed', 'archived'],
      [4, 'edited', 'active'],
    ]);

    const ciSynced = await createNode({
      siteId,
      parentId: root!.id,
      kind: 'leaf',
      title: 'Fact Sheet',
      bodyMd: 'CI-synced facts.',
      writePolicy: 'ci_sync',
      actor: { type: 'agent', ref: 'ci-sync', agentRunId: 999_999_999 },
    });
    expect(ciSynced.writePolicy).toBe('ci_sync');
    const ciVersions = await getNodeVersions(ciSynced.id);
    expect(ciVersions[0]?.writePolicy).toBe('ci_sync');
    expect(ciVersions[0]?.agentRunId).toBe(999_999_999);
  }, 20_000);
});
