// src/lib/db/workspace-features.ts
// Domain module for workspace_feature_grants. Only reachable through the
// TenantDB facade (raw db arrives as the first argument from tenant.ts, the
// sole raw-db module). This is the entitlement read used by the auth-layer
// feature gate; it must stay a pure point lookup with the activity predicate
// inline, because every gated request pays for it.

import { and, eq, gt, isNull, lte } from 'drizzle-orm';
import { workspaceFeatureGrants } from '@/db/schema';
import type { RawDb } from './internal';
import type { FeatureKey } from '@/lib/features/contracts';

export async function hasActiveWorkspaceFeatureGrant(
  db: RawDb,
  orgId: string,
  feature: FeatureKey,
  now: Date = new Date(),
): Promise<boolean> {
  const [row] = await db
    .select({ grantUid: workspaceFeatureGrants.grantUid })
    .from(workspaceFeatureGrants)
    .where(
      and(
        eq(workspaceFeatureGrants.orgId, orgId),
        eq(workspaceFeatureGrants.featureKey, feature),
        isNull(workspaceFeatureGrants.revokedAt),
        lte(workspaceFeatureGrants.startsAt, now),
        gt(workspaceFeatureGrants.expiresAt, now),
      ),
    )
    .limit(1);
  return row !== undefined;
}
