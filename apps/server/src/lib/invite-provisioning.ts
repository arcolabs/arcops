// INV-1 (KEH-178) — org provisioning on invitation redemption.
//
// Contract: an invite code's `metadata` may carry
//   { orgName: string, orgSlug?: string, role?: 'owner' }
// When the code is redeemed, the redeemer becomes OWNER of a freshly born org
// (orgs are ONLY born via invite codes — allowUserToCreateOrganization stays
// false). A code without metadata.orgName creates the user only (the
// arco.video shape, reserved).
//
// Properties:
//   * Transactional: org row + member row commit together.
//   * Idempotent: a replay for the same invitation reuses the org it already
//     provisioned (marker in organization.metadata) and only ensures the
//     member row. An org is never double-created per invitation, and a slug
//     collision NEVER attaches the redeemer to an org the invitation did not
//     provision (fall back to a suffixed slug instead).
//   * Serialized per invitation: a pg advisory xact lock on the invitation id
//     closes the check-then-insert race between two concurrent redeems of the
//     same code.
//
// DB access goes through `systemDb` (src/lib/db/tenant.ts): this is a system
// context — the onInvitationUsed callback has no request and no org to bind.

import { sql } from 'drizzle-orm';
import { systemDb } from '@/lib/db/tenant';
import { parseInviteMetadata, slugifyOrgName } from '@/lib/invite-metadata';
import {
  isBootstrapFirstAdminUser,
  isSelfHostedMode,
  parsePlatformAdminBaIds,
  PLATFORM_ADMIN_ORG_ID_SETTING_KEY,
  readExplicitInviteAdminOrgSlug,
  readExplicitPlatformAdminOrgId,
} from '@/lib/auth-policy';

export { inviteMetadataSchema, parseInviteMetadata, slugifyOrgName } from '@/lib/invite-metadata';
export type { InviteMetadata } from '@/lib/invite-metadata';

// Marker written into organization.metadata so a replay can find the org this
// invitation already provisioned WITHOUT trusting the slug (a slug may belong
// to a stranger's org — never join by slug alone).
function provisionMarker(invitationId: string): string {
  return JSON.stringify({ provisionedBy: 'invite-only', provisionedByInvitationId: invitationId });
}

interface InvitationLike {
  id: string;
  metadata?: unknown;
}

interface UserLike {
  id: string;
}

export interface ProvisionResult {
  orgId: string;
  slug: string;
  created: boolean;
}

export async function provisionOrgForInvitation(args: {
  invitation: InvitationLike;
  user: UserLike;
}): Promise<ProvisionResult | null> {
  const { invitation, user } = args;
  const meta = parseInviteMetadata(invitation.metadata);
  if (!meta) return null; // user-only signup (arco.video shape)

  return systemDb.transaction(async (tx) => {
    // Serialize concurrent redeems of the same invitation for the duration of
    // this transaction.
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${invitation.id}))`);

    // Replay: this invitation already birthed an org -> ensure membership only.
    // The LIKE match avoids `metadata::jsonb` (the column is TEXT and may hold
    // non-JSON from other writers — same lesson as countSiteConstrainedKeys).
    const existing = (await tx.execute(sql`
      SELECT id, slug FROM organization
      WHERE metadata LIKE ${'%"provisionedByInvitationId":"' + invitation.id + '"%'}
      LIMIT 1
    `)) as unknown as { id: string; slug: string }[];
    if (existing.length > 0) {
      await ensureMember(tx, existing[0].id, user.id);
      return { orgId: existing[0].id, slug: existing[0].slug, created: false };
    }

    const baseSlug = meta.orgSlug ?? slugifyOrgName(meta.orgName);
    const orgId = crypto.randomUUID();
    const marker = provisionMarker(invitation.id);

    let inserted = (await tx.execute(sql`
      INSERT INTO organization (id, name, slug, created_at, metadata)
      VALUES (${orgId}, ${meta.orgName}, ${baseSlug}, now(), ${marker})
      ON CONFLICT (slug) DO NOTHING
      RETURNING id, slug
    `)) as unknown as { id: string; slug: string }[];

    if (inserted.length === 0) {
      // Slug taken by an unrelated org — NEVER join it; mint a suffixed slug.
      const suffixSlug = `${baseSlug}-${invitation.id.slice(0, 8)}`;
      inserted = (await tx.execute(sql`
        INSERT INTO organization (id, name, slug, created_at, metadata)
        VALUES (${orgId}, ${meta.orgName}, ${suffixSlug}, now(), ${marker})
        ON CONFLICT (slug) DO NOTHING
        RETURNING id, slug
      `)) as unknown as { id: string; slug: string }[];
      if (inserted.length === 0) {
        throw new Error(
          `invite-provisioning: slug conflict on both ${baseSlug} and ${suffixSlug} (invitation ${invitation.id})`,
        );
      }
    }

    await ensureMember(tx, inserted[0].id, user.id);
    return { orgId: inserted[0].id, slug: inserted[0].slug, created: true };
  });
}

async function ensureMember(
  tx: { execute: (q: any) => Promise<unknown> },
  orgId: string,
  userId: string,
) {
  const rows = (await tx.execute(sql`
    SELECT id FROM member WHERE organization_id = ${orgId} AND user_id = ${userId} LIMIT 1
  `)) as unknown as { id: string }[];
  if (rows.length > 0) return;
  await tx.execute(sql`
    INSERT INTO member (id, organization_id, user_id, role, created_at)
    VALUES (${crypto.randomUUID()}, ${orgId}, ${userId}, 'owner', now())
  `);
}

export interface InviteAdminDeps {
  execute?: (query: any) => Promise<unknown>;
  env?: Record<string, string | undefined>;
}

async function isOrgOwnerOrAdmin(
  execute: (query: any) => Promise<unknown>,
  userId: string,
  orgId: string,
): Promise<boolean> {
  const rows = (await execute(sql`
    SELECT m.role FROM member m
    WHERE m.user_id = ${userId}
      AND m.organization_id = ${orgId}
      AND m.role IN ('owner', 'admin')
    LIMIT 1
  `)) as unknown as { role: string }[];
  return rows.length === 1;
}

// Fail-closed platform admin gate for invitation CRUD endpoints and
// requirePlatformAdminActor. Better Auth core has no user.role column (that is
// the admin plugin's field, which we do not mount). Resolution priority:
//   1. ARCOPS_PLATFORM_ADMIN_BA_IDS (explicit BA user ID allowlist)
//   2. PLATFORM_ADMIN_ORG_ID (explicit immutable org UUID; no fallthrough)
//   3. app_settings['platform_admin_org_id'] (persisted once on self-hosted
//      first-user workspace creation; no fallthrough to slug/bootstrap)
//   4. Explicit non-empty INVITE_ADMIN_ORG_SLUG (e.g. prod's "arco")
//   5. Self-hosted bootstrap compatibility (when ARCOPS_SELF_HOSTED is enabled
//      and none of PLATFORM_ADMIN_ORG_ID, app_settings, or INVITE_ADMIN_ORG_SLUG
//      is set): oldest registered user only
//   6. Fail-closed -> false (never defaults to 'arco-labs').
export async function isInviteAdmin(
  user: { id: string },
  deps: InviteAdminDeps = {},
): Promise<boolean> {
  const userId = typeof user?.id === 'string' ? user.id.trim() : '';
  if (!userId) return false;

  const env = deps.env ?? process.env;
  const execute = deps.execute ?? ((query: any) => systemDb.execute(query));

  if (parsePlatformAdminBaIds(env).includes(userId)) {
    return true;
  }

  const explicitOrgId = readExplicitPlatformAdminOrgId(env);
  if (explicitOrgId) {
    return isOrgOwnerOrAdmin(execute, userId, explicitOrgId);
  }

  const settingRows = (await execute(sql`
    SELECT value FROM app_settings
    WHERE key = ${PLATFORM_ADMIN_ORG_ID_SETTING_KEY}
    LIMIT 1
  `)) as unknown as { value: string | null }[];
  const persistedOrgId = settingRows[0]?.value?.trim();
  if (persistedOrgId) {
    return isOrgOwnerOrAdmin(execute, userId, persistedOrgId);
  }

  const explicitSlug = readExplicitInviteAdminOrgSlug(env);
  if (explicitSlug) {
    const rows = (await execute(sql`
      SELECT m.role FROM member m
      INNER JOIN organization o ON o.id = m.organization_id
      WHERE m.user_id = ${userId}
        AND o.slug = ${explicitSlug}
        AND m.role IN ('owner', 'admin')
      LIMIT 1
    `)) as unknown as { role: string }[];
    return rows.length === 1;
  }

  if (isSelfHostedMode(env)) {
    const oldestUsers = (await execute(sql`
      SELECT id FROM "user"
      ORDER BY created_at ASC, id ASC
      LIMIT 1
    `)) as unknown as { id: string }[];
    return isBootstrapFirstAdminUser({
      selfHosted: true,
      userId,
      oldestUsers,
    });
  }

  return false;
}
