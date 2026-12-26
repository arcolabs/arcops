import { and, desc, eq } from 'drizzle-orm';

import {
  emailProviderConnections,
  emailSiteChannels,
  inboxMessages,
  siteIntegrations,
  sites,
} from '@/db/schema';
import { systemDb } from '@/lib/db/tenant';
import {
  emailV2Enabled,
  EmailIntegrationError,
  type EmailDirection,
  type EmailProviderName,
} from './contracts';

export type EffectiveEmailRouting = {
  direction: EmailDirection;
  provider: EmailProviderName | null;
  /** Opaque workspace grant id for v2 routes; null for legacy evidence. */
  connection_uid: string | null;
  source:
    | 'v2'
    | 'legacy_integration'
    | 'legacy_cloudflare_worker'
    | 'legacy_cloudflare_fallback'
    | 'none';
  status: 'active' | 'observed' | 'attention' | 'unconfigured';
  address: string;
  last_activity_at: Date | null;
  health: {
    status: 'ok' | 'fail' | 'unknown' | null;
    checked_at: Date | null;
    error: string | null;
  };
};

const EMPTY_HEALTH = {
  status: null,
  checked_at: null,
  error: null,
} as const;

function hasCompleteLegacyCloudflareCredentials(site: {
  cfEmailAccountId: string | null;
  cfEmailTokenEncrypted: string | null;
}): boolean {
  return Boolean(site.cfEmailAccountId && site.cfEmailTokenEncrypted);
}

function hasPartialLegacyCloudflareCredentials(site: {
  cfEmailAccountId: string | null;
  cfEmailTokenEncrypted: string | null;
}): boolean {
  return Boolean(site.cfEmailAccountId || site.cfEmailTokenEncrypted);
}

export async function getEffectiveEmailRouting(
  orgId: string,
  siteId: number,
): Promise<EffectiveEmailRouting[]> {
  const [site] = await systemDb
    .select({
      domain: sites.domain,
      cfEmailAccountId: sites.cfEmailAccountId,
      cfEmailTokenEncrypted: sites.cfEmailTokenEncrypted,
      cfEmailTokenCiphertextKeyId: sites.cfEmailTokenCiphertextKeyId,
    })
    .from(sites)
    .where(and(eq(sites.orgId, orgId), eq(sites.id, siteId)))
    .limit(1);
  if (!site) throw new EmailIntegrationError('site_not_found', 'Site not found.', 404);

  const [v2Rows, compatibilityRows, latestInboundRows, latestOutboundRows] = await Promise.all([
    systemDb
      .select({
        direction: emailSiteChannels.direction,
        address: emailSiteChannels.address,
        channelStatus: emailSiteChannels.status,
        channelHealthStatus: emailSiteChannels.lastHealthStatus,
        channelHealthCheckedAt: emailSiteChannels.lastHealthCheckAt,
        channelHealthError: emailSiteChannels.lastHealthError,
        provider: emailProviderConnections.provider,
        connectionStatus: emailProviderConnections.status,
        connectionUid: emailProviderConnections.connectionUid,
        connectionHealthStatus: emailProviderConnections.lastHealthStatus,
        connectionHealthCheckedAt: emailProviderConnections.lastHealthCheckAt,
        connectionHealthError: emailProviderConnections.lastHealthError,
      })
      .from(emailSiteChannels)
      .innerJoin(
        emailProviderConnections,
        and(
          eq(emailProviderConnections.orgId, emailSiteChannels.orgId),
          eq(emailProviderConnections.id, emailSiteChannels.connectionId),
        ),
      )
      .where(and(eq(emailSiteChannels.orgId, orgId), eq(emailSiteChannels.siteId, siteId))),
    systemDb
      .select({
        provider: siteIntegrations.provider,
        healthStatus: siteIntegrations.lastHealthStatus,
        healthCheckedAt: siteIntegrations.lastHealthCheckAt,
        healthError: siteIntegrations.lastHealthError,
      })
      .from(siteIntegrations)
      .where(
        and(
          eq(siteIntegrations.orgId, orgId),
          eq(siteIntegrations.siteId, siteId),
          eq(siteIntegrations.providerType, 'email'),
          eq(siteIntegrations.status, 'active'),
        ),
      )
      .limit(1),
    systemDb
      .select({
        receivedAt: inboxMessages.receivedAt,
      })
      .from(inboxMessages)
      .innerJoin(sites, and(eq(sites.id, inboxMessages.siteId), eq(sites.orgId, orgId)))
      .where(and(eq(inboxMessages.siteId, siteId), eq(inboxMessages.direction, 'inbound')))
      .orderBy(desc(inboxMessages.receivedAt))
      .limit(1),
    systemDb
      .select({
        receivedAt: inboxMessages.receivedAt,
      })
      .from(inboxMessages)
      .innerJoin(sites, and(eq(sites.id, inboxMessages.siteId), eq(sites.orgId, orgId)))
      .where(and(eq(inboxMessages.siteId, siteId), eq(inboxMessages.direction, 'outbound')))
      .orderBy(desc(inboxMessages.receivedAt))
      .limit(1),
  ]);

  const address = `support@${site.domain}`;
  const latestActivity = (direction: EmailDirection) =>
    direction === 'receive'
      ? (latestInboundRows[0]?.receivedAt ?? null)
      : (latestOutboundRows[0]?.receivedAt ?? null);
  const activeV2 = (direction: EmailDirection) =>
    emailV2Enabled()
      ? v2Rows.find(
          (row) =>
            row.direction === direction &&
            row.channelStatus === 'active' &&
            row.connectionStatus === 'active',
        )
      : undefined;
  const publicProvider = (provider: string): EmailProviderName | null =>
    provider === 'resend' || provider === 'cloudflare_email' ? provider : null;
  const fromV2 = (direction: EmailDirection): EffectiveEmailRouting | null => {
    const row = activeV2(direction);
    if (row) {
      const healthStatus = row.channelHealthStatus ?? row.connectionHealthStatus;
      const healthError = row.channelHealthError ?? row.connectionHealthError;
      return {
        direction,
        provider: publicProvider(row.provider),
        connection_uid: row.connectionUid,
        source: 'v2',
        status: healthStatus === 'fail' || healthError ? 'attention' : 'active',
        address: row.address,
        last_activity_at: latestActivity(direction),
        health: {
          status: healthStatus as EffectiveEmailRouting['health']['status'],
          checked_at: row.channelHealthCheckedAt ?? row.connectionHealthCheckedAt,
          error: healthError,
        },
      };
    }
    // An active channel bound to a non-active grant (reconnect_required,
    // disconnecting, …) is a broken route, not an unconfigured one. Surface it
    // as attention so the control plane and dashboard show the reconnect state
    // instead of silently reporting "not configured" — the send path already
    // fails loudly in this state (email_provider_reconnect_required).
    const stranded = emailV2Enabled()
      ? v2Rows.find(
          (candidate) => candidate.direction === direction && candidate.channelStatus === 'active',
        )
      : undefined;
    if (!stranded) return null;
    return {
      direction,
      provider: publicProvider(stranded.provider),
      connection_uid: stranded.connectionUid,
      source: 'v2',
      status: 'attention',
      address: stranded.address,
      last_activity_at: latestActivity(direction),
      health: {
        status: (stranded.connectionHealthStatus ??
          'fail') as EffectiveEmailRouting['health']['status'],
        checked_at: stranded.channelHealthCheckedAt ?? stranded.connectionHealthCheckedAt,
        error: stranded.connectionHealthError ?? stranded.channelHealthError,
      },
    };
  };

  const sendV2 = fromV2('send');
  const compatibility = compatibilityRows[0];
  const send: EffectiveEmailRouting =
    sendV2 ??
    (compatibility
      ? {
          direction: 'send',
          provider: publicProvider(compatibility.provider),
          connection_uid: null,
          source: 'legacy_integration',
          status:
            compatibility.healthStatus === 'fail' || compatibility.healthError
              ? 'attention'
              : 'active',
          address,
          last_activity_at: latestActivity('send'),
          health: {
            status: compatibility.healthStatus as EffectiveEmailRouting['health']['status'],
            checked_at: compatibility.healthCheckedAt,
            error: compatibility.healthError,
          },
        }
      : hasCompleteLegacyCloudflareCredentials(site)
        ? {
            direction: 'send',
            provider: 'cloudflare_email',
            connection_uid: null,
            source: 'legacy_cloudflare_fallback',
            status: 'active',
            address,
            last_activity_at: latestActivity('send'),
            health: EMPTY_HEALTH,
          }
        : hasPartialLegacyCloudflareCredentials(site)
          ? {
              direction: 'send',
              provider: 'cloudflare_email',
              connection_uid: null,
              source: 'legacy_cloudflare_fallback',
              status: 'attention',
              address,
              last_activity_at: latestActivity('send'),
              health: { ...EMPTY_HEALTH, error: 'Legacy Cloudflare credentials are incomplete.' },
            }
          : {
              direction: 'send',
              provider: null,
              connection_uid: null,
              source: 'none',
              status: 'unconfigured',
              address,
              last_activity_at: latestActivity('send'),
              health: EMPTY_HEALTH,
            });

  const receiveV2 = fromV2('receive');
  const inboundActivity = latestActivity('receive');
  const receive: EffectiveEmailRouting =
    receiveV2 ??
    (inboundActivity
      ? {
          direction: 'receive',
          provider: 'cloudflare_email',
          connection_uid: null,
          source: 'legacy_cloudflare_worker',
          status: 'observed',
          address,
          last_activity_at: inboundActivity,
          health: EMPTY_HEALTH,
        }
      : {
          direction: 'receive',
          provider: null,
          connection_uid: null,
          source: 'none',
          status: 'unconfigured',
          address,
          last_activity_at: null,
          health: EMPTY_HEALTH,
        });

  return [send, receive];
}
