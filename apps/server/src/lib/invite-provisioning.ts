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

// Admin gate for the plugin's invitation CRUD endpoints. Better Auth core has
// no user.role column (that is the admin plugin's field, which we do not
// mount), so the plugin default would fail-closed for everyone. An invite
// admin = owner/admin member of the bootstrap admin org (INVITE_ADMIN_ORG_SLUG,
// default arco-labs). Everyone else: 403.
export async function isInviteAdmin(user: { id: string }): Promise<boolean> {
  const slug = process.env.INVITE_ADMIN_ORG_SLUG ?? 'arco-labs';
  const rows = (await systemDb.execute(sql`
    SELECT m.role FROM member m
    INNER JOIN organization o ON o.id = m.organization_id
    WHERE m.user_id = ${user.id}
      AND o.slug = ${slug}
      AND m.role IN ('owner', 'admin')
    LIMIT 1
  `)) as unknown as { role: string }[];
  return rows.length === 1;
}
