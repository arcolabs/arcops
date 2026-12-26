import { createFileRoute } from '@tanstack/react-router';
import { allMethods } from '@/server/next-shim';

import { db } from '@/lib/db';
import { sites } from '@/db/schema';
import { eq } from 'drizzle-orm';
import {
  getSiteConnection,
  getSiteLink,
  getDecryptedRefreshToken,
  refreshAccessToken,
  listActiveWorkspaceConnections,
  listGscProperties,
  listGa4PropertiesDetailed,
  getSiteGa4Property,
  getWorkspaceConnectionById,
} from '@/lib/gsc';
import { gscPropertyMatchesDomain } from '@/lib/gsc-property';
import { defineSiteRoute } from '@/lib/site-route';

type ConnectionErrorItem = {
  connection_id: number;
  connection_uid: string;
  google_email: string | null;
  error: string;
};

const routeHandler = defineSiteRoute(
  {
    GET: {
      admin: true,
      handler: async ({ req, res, siteId }) => {
        const [site] = await db
          .select({ id: sites.id, orgId: sites.orgId, domain: sites.domain })
          .from(sites)
          .where(eq(sites.id, siteId));
        if (!site) return res.status(404).json({ error: 'Site not found' });

        const activeWorkspaceConns = await listActiveWorkspaceConnections(site.orgId);

        if (req.query?.type === 'ga4') {
          const boundProperty = await getSiteGa4Property(siteId);
          if (activeWorkspaceConns.length === 0) {
            const legacyConn = await getSiteConnection(siteId);
            if (!legacyConn) {
              return res.status(200).json({
                connected: false,
                googleEmail: null,
                boundProperty: boundProperty
                  ? {
                      ...boundProperty,
                      connection_id: boundProperty.workspaceConnectionId ?? null,
                      connection_uid: boundProperty.connectionUid ?? null,
                    }
                  : null,
                ga4Properties: [],
                ga4Error: null,
              });
            }
            try {
              const refreshToken = getDecryptedRefreshToken(legacyConn);
              if (!refreshToken) {
                return res.status(200).json({
                  connected: true,
                  googleEmail: legacyConn.googleEmail,
                  boundProperty,
                  ga4Properties: [],
                  ga4Error: 'Google account authorization is no longer available. Reconnect it.',
                });
              }
              const accessToken = await refreshAccessToken(refreshToken);
              const result = accessToken
                ? await listGa4PropertiesDetailed(accessToken)
                : {
                    properties: [],
                    error: 'Google account authorization is no longer available. Reconnect it.',
                  };
              return res.status(200).json({
                connected: true,
                googleEmail: legacyConn.googleEmail,
                boundProperty,
                ga4Properties: result.properties.map((p) => ({
                  ...p,
                  connection_id: legacyConn.connectionId ?? null,
                  connection_uid: legacyConn.connectionUid ?? null,
                  google_email: legacyConn.googleEmail,
                })),
                ga4Error: result.error,
              });
            } catch {
              return res.status(200).json({
                connected: true,
                googleEmail: legacyConn.googleEmail,
                boundProperty,
                ga4Properties: [],
                ga4Error: 'Could not load Google Analytics 4 properties. Please try again.',
              });
            }
          }

          const results = await Promise.all(
            activeWorkspaceConns.map(async (conn) => {
              try {
                const refreshToken = getDecryptedRefreshToken({
                  refreshToken: conn.encryptedRefreshToken,
                  ciphertextKeyId: conn.ciphertextKeyId,
                });
                if (!refreshToken) {
                  return {
                    ok: false as const,
                    conn,
                    properties: [],
                    error: 'Google account authorization is no longer available. Reconnect it.',
                  };
                }
                const accessToken = await refreshAccessToken(refreshToken);
                if (!accessToken) {
                  return {
                    ok: false as const,
                    conn,
                    properties: [],
                    error: 'Google account authorization is no longer available. Reconnect it.',
                  };
                }
                const result = await listGa4PropertiesDetailed(accessToken);
                if (result.error && result.properties.length === 0) {
                  return {
                    ok: false as const,
                    conn,
                    properties: [],
                    error: result.error,
                  };
                }
                return {
                  ok: true as const,
                  conn,
                  properties: result.properties.map((p) => ({
                    ...p,
                    connection_id: conn.id,
                    connection_uid: conn.connectionUid,
                    google_email: conn.googleEmail,
                  })),
                  error: result.error,
                };
              } catch {
                return {
                  ok: false as const,
                  conn,
                  properties: [],
                  error: 'Could not load Google Analytics 4 properties. Please try again.',
                };
              }
            }),
          );

          const ga4Properties = results.flatMap((r) => r.properties);
          const connectionErrors: ConnectionErrorItem[] = results
            .filter((r) => r.error)
            .map((r) => ({
              connection_id: r.conn.id,
              connection_uid: r.conn.connectionUid,
              google_email: r.conn.googleEmail,
              error: r.error!,
            }));
          const anySucceeded = results.some((r) => r.ok);
          const ga4Error =
            ga4Properties.length > 0 || (anySucceeded && connectionErrors.length === 0)
              ? null
              : (connectionErrors[0]?.error ?? null);

          let enrichedBound = boundProperty
            ? {
                ...boundProperty,
                connection_id: boundProperty.workspaceConnectionId ?? null,
                connection_uid: boundProperty.connectionUid ?? null,
              }
            : null;
          if (enrichedBound && enrichedBound.connection_id == null && enrichedBound.googleEmail) {
            const matchedConn = activeWorkspaceConns.find(
              (c) => c.googleEmail?.toLowerCase() === enrichedBound!.googleEmail?.toLowerCase(),
            );
            if (matchedConn) {
              enrichedBound = {
                ...enrichedBound,
                workspaceConnectionId: matchedConn.id,
                connection_id: matchedConn.id,
                connectionUid: matchedConn.connectionUid,
                connection_uid: matchedConn.connectionUid,
              };
            }
          }

          return res.status(200).json({
            connected: true,
            googleEmail: activeWorkspaceConns[0]?.googleEmail ?? null,
            boundProperty: enrichedBound,
            ga4Properties,
            ga4Error,
            ...(connectionErrors.length > 0 ? { connectionErrors } : {}),
          });
        }

        if (activeWorkspaceConns.length === 0) {
          const legacyConn = await getSiteConnection(siteId);
          if (!legacyConn) {
            return res.status(400).json({
              error: 'Google account not connected. Connect it in Settings → Integrations.',
            });
          }
          try {
            const refreshToken = getDecryptedRefreshToken(legacyConn);
            if (!refreshToken) {
              return res.status(400).json({
                error: 'Google account authorization is no longer available. Reconnect it.',
              });
            }
            const accessToken = await refreshAccessToken(refreshToken);
            const [all, existingLink] = await Promise.all([
              listGscProperties(accessToken),
              getSiteLink(siteId),
            ]);
            const properties = all
              .filter((p) => gscPropertyMatchesDomain(p.siteUrl, site.domain))
              .map((p) => ({
                ...p,
                connection_id: legacyConn.connectionId ?? null,
                connection_uid: legacyConn.connectionUid ?? null,
                google_email: legacyConn.googleEmail,
              }));
            const boundProperty =
              existingLink && existingLink.status === 'active' ? existingLink.gscProperty : null;
            return res.status(200).json({
              properties,
              siteDomain: site.domain,
              boundProperty,
              boundConnectionId: null,
              boundConnectionUid: null,
            });
          } catch {
            console.error('[GSC properties] google_search_console_request_failed');
            return res.status(500).json({ error: 'Google Search Console request failed.' });
          }
        }

        const [existingLink, perConnResults] = await Promise.all([
          getSiteLink(siteId),
          Promise.all(
            activeWorkspaceConns.map(async (conn) => {
              try {
                const refreshToken = getDecryptedRefreshToken({
                  refreshToken: conn.encryptedRefreshToken,
                  ciphertextKeyId: conn.ciphertextKeyId,
                });
                if (!refreshToken) {
                  return {
                    ok: false as const,
                    conn,
                    properties: [],
                    error: 'Google account authorization is no longer available. Reconnect it.',
                  };
                }
                const accessToken = await refreshAccessToken(refreshToken);
                const all = await listGscProperties(accessToken);
                const properties = all
                  .filter((p) => gscPropertyMatchesDomain(p.siteUrl, site.domain))
                  .map((p) => ({
                    ...p,
                    connection_id: conn.id,
                    connection_uid: conn.connectionUid,
                    google_email: conn.googleEmail,
                  }));
                return { ok: true as const, conn, properties, error: null };
              } catch {
                return {
                  ok: false as const,
                  conn,
                  properties: [],
                  error: 'Google Search Console request failed.',
                };
              }
            }),
          ),
        ]);

        const succeeded = perConnResults.filter((r) => r.ok);
        const connectionErrors: ConnectionErrorItem[] = perConnResults
          .filter((r) => !r.ok)
          .map((r) => ({
            connection_id: r.conn.id,
            connection_uid: r.conn.connectionUid,
            google_email: r.conn.googleEmail,
            error: r.error!,
          }));

        if (succeeded.length === 0) {
          console.error('[GSC properties] google_search_console_request_failed');
          return res.status(500).json({ error: 'Google Search Console request failed.' });
        }

        const properties = succeeded.flatMap((r) => r.properties);
        const boundProperty =
          existingLink && existingLink.status === 'active' ? existingLink.gscProperty : null;
        const boundConnectionId =
          existingLink && existingLink.status === 'active'
            ? (existingLink.workspaceConnectionId ?? null)
            : null;
        let boundConnectionUid: string | null = null;
        if (boundConnectionId != null) {
          const matchedActive = activeWorkspaceConns.find((c) => c.id === boundConnectionId);
          if (matchedActive) {
            boundConnectionUid = matchedActive.connectionUid;
          } else {
            const boundConnRow = await getWorkspaceConnectionById(site.orgId, boundConnectionId);
            boundConnectionUid = boundConnRow?.connectionUid ?? null;
          }
        }

        return res.status(200).json({
          properties,
          siteDomain: site.domain,
          boundProperty,
          boundConnectionId,
          boundConnectionUid,
          ...(connectionErrors.length > 0 ? { connectionErrors } : {}),
        });
      },
    },
  },
  { wrapper: 'auth' },
);

export const Route = createFileRoute('/api/sites/$id/gsc/properties')({
  server: { handlers: allMethods(routeHandler) },
});
