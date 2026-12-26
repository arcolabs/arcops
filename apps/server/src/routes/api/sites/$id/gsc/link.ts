import { createFileRoute } from '@tanstack/react-router';
import { allMethods } from '@/server/next-shim';

import { db } from '@/lib/db';
import { sites } from '@/db/schema';
import { eq } from 'drizzle-orm';
import {
  linkSiteProperty,
  getSiteConnection,
  getDecryptedRefreshToken,
  refreshAccessToken,
  listActiveWorkspaceConnections,
  listGa4PropertiesDetailed,
  listGscProperties,
  saveSiteGa4Property,
  getWorkspaceConnectionById,
  getWorkspaceConnectionByUid,
} from '@/lib/gsc';
import { gscPropertyMatchesDomain } from '@/lib/gsc-property';
import { syncSite } from '@/lib/gsc-sync';
import { requireCurrentOrgAdminActor, workspaceAdminRequired } from '@/lib/org-admin';
import { withAuth } from '@/lib/withAuth';
import { GscIntegrationError } from '@/lib/gsc-reauthorization';

function parseRequestedConnectionSelector(body: Record<string, unknown>): {
  hasSelector: boolean;
  connectionId?: number;
  connectionUid?: string;
  error?: string;
} {
  const rawId = body.connection_id;
  const rawUid = body.connection_uid;
  const hasId = rawId !== undefined && rawId !== null && rawId !== '';
  const hasUid = rawUid !== undefined && rawUid !== null && rawUid !== '';
  if (!hasId && !hasUid) return { hasSelector: false };

  let connectionId: number | undefined;
  if (hasId) {
    const parsed = Number(rawId);
    if (!Number.isInteger(parsed) || parsed <= 0) {
      return { hasSelector: true, error: 'Invalid connection_id' };
    }
    connectionId = parsed;
  }

  let connectionUid: string | undefined;
  if (hasUid) {
    if (typeof rawUid !== 'string' || rawUid.trim().length < 5 || rawUid.trim().length > 100) {
      return { hasSelector: true, error: 'Invalid connection_uid' };
    }
    connectionUid = rawUid.trim();
  }

  return { hasSelector: true, connectionId, connectionUid };
}

async function resolveExplicitWorkspaceConnection(
  orgId: string,
  selector: { connectionId?: number; connectionUid?: string },
) {
  const [byId, byUid] = await Promise.all([
    selector.connectionId != null ? getWorkspaceConnectionById(orgId, selector.connectionId) : null,
    selector.connectionUid ? getWorkspaceConnectionByUid(orgId, selector.connectionUid) : null,
  ]);
  if (selector.connectionId != null && selector.connectionUid) {
    if (!byId || !byUid || byId.id !== byUid.id) {
      return {
        errorStatus: 400 as const,
        error: 'connection_id and connection_uid do not match.',
      };
    }
  }
  const conn = byUid ?? byId;
  if (!conn) {
    return { errorStatus: 404 as const, error: 'Google workspace connection not found.' };
  }
  if (conn.status !== 'active') {
    return {
      errorStatus: 409 as const,
      error: 'Google account authorization is no longer active. Reconnect it.',
    };
  }
  return { conn };
}

const routeHandler = withAuth(async function handler(req, res) {
  if (req.method !== 'POST') return res.status(405).end();
  const id = Number(req.query.id);
  if (!Number.isInteger(id) || id <= 0) return res.status(400).json({ error: 'Invalid site id' });
  const body = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<
    string,
    unknown
  >;
  const { property, type, display_name } = body;
  const selector = parseRequestedConnectionSelector(body);
  if (selector.error) {
    return res.status(400).json({ error: selector.error });
  }

  const actor = await requireCurrentOrgAdminActor(req);
  if (!actor) return workspaceAdminRequired(res);
  const [site] = await db
    .select({ id: sites.id, orgId: sites.orgId, domain: sites.domain })
    .from(sites)
    .where(eq(sites.id, id));
  if (!site || site.orgId !== actor.orgId) {
    return res.status(404).json({ error: 'Site not found' });
  }

  if (type === 'ga4') {
    if (!property) {
      await saveSiteGa4Property(id, null);
      return res.status(200).json({ ok: true, boundProperty: null });
    }
    if (typeof property !== 'string' || property.trim().length === 0 || property.length > 2_048) {
      return res.status(400).json({ error: 'A valid property is required' });
    }
    const selectedGa4Property = property.trim();

    let resolvedWorkspaceConn: Awaited<ReturnType<typeof getWorkspaceConnectionById>> = null;
    if (selector.hasSelector) {
      const resolved = await resolveExplicitWorkspaceConnection(site.orgId, selector);
      if ('error' in resolved) {
        return res.status(resolved.errorStatus).json({ error: resolved.error });
      }
      resolvedWorkspaceConn = resolved.conn;
    } else {
      const activeConns = await listActiveWorkspaceConnections(site.orgId);
      if (activeConns.length === 1) {
        resolvedWorkspaceConn = activeConns[0]!;
      } else if (activeConns.length > 1) {
        const matches: typeof activeConns = [];
        for (const candidate of activeConns) {
          const refreshToken = getDecryptedRefreshToken({
            refreshToken: candidate.encryptedRefreshToken,
            ciphertextKeyId: candidate.ciphertextKeyId,
          });
          if (!refreshToken) continue;
          try {
            const accessToken = await refreshAccessToken(refreshToken);
            if (!accessToken) continue;
            const detailed = await listGa4PropertiesDetailed(accessToken);
            if (detailed.properties.some((p) => p.propertyId === selectedGa4Property)) {
              matches.push(candidate);
            }
          } catch {
            // Ignore failed connection while probing others
          }
        }
        if (matches.length === 1) {
          resolvedWorkspaceConn = matches[0]!;
        } else if (matches.length > 1) {
          return res.status(409).json({
            error:
              'Multiple Google accounts have access to this GA4 property. Specify connection_uid.',
            code: 'connection_selection_required',
          });
        } else {
          return res.status(400).json({
            error: 'Selected GA4 property was not found in any connected Google account.',
          });
        }
      }
    }

    let legacyEmail: string | null = null;
    if (!resolvedWorkspaceConn) {
      const legacyConn = await getSiteConnection(id);
      legacyEmail = legacyConn?.googleEmail ?? null;
    }

    const binding = {
      propertyId: selectedGa4Property,
      displayName:
        typeof display_name === 'string' && display_name.trim()
          ? display_name.trim()
          : selectedGa4Property,
      googleEmail: resolvedWorkspaceConn?.googleEmail ?? legacyEmail ?? null,
      ...(resolvedWorkspaceConn
        ? {
            workspaceConnectionId: resolvedWorkspaceConn.id,
            connectionUid: resolvedWorkspaceConn.connectionUid,
          }
        : {}),
    };
    await saveSiteGa4Property(id, binding);
    return res.status(200).json({
      ok: true,
      boundProperty: {
        ...binding,
        connection_id: binding.workspaceConnectionId ?? null,
        connection_uid: binding.connectionUid ?? null,
      },
    });
  }

  if (typeof property !== 'string' || property.trim().length === 0 || property.length > 2_048) {
    return res.status(400).json({ error: 'A valid property is required' });
  }
  const selectedProperty = property.trim();

  let targetWorkspaceConn: Awaited<ReturnType<typeof getWorkspaceConnectionById>> = null;
  let targetSource: 'workspace' | 'site_legacy' = 'workspace';
  let legacyRefreshToken: string | null = null;

  if (selector.hasSelector) {
    const resolved = await resolveExplicitWorkspaceConnection(site.orgId, selector);
    if ('error' in resolved) {
      return res.status(resolved.errorStatus).json({ error: resolved.error });
    }
    targetWorkspaceConn = resolved.conn;
  } else {
    const activeConns = await listActiveWorkspaceConnections(site.orgId);
    if (activeConns.length === 1) {
      targetWorkspaceConn = activeConns[0]!;
    } else if (activeConns.length > 1) {
      const matches: typeof activeConns = [];
      for (const candidate of activeConns) {
        const refreshToken = getDecryptedRefreshToken({
          refreshToken: candidate.encryptedRefreshToken,
          ciphertextKeyId: candidate.ciphertextKeyId,
        });
        if (!refreshToken) continue;
        try {
          const accessToken = await refreshAccessToken(refreshToken);
          const availableProperties = await listGscProperties(accessToken);
          if (
            availableProperties.some(
              (p) =>
                p.siteUrl === selectedProperty && gscPropertyMatchesDomain(p.siteUrl, site.domain),
            )
          ) {
            matches.push(candidate);
          }
        } catch {
          // Degrade gracefully across candidate connections
        }
      }
      if (matches.length === 1) {
        targetWorkspaceConn = matches[0]!;
      } else if (matches.length > 1) {
        return res.status(409).json({
          error: 'Multiple Google accounts have access to this property. Specify connection_uid.',
          code: 'connection_selection_required',
        });
      } else {
        return res
          .status(400)
          .json({ error: 'Select a Search Console property that belongs to this site.' });
      }
    } else {
      const legacyConn = await getSiteConnection(id);
      if (!legacyConn) {
        return res.status(400).json({ error: 'Google account not connected.' });
      }
      if (legacyConn.source === 'workspace' && legacyConn.connectionId != null) {
        targetWorkspaceConn = await getWorkspaceConnectionById(site.orgId, legacyConn.connectionId);
      } else {
        targetSource = 'site_legacy';
        legacyRefreshToken = getDecryptedRefreshToken(legacyConn);
      }
    }
  }

  if (targetSource === 'workspace') {
    if (!targetWorkspaceConn) {
      return res.status(400).json({ error: 'Google account not connected.' });
    }
    const refreshToken = getDecryptedRefreshToken({
      refreshToken: targetWorkspaceConn.encryptedRefreshToken,
      ciphertextKeyId: targetWorkspaceConn.ciphertextKeyId,
    });
    if (!refreshToken) {
      return res
        .status(400)
        .json({ error: 'Google account authorization is no longer available. Reconnect it.' });
    }
    const accessToken = await refreshAccessToken(refreshToken);
    const availableProperties = await listGscProperties(accessToken);
    if (
      !availableProperties.some(
        (candidate) =>
          candidate.siteUrl === selectedProperty &&
          gscPropertyMatchesDomain(candidate.siteUrl, site.domain),
      )
    ) {
      return res
        .status(400)
        .json({ error: 'Select a Search Console property that belongs to this site.' });
    }
  } else {
    if (!legacyRefreshToken) {
      return res
        .status(400)
        .json({ error: 'Google account authorization is no longer available. Reconnect it.' });
    }
    const accessToken = await refreshAccessToken(legacyRefreshToken);
    const availableProperties = await listGscProperties(accessToken);
    if (
      !availableProperties.some(
        (candidate) =>
          candidate.siteUrl === selectedProperty &&
          gscPropertyMatchesDomain(candidate.siteUrl, site.domain),
      )
    ) {
      return res
        .status(400)
        .json({ error: 'Select a Search Console property that belongs to this site.' });
    }
  }

  try {
    await linkSiteProperty({
      siteId: id,
      orgId: site.orgId,
      property: selectedProperty,
      workspaceConnectionId: targetWorkspaceConn ? targetWorkspaceConn.id : null,
      expectedAuthorizationVersion: targetWorkspaceConn
        ? targetWorkspaceConn.authorizationVersion
        : null,
      auditActorEmail: req.user?.email || actor.baUserId,
    });
  } catch (error) {
    if (error instanceof GscIntegrationError) {
      return res.status(error.status).json({ error: error.message, code: error.code });
    }
    throw error;
  }
  syncSite(id, { backfill: true }).catch(() => console.error('[GSC backfill] failed'));
  return res.status(200).json({ ok: true });
});

export const Route = createFileRoute('/api/sites/$id/gsc/link')({
  server: { handlers: allMethods(routeHandler) },
});
