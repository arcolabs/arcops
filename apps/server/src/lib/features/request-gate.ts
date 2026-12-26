// Shared feature gate for the auth wrappers and the MCP endpoint. The org is
// already pinned by the time this runs (the api-key and session branches of
// withAuth/withAuthOrToken resolve it before handing off; MCP resolves it via
// resolveApiKey), so the gate is a pure post-auth deny.
//
// Deny code mirrors the cross-org boundary: 404 feature_not_available:
// An unentitled workspace must not learn the endpoint exists, same as a
// foreign-org site id.

import { jsonError } from '@/lib/api-error';
import { featureEnabledForOrg } from './gate';
import { canonicalFeatureKey, type FeatureKey } from './contracts';

export async function featureAllowedForOrgId(
  feature: FeatureKey,
  orgId: string | null | undefined,
): Promise<boolean> {
  // For transports without the req/res shim (MCP's fetch-native Response).
  // Fail closed: any doubt denies.
  return featureEnabledForOrg(canonicalFeatureKey(feature), orgId);
}

export async function ensureFeatureForRequest(
  req: any,
  res: any,
  feature: FeatureKey,
): Promise<boolean> {
  // Returns true when the request may proceed; false means a response was
  // already sent. Fail closed: any doubt denies.
  const orgId: string | null | undefined = req.org?.orgId ?? null;
  if (await featureEnabledForOrg(canonicalFeatureKey(feature), orgId)) return true;
  jsonError(res, {
    code: 'feature_not_available',
    message: 'Not found.',
    httpStatus: 404,
  });
  return false;
}
