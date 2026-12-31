import { createFileRoute } from '@tanstack/react-router';
import { allMethods } from '@/server/next-shim';

import { withBaSession } from '@/lib/ba-session';
import {
  auth,
  API_KEY_SCOPES,
  resolveBaUserOrgMembership,
  scopeCeilingForRole,
  listOrgApiKeys,
} from '@/lib/auth';
import { isScope, scopeAllows } from '@/lib/api-tokens';
import { isSelfHostedMode } from '@/lib/auth-policy';
import { apiKeyScopeToScope } from '@/lib/resolve-api-key';
import { logAudit } from '@/lib/audit';
import { TenantDB, TenantError } from '@/lib/db/tenant';

// KEH-172: org-scoped Better Auth api-key issuance + management, authenticated
// by a Better Auth browser session (NOT CF Access). arcops.cc is not behind CF
// Access, so the prior withAuth wrapper rejected every BA session -> 401, and
// no external org could mint a key. Issuance/management is a human action, so
// the ts_ / CF paths are intentionally not kept on this surface.
//
// Auth flow: withBaSession resolves the BA session -> baUserId; the handler
// then resolves the target org from the `member` table (the user must be a
// member, role sufficient for the requested scope). Minting goes through
// auth.api.createApiKey, which (with the apiKey:create grant configured in
// auth.ts) re-verifies org membership server-side. The plaintext key is
// returned ONCE (never retrievable again).
//
// scope grant ceiling = the requester's role: owner/admin -> up to `send`; a
// plain member -> up to `read`. `send` is never granted implicitly (must be
// explicitly requested AND the role permits it). This is the S7 §4 scope ladder
// (read < write < send) applied to issuance authority.

export const SELF_HOSTED_API_KEY_PREFIX = 'arcsh_';

export const routeHandler = withBaSession(async function handler(req, res) {
  // ── GET: list this org's BA api-keys (management) ─────────────────────────
  if (req.method === 'GET') {
    const membership = await resolveBaUserOrgMembership(
      req.user.baUserId,
      (req.query as any)?.organizationId ?? null,
    );
    if (!membership) {
      return res
        .status(403)
        .json({ error: 'Not a member of the target organization (or no single org binding).' });
    }
    const rows = await listOrgApiKeys(membership.orgId);
    return res.status(200).json({
      apiKeys: rows.map((r) => {
        const siteIds = parseSiteIdsFromMetadata(r.metadata);
        return {
          id: r.id,
          name: r.name,
          prefix: r.prefix,
          start: r.start,
          enabled: r.enabled,
          expiresAt: r.expiresAt ?? null,
          createdAt: r.createdAt,
          updatedAt: r.updatedAt,
          lastRequest: r.lastRequest ?? null,
          requestCount: r.requestCount ?? 0,
          scope: apiKeyScopeToScope(r.permissions ? safeJsonParse(r.permissions) : null),
          siteId: siteIds.length === 1 ? siteIds[0] : null,
          siteIds,
          createdByUserId: parseCreatedByUserIdFromMetadata(r.metadata),
          organizationId: membership.orgId,
        };
      }),
    });
  }

  // ── POST: mint a new BA api-key (issuance) ───────────────────────────────
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'GET, POST');
    return res.status(405).json({ error: 'Method not allowed' });
  }

  const { name, scope, siteId, siteIds, organizationId } = req.body ?? {};
  if (!name || typeof name !== 'string' || name.length === 0 || name.length > 80) {
    return res.status(422).json({ error: 'name required (string, 1-80 chars)' });
  }
  if (!isScope(scope)) {
    return res.status(422).json({ error: 'scope must be read|write|send|agent_runtime' });
  }
  if (
    siteId != null &&
    (typeof siteId !== 'number' || !Number.isSafeInteger(siteId) || siteId <= 0)
  ) {
    return res.status(422).json({ error: 'siteId must be a positive integer when provided' });
  }
  if (siteIds != null) {
    if (
      !Array.isArray(siteIds) ||
      siteIds.some(
        (entry) => typeof entry !== 'number' || !Number.isSafeInteger(entry) || entry <= 0,
      )
    ) {
      return res
        .status(422)
        .json({ error: 'siteIds must be an array of positive integers when provided' });
    }
  }

  const normalizedSiteIds = Array.isArray(siteIds)
    ? Array.from(new Set(siteIds)).sort((a, b) => a - b)
    : siteId != null
      ? [siteId]
      : [];

  if (Array.isArray(siteIds) && siteId != null && !normalizedSiteIds.includes(siteId)) {
    return res.status(422).json({ error: 'siteId conflicts with siteIds' });
  }

  // Resolve the target org + the member's role. organizationId in the body is
  // optional - if absent, the user must have exactly one org membership (fail-
  // closed otherwise, mirroring legacy_token_org). Not a member -> 403.
  const membership = await resolveBaUserOrgMembership(req.user.baUserId, organizationId ?? null);
  if (!membership) {
    return res
      .status(403)
      .json({ error: 'Not a member of the target organization (or no single org binding).' });
  }

  for (const targetSiteId of normalizedSiteIds) {
    try {
      await TenantDB.forOrg(membership.orgId).assertSiteInOrg(targetSiteId);
    } catch (err) {
      if (err instanceof TenantError && err.code === 'not_found') {
        return res.status(422).json({
          error:
            normalizedSiteIds.length === 1 && siteId != null && !Array.isArray(siteIds)
              ? 'siteId does not belong to the target organization'
              : 'One or more siteIds do not belong to the target organization',
        });
      }
      throw err;
    }
  }

  // Scope ceiling: the requested scope must not exceed what the role allows.
  // owner/admin -> send (plus agent_runtime); member -> read + personal agent_runtime.
  // `send` is never implicit - it requires an explicit request AND owner/admin.
  const ceiling = scopeCeilingForRole(membership.role);
  const allowedByCeiling =
    scope === 'agent_runtime'
      ? membership.role === 'owner' || membership.role === 'admin' || membership.role === 'member'
      : scopeAllows(ceiling, scope);
  if (!allowedByCeiling) {
    return res.status(403).json({
      error: `Requested scope '${scope}' exceeds your role ceiling '${ceiling}'.`,
      detail: { role: membership.role, ceiling, requested: scope },
    });
  }

  const effectiveSingleSiteId = normalizedSiteIds.length === 1 ? normalizedSiteIds[0] : null;
  const metadata: Record<string, unknown> = {
    createdByUserId: req.user.baUserId,
    ...(normalizedSiteIds.length > 0 ? { siteIds: normalizedSiteIds } : {}),
    ...(effectiveSingleSiteId != null ? { siteId: effectiveSingleSiteId } : {}),
  };

  const permissionsArcops =
    scope === 'agent_runtime' ? ['agent_runtime'] : [...API_KEY_SCOPES[scope].arcops];

  const selfHostedPrefix = isSelfHostedMode() ? SELF_HOSTED_API_KEY_PREFIX : undefined;

  let created: any;
  try {
    created = await auth.api.createApiKey({
      body: {
        name,
        organizationId: membership.orgId,
        userId: req.user.baUserId,
        // Fresh mutable copy: API_KEY_SCOPES is `as const` (readonly), but the
        // body schema wants Record<string, string[]>.
        permissions: { arcops: permissionsArcops },
        metadata,
        ...(selfHostedPrefix ? { prefix: selfHostedPrefix } : {}),
      },
    });
  } catch (err: any) {
    // createApiKey throws APIError (FORBIDDEN if the user isn't an org member
    // with apiKey:create, BAD_REQUEST on validation) when called server-side.
    const status = typeof err?.statusCode === 'number' ? err.statusCode : 500;
    const message = err?.body?.message ?? err?.message ?? 'API key creation failed.';
    return res.status(status).json({ error: message });
  }

  void logAudit({
    user: req.user,
    // withBaSession sets req.user but not req.org; this handler resolves the org explicitly.
    req: { user: req.user, org: { orgId: membership.orgId } },
    action: 'api_key.create',
    targetType: 'api_key',
    targetId: created.id,
    metadata: {
      scope,
      siteId: effectiveSingleSiteId,
      siteIds: normalizedSiteIds,
      createdByUserId: req.user.baUserId,
      organizationId: membership.orgId,
      role: membership.role,
    },
  });

  // Plaintext key is shown ONCE.
  return res.status(201).json({
    apiKey: {
      id: created.id,
      name: created.name,
      prefix: created.prefix,
      start: created.start,
      key: created.key,
      enabled: created.enabled,
      expiresAt: created.expiresAt ?? null,
      createdAt: created.createdAt,
      organizationId: created.referenceId,
      scope,
      siteId: effectiveSingleSiteId,
      siteIds: normalizedSiteIds,
      createdByUserId: req.user.baUserId,
    },
  });
});

// permissions / metadata are JSON text columns; parse defensively (null /
// non-JSON -> null/empty, never throws). Mirrors resolve-api-key.ts semantics.
function safeJsonParse<T = unknown>(s: string | null): T | null {
  if (!s) return null;
  try {
    return JSON.parse(s) as T;
  } catch {
    return null;
  }
}

function parsePositiveInt(raw: unknown): number | null {
  if (typeof raw === 'number' && Number.isSafeInteger(raw) && raw > 0) return raw;
  if (typeof raw === 'string' && raw !== '') {
    const n = Number(raw);
    if (Number.isSafeInteger(n) && n > 0) return n;
  }
  return null;
}

// metadata.siteIds / metadata.siteId may contain numbers or numeric strings.
function parseSiteIdsFromMetadata(metadata: string | null): number[] {
  const parsed = safeJsonParse<{ siteId?: unknown; siteIds?: unknown }>(metadata);
  if (!parsed) return [];
  if (Array.isArray(parsed.siteIds)) {
    const normalized = Array.from(
      new Set(parsed.siteIds.map((v) => parsePositiveInt(v)).filter((v): v is number => v != null)),
    ).sort((a, b) => a - b);
    if (normalized.length > 0) return normalized;
  }
  const single = parsePositiveInt(parsed.siteId);
  return single != null ? [single] : [];
}

function parseCreatedByUserIdFromMetadata(metadata: string | null): string | null {
  const raw = safeJsonParse<{ createdByUserId?: unknown }>(metadata)?.createdByUserId;
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : null;
}

export const Route = createFileRoute('/api/auth/api-keys/')({
  server: { handlers: allMethods(routeHandler) },
});
