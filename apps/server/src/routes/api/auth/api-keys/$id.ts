import { createFileRoute } from '@tanstack/react-router';
import { allMethods } from '@/server/next-shim';

import { withBaSession } from '@/lib/ba-session';
import { listOrgApiKeys, resolveBaUserOrgMembership, revokeOrgApiKey } from '@/lib/auth';
import { logAudit } from '@/lib/audit';

// KEH-172 + Phase B: revoke (disable) a BA api-key. BA-session-authed and org-scoped:
// the key is disabled only if its reference_id matches the caller's org, so a
// caller can never touch another org's key. Revocation is allowed for owner/admin
// OR the key's creator (`metadata.createdByUserId === req.user.baUserId`).

function parseCreatedByUserIdFromMetadata(metadata: string | null): string | null {
  if (!metadata) return null;
  try {
    const raw = (JSON.parse(metadata) as { createdByUserId?: unknown } | null)?.createdByUserId;
    if (typeof raw !== 'string') return null;
    const trimmed = raw.trim();
    return trimmed.length > 0 ? trimmed : null;
  } catch {
    return null;
  }
}

export const routeHandler = withBaSession(async function handler(req, res) {
  if (req.method !== 'DELETE') {
    res.setHeader('Allow', 'DELETE');
    return res.status(405).json({ error: 'Method not allowed' });
  }

  const keyId = req.params?.id ?? req.query?.id;
  if (typeof keyId !== 'string' || keyId.length === 0) {
    return res.status(400).json({ error: 'key id required' });
  }

  const membership = await resolveBaUserOrgMembership(
    req.user.baUserId,
    (req.query as any)?.organizationId ?? null,
  );
  if (!membership) {
    return res
      .status(403)
      .json({ error: 'Not a member of the target organization (or no single org binding).' });
  }
  const isAdminOrOwner = membership.role === 'owner' || membership.role === 'admin';
  if (!isAdminOrOwner) {
    const orgKeys = await listOrgApiKeys(membership.orgId);
    const targetKey = orgKeys.find((k) => k.id === keyId);
    const creatorUserId = targetKey ? parseCreatedByUserIdFromMetadata(targetKey.metadata) : null;
    if (!targetKey || creatorUserId !== req.user.baUserId) {
      return res
        .status(403)
        .json({ error: 'Revoking another member’s API keys requires owner/admin role.' });
    }
  }

  const ok = await revokeOrgApiKey(membership.orgId, keyId);
  if (!ok) {
    // Not found in this org, or already disabled. 404 (no existence leak across orgs).
    return res.status(404).json({ error: 'API key not found in this organization.' });
  }

  void logAudit({
    user: req.user,
    // withBaSession sets req.user but not req.org; this handler resolves the org explicitly.
    req: { user: req.user, org: { orgId: membership.orgId } },
    action: 'api_key.revoke',
    targetType: 'api_key',
    targetId: keyId,
    metadata: { organizationId: membership.orgId, role: membership.role },
  });

  return res.status(204).end();
});

export const Route = createFileRoute('/api/auth/api-keys/$id')({
  server: { handlers: allMethods(routeHandler) },
});
