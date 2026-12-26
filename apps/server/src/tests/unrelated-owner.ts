// Every workspace a database-backed suite seeds needs an OWNER member.
//
// Two independent rules need it: migration 0032's guard, and the tenant-isolation
// job's last step, `verify:account-deletion-expand`, which asserts zero
// owner-less organizations across the WHOLE shared database - so a suite that
// inserts an `organization` with no owner `member` breaks a later unrelated PR's
// CI (AGENTS.md). These suites seed synthetic workspaces with no human member by
// design, so each supplies an unrelated owner instead.
//
// Why this file exists (2026-09-12): eighteen suites entered CI for the first
// time and eight of them leaked owner-less organizations. Seven stayed invisible
// because the new per-suite provisioning drops the schema before the next suite
// runs; the eighth (the last suite in the job) was visible the moment the job's
// invariant check ran after it. Relying on a later schema drop to erase a leak is
// the masking AGENTS.md already describes - so seed the owner, do not rely on it.
import type postgres from 'postgres';

export async function seedUnrelatedOwner(sql: postgres.Sql, orgId: string): Promise<void> {
  const ownerUserId = `usr_unrelated_owner_${orgId}`;
  await sql`
    INSERT INTO "user" (id, name, email, email_verified, created_at, updated_at)
    VALUES (${ownerUserId}, 'Unrelated Owner', ${`${ownerUserId}@example.test`}, true, now(), now())
  `;
  await sql`
    INSERT INTO member (id, organization_id, user_id, role, created_at)
    VALUES (${`mem_unrelated_owner_${orgId}`}, ${orgId}, ${ownerUserId}, 'owner', now())
  `;
}
