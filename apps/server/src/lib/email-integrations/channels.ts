import crypto from 'node:crypto';
import { and, eq, inArray, ne, notInArray, sql } from 'drizzle-orm';

import {
  emailProviderConnections,
  emailReceiveAddresses,
  emailSiteChannels,
  sites,
  type EmailChannelProviderResource,
  type EmailDnsRecord,
  type EmailReceiveAddressProviderResource,
} from '@/db/schema';
import { systemDb } from '@/lib/db/tenant';
import { isSelfHosted } from '@/lib/features/contracts';
import { assertWorkspaceCapability } from '@/lib/platform-billing/service';
import { insertTransactionalCredentialAudit } from '@/lib/transactional-audit';
import type {
  EmailChannelInput,
  EmailCredentialBundle,
  EmailDirection,
  EmailProviderName,
  EmailReceiveAddressStatus,
} from './contracts';
import { emailProviderWebhookBaseUrl } from './base-url';
import {
  emailAddressSchema,
  EmailIntegrationError,
  domainFromEmail,
  normalizeEmailAddress,
  provisioningWritesEnabled,
} from './contracts';
import { connectionAccessToken, mergeConnectionProviderSecrets } from './connections';
import { emailConnectionMutationLockKey } from './bindings';
import {
  addReceiveAddress,
  aggregateReceiveChannelStatus,
  authoritativeChannelDomain,
  clearPendingReceiveAddressDisable,
  isDomainLegalForSite,
  listReceiveAddressesForChannel,
  matchInboundRecipient,
  persistReceiveAddressState,
  publicReceiveAddress,
  setPendingReceiveAddressDisableError,
  type ReceiveAddressRow,
} from './addresses';
import { newAddressUid } from './addresses';
import {
  arcopsCloudflareRuleSnapshot,
  cloudflareRuleSnapshotFingerprint,
  replaceableCloudflareRuleSnapshot,
  type ReplaceableCloudflareRuleSnapshot,
} from './cloudflare-route-replacement';
import { emailPlanHash, unresolvedEmailPlanConflicts, type EmailProvisionPlan } from './plan';
import {
  assertCloudflareZoneSelection,
  cloudflareRoutingReady,
  cloudflareWorkerName,
  getCloudflareWorkerState,
  cloudflareWorkerSecretExists,
  createCloudflareRoutingRule,
  deployCloudflareInboxWorker,
  disableCloudflareRoutingRule,
  enableCloudflareEmailRouting,
  enableCloudflareSubaddressing,
  ensureCloudflareSendingSubdomain,
  ensureResendDomain,
  ensureResendWebhook,
  findResendDomain,
  findResendWebhook,
  getResendWebhook,
  getCloudflareRoutingDns,
  getCloudflareRoutingSettings,
  getCloudflareSendingDns,
  getCloudflareZone,
  hasMxOutsideTargets,
  hasNonCloudflareMx,
  listCloudflareMxRecords,
  listCloudflareDnsRecordsByName,
  listCloudflareZones,
  cloudflareDnsReadback,
  isAdvisoryDnsRecord,
  listCloudflareRoutingRules,
  listCloudflareSendingSubdomains,
  listPublicMxRecords,
  newConnectionWebhookSecret,
  providerDnsRecords,
  requestResendDomainVerification,
  restoreCloudflareRoutingRule,
  resendCapabilityReady,
  resendCapabilityRecords,
  RESEND_WEBHOOK_EVENTS,
  setCloudflareInboxWorkerSecret,
  updateCloudflareRoutingRule,
  type CloudflareRoutingRule,
  type CloudflareSendingSubdomain,
  type CloudflareZone,
  type ProviderDnsRecord,
  type ResendDomain,
} from './provider-api';

const PLAN_WINDOW_MS = 10 * 60 * 1_000;

type ChannelRow = typeof emailSiteChannels.$inferSelect;
type ConnectionRow = typeof emailProviderConnections.$inferSelect;
type DbTx = Parameters<Parameters<typeof systemDb.transaction>[0]>[0];

type PlanContext = {
  channel: ChannelRow;
  connection: ConnectionRow;
  credentials: EmailCredentialBundle;
  accessToken: string;
  resendDomain?: ResendDomain | null;
  resendWebhook?: { id: string; endpoint: string; status: string; events: string[] } | null;
  resendWebhookSigningSecret?: string;
  resendPublicMx?: Array<{ priority: number; target: string }>;
  cloudflareZone?: CloudflareZone;
  cloudflareMx?: Array<{ id: string; name: string; content: string; priority?: number }>;
  cloudflareRule?: CloudflareRoutingRule | null;
  cloudflareSendingSubdomain?: CloudflareSendingSubdomain | null;
};

export type CloudflareRouteReplacementEvent = {
  outcome: 'attempted' | 'succeeded' | 'failed';
  ruleId: string;
  previousRule: ReplaceableCloudflareRuleSnapshot;
  targetDestination: string;
  rollback?: 'not_needed' | 'succeeded' | 'manual_required';
};

function newChannelUid(): string {
  return `esc_${crypto.randomUUID().replaceAll('-', '')}`;
}

/**
 * Keep `email_site_channels.address` as a compatibility projection of the
 * authoritative primary address in `email_receive_addresses`. The address
 * table is the only source of truth; this sync runs inside the same
 * transaction as the channel write, so there is exactly one write path.
 */
async function syncPrimaryReceiveAddress(
  tx: DbTx,
  input: {
    orgId: string;
    siteId: number;
    channelId: number;
    address: string;
    localPart: string;
  },
): Promise<void> {
  const [primary] = await tx
    .select()
    .from(emailReceiveAddresses)
    .where(
      and(
        eq(emailReceiveAddresses.orgId, input.orgId),
        eq(emailReceiveAddresses.channelId, input.channelId),
        eq(emailReceiveAddresses.isPrimary, true),
      ),
    )
    .for('update')
    .limit(1);
  if (primary) {
    if (primary.address === input.address) {
      // Saving a receive-channel draft is an explicit request to receive at
      // its primary address. Preserve the provider-observed effective status,
      // but restore the desired state so the reviewed plan can enable the rule.
      if (primary.desiredEnabled) return;
      const [updated] = await tx
        .update(emailReceiveAddresses)
        .set({ desiredEnabled: true, updatedAt: new Date() })
        .where(
          and(
            eq(emailReceiveAddresses.orgId, input.orgId),
            eq(emailReceiveAddresses.id, primary.id),
          ),
        )
        .returning({ id: emailReceiveAddresses.id });
      if (!updated) {
        throw new EmailIntegrationError(
          'receive_address_changed',
          'The primary receiving address changed while saving. Retry with fresh state.',
          409,
        );
      }
      return;
    }
    // Reconfiguring the primary is a draft-level change: the provider rule must
    // be reviewed and applied again. Non-primary addresses are untouched.
    // Capture the previously-bound address and its live Cloudflare ruleId
    // BEFORE nulling `providerResourceJson`. After this rewrite the old
    // address has no remaining Arcops-side row, so without this sidecar the
    // orphan CF Email Routing rule would never be retired (the disable plan
    // op requires a surviving row, and `cloudflarePlan` only iterates current
    // address rows). Persisting the {address, ruleId} sidecar keeps the
    // cleanup intent across the save -> review -> apply workflow; the next
    // reviewed apply retires the old rule through the existing disable
    // readback path. A prior unapplied sidecar (a previous rename that was
    // never applied) is preserved when this row never held a live ruleId,
    // UNLESS it targets this row's incoming address - renaming A -> B and
    // then reverting B -> A without an intervening apply reclaims A, so the
    // sidecar's rule is the row's own live rule again, not an orphan, and the
    // sidecar must be dropped so the next apply never disables it.
    const priorRuleId = primary.providerResourceJson?.ruleId ?? null;
    const priorSidecar = primary.pendingDisableRuleJson;
    const pendingDisableRuleJson = priorRuleId
      ? { address: primary.address, ruleId: priorRuleId }
      : priorSidecar && priorSidecar.address !== input.address
        ? priorSidecar
        : null;
    const [updated] = await tx
      .update(emailReceiveAddresses)
      .set({
        address: input.address,
        localPart: input.localPart,
        status: 'draft',
        desiredEnabled: true,
        providerResourceJson: null,
        pendingDisableRuleJson,
        lastHealthCheckAt: null,
        lastHealthStatus: null,
        lastHealthError: null,
        updatedAt: new Date(),
      })
      .where(
        and(eq(emailReceiveAddresses.orgId, input.orgId), eq(emailReceiveAddresses.id, primary.id)),
      )
      .returning();
    if (!updated) {
      throw new EmailIntegrationError(
        'receive_address_changed',
        'The primary receiving address changed while saving. Retry with fresh state.',
        409,
      );
    }
    return;
  }
  const [row] = await tx
    .insert(emailReceiveAddresses)
    .values({
      addressUid: newAddressUid(),
      orgId: input.orgId,
      siteId: input.siteId,
      channelId: input.channelId,
      address: input.address,
      localPart: input.localPart,
      isPrimary: true,
      desiredEnabled: true,
      status: 'draft',
      providerResourceJson: null,
      updatedAt: new Date(),
    })
    .returning();
  if (!row) {
    throw new EmailIntegrationError(
      'receive_address_save_failed',
      'Receiving address was not saved.',
      500,
    );
  }
}

function isReceiveAddressConflict(error: unknown): boolean {
  let current: unknown = error;
  for (let depth = 0; depth < 3 && current && typeof current === 'object'; depth += 1) {
    const candidate = current as {
      code?: unknown;
      constraint_name?: unknown;
      constraint?: unknown;
      cause?: unknown;
    };
    const constraint = candidate.constraint_name ?? candidate.constraint;
    if (candidate.code === '23505' && constraint === 'email_site_channels_org_receive_address_uq') {
      return true;
    }
    current = candidate.cause;
  }
  return false;
}

function planExpiry(now = Date.now()): string {
  return new Date(now + PLAN_WINDOW_MS).toISOString();
}

export function emailWebhookBaseUrl(req: {
  socket?: { encrypted?: boolean };
  headers?: Record<string, unknown>;
}): string {
  return emailProviderWebhookBaseUrl(req);
}

function publicChannel(row: ChannelRow, provider: string, connectionUid: string) {
  return {
    channel_uid: row.channelUid,
    connection_uid: connectionUid,
    site_id: row.siteId,
    direction: row.direction,
    provider,
    address: row.address,
    domain: row.domain,
    status: row.status,
    provider_resource: row.providerResourceJson,
    dns_records: row.dnsRecordsJson ?? [],
    health: {
      status: row.lastHealthStatus,
      checked_at: row.lastHealthCheckAt,
      error: row.lastHealthError,
    },
    created_at: row.createdAt,
    updated_at: row.updatedAt,
  };
}

async function assertSite(orgId: string, siteId: number): Promise<{ id: number; domain: string }> {
  const [site] = await systemDb
    .select({ id: sites.id, domain: sites.domain })
    .from(sites)
    .where(and(eq(sites.orgId, orgId), eq(sites.id, siteId)))
    .limit(1);
  if (!site) throw new EmailIntegrationError('site_not_found', 'Site not found.', 404);
  return site;
}

async function channelWithConnection(
  orgId: string,
  siteId: number,
  direction: EmailDirection,
): Promise<{ channel: ChannelRow; connection: ConnectionRow }> {
  const [row] = await systemDb
    .select({ channel: emailSiteChannels, connection: emailProviderConnections })
    .from(emailSiteChannels)
    .innerJoin(
      emailProviderConnections,
      and(
        eq(emailProviderConnections.orgId, emailSiteChannels.orgId),
        eq(emailProviderConnections.id, emailSiteChannels.connectionId),
      ),
    )
    .where(
      and(
        eq(emailSiteChannels.orgId, orgId),
        eq(emailSiteChannels.siteId, siteId),
        eq(emailSiteChannels.direction, direction),
      ),
    )
    .limit(1);
  if (!row) {
    throw new EmailIntegrationError('email_channel_not_found', 'Email channel was not found.', 404);
  }
  return row;
}

export async function listEmailChannels(orgId: string, siteId: number) {
  await assertSite(orgId, siteId);
  const rows = await systemDb
    .select({
      channel: emailSiteChannels,
      provider: emailProviderConnections.provider,
      connectionUid: emailProviderConnections.connectionUid,
    })
    .from(emailSiteChannels)
    .innerJoin(
      emailProviderConnections,
      and(
        eq(emailProviderConnections.orgId, emailSiteChannels.orgId),
        eq(emailProviderConnections.id, emailSiteChannels.connectionId),
      ),
    )
    .where(and(eq(emailSiteChannels.orgId, orgId), eq(emailSiteChannels.siteId, siteId)));
  const channels = rows.map((row) => ({
    channel: row.channel,
    provider: row.provider,
    connectionUid: row.connectionUid,
  }));
  const receiveChannelIds = channels
    .filter((row) => row.channel.direction === 'receive')
    .map((row) => row.channel.id);
  const addressRows =
    receiveChannelIds.length > 0
      ? await systemDb
          .select()
          .from(emailReceiveAddresses)
          .where(
            and(
              eq(emailReceiveAddresses.orgId, orgId),
              inArray(emailReceiveAddresses.channelId, receiveChannelIds),
            ),
          )
          .orderBy(
            sql`${emailReceiveAddresses.isPrimary} DESC`,
            emailReceiveAddresses.createdAt,
            emailReceiveAddresses.id,
          )
      : [];
  const addressesByChannel = new Map<number, ReturnType<typeof publicReceiveAddress>[]>();
  for (const row of addressRows) {
    const list = addressesByChannel.get(row.channelId) ?? [];
    list.push(publicReceiveAddress(row));
    addressesByChannel.set(row.channelId, list);
  }
  return channels.map((row) => ({
    ...publicChannel(row.channel, row.provider, row.connectionUid),
    ...(row.channel.direction === 'receive'
      ? { addresses: addressesByChannel.get(row.channel.id) ?? [] }
      : {}),
  }));
}

export async function resolveInboundEmailChannel(input: {
  orgId: string;
  connectionId: number;
  recipients: string[];
}): Promise<{
  id: number;
  channelUid: string;
  siteId: number;
  address: string;
  addressUid: string;
  bindingVersion: number;
  matchedBy: 'exact' | 'plus_fallback';
} | null> {
  const addresses = [
    ...new Set(
      input.recipients.flatMap((recipient) => {
        const parsed = emailAddressSchema.safeParse(recipient);
        return parsed.success ? [normalizeEmailAddress(parsed.data)] : [];
      }),
    ),
  ];
  if (addresses.length === 0) return null;
  const rows = await systemDb
    .select({
      channelId: emailSiteChannels.id,
      channelUid: emailSiteChannels.channelUid,
      siteId: emailSiteChannels.siteId,
      bindingVersion: emailSiteChannels.bindingVersion,
      addressUid: emailReceiveAddresses.addressUid,
      address: emailReceiveAddresses.address,
    })
    .from(emailReceiveAddresses)
    .innerJoin(
      emailSiteChannels,
      and(
        eq(emailSiteChannels.orgId, emailReceiveAddresses.orgId),
        eq(emailSiteChannels.id, emailReceiveAddresses.channelId),
      ),
    )
    .innerJoin(
      emailProviderConnections,
      and(
        eq(emailProviderConnections.orgId, emailSiteChannels.orgId),
        eq(emailProviderConnections.id, emailSiteChannels.connectionId),
      ),
    )
    .where(
      and(
        eq(emailReceiveAddresses.orgId, input.orgId),
        eq(emailSiteChannels.connectionId, input.connectionId),
        eq(emailSiteChannels.direction, 'receive'),
        eq(emailReceiveAddresses.status, 'active'),
        // Fail closed on the grant/channel lifecycle: a disconnected,
        // disconnecting, or revocation-failed Workspace grant must never keep
        // ingesting new mail, and a disabled channel must not match either.
        notInArray(emailProviderConnections.status, [
          'disconnected',
          'disconnecting',
          'revocation_failed',
        ]),
        ne(emailSiteChannels.status, 'disabled'),
      ),
    );
  const matches: Array<(typeof rows)[number] & { matchedBy: 'exact' | 'plus_fallback' }> = [];
  for (const recipient of addresses) {
    const match = matchInboundRecipient(recipient, rows);
    if (match) {
      const row = rows.find((candidate) => candidate.address === match.address);
      if (row) matches.push({ ...row, matchedBy: match.matchedBy });
    }
  }
  const uniqueMatches = [...new Map(matches.map((entry) => [entry.channelUid, entry])).values()];
  const dedupedMatches = uniqueMatches.length === matches.length ? matches : uniqueMatches;
  if (dedupedMatches.length > 1) {
    throw new EmailIntegrationError(
      'inbound_channel_ambiguous',
      'Inbound recipients match more than one active site receiving address.',
      409,
    );
  }
  const match = dedupedMatches[0];
  if (!match) return null;
  return {
    id: match.channelId,
    channelUid: match.channelUid,
    siteId: match.siteId,
    address: match.address,
    addressUid: match.addressUid,
    bindingVersion: match.bindingVersion,
    matchedBy: match.matchedBy,
  };
}

async function resolveEmailConnectionForSite(input: {
  orgId: string;
  domain: string;
  connectionUid?: string;
  accountId?: string;
  zoneId?: string;
}): Promise<{ connection: ConnectionRow; accountId?: string; zoneId?: string }> {
  if (input.connectionUid) {
    const [conn] = await systemDb
      .select()
      .from(emailProviderConnections)
      .where(
        and(
          eq(emailProviderConnections.orgId, input.orgId),
          eq(emailProviderConnections.connectionUid, input.connectionUid),
        ),
      )
      .limit(1);
    if (!conn) {
      throw new EmailIntegrationError(
        'connection_not_found',
        'Provider connection was not found.',
        404,
      );
    }
    return { connection: conn, accountId: input.accountId, zoneId: input.zoneId };
  }

  const activeConnections = await systemDb
    .select()
    .from(emailProviderConnections)
    .where(
      and(
        eq(emailProviderConnections.orgId, input.orgId),
        eq(emailProviderConnections.status, 'active'),
      ),
    )
    .orderBy(emailProviderConnections.createdAt, emailProviderConnections.id);

  if (activeConnections.length === 0) {
    throw new EmailIntegrationError(
      'connection_not_found',
      'No active email provider connection was found.',
      404,
    );
  }

  if (input.accountId) {
    const byAccount = activeConnections.filter(
      (conn) =>
        conn.provider === 'cloudflare_email' &&
        (conn.externalAccountJson?.accounts ?? []).some((acct) => acct.id === input.accountId),
    );
    if (byAccount.length === 1) {
      return { connection: byAccount[0]!, accountId: input.accountId, zoneId: input.zoneId };
    }
    if (byAccount.length > 1) {
      throw new EmailIntegrationError(
        'connection_selection_required',
        'Multiple active Cloudflare connections grant this account. Select a specific connection_uid.',
        409,
      );
    }
    if (activeConnections.length === 1) {
      return {
        connection: activeConnections[0]!,
        accountId: input.accountId,
        zoneId: input.zoneId,
      };
    }
    throw new EmailIntegrationError(
      'cloudflare_account_not_granted',
      'The selected Cloudflare account is outside all active OAuth grants.',
      403,
    );
  }

  const cfConnections = activeConnections.filter((conn) => conn.provider === 'cloudflare_email');
  if (cfConnections.length > 0) {
    const normalizedDomain = input.domain.toLowerCase();
    const zoneMatches: Array<{ connection: ConnectionRow; accountId: string; zoneId: string }> = [];
    for (const conn of cfConnections) {
      const accounts = conn.externalAccountJson?.accounts ?? [];
      if (accounts.length === 0) continue;
      try {
        const access = await connectionAccessToken({
          orgId: input.orgId,
          connectionUid: conn.connectionUid,
        });
        let matchedForConn: { accountId: string; zoneId: string; exact: boolean } | null = null;
        for (const acct of accounts) {
          const zones = await listCloudflareZones({
            accessToken: access.accessToken,
            accountId: acct.id,
          });
          const candidate = input.zoneId
            ? zones.find((z) => z.id === input.zoneId)
            : (zones.find((z) => z.name.toLowerCase() === normalizedDomain) ??
              zones.find((z) => normalizedDomain.endsWith(`.${z.name.toLowerCase()}`)));
          if (candidate) {
            const exact = candidate.name.toLowerCase() === normalizedDomain;
            if (!matchedForConn || (exact && !matchedForConn.exact)) {
              matchedForConn = { accountId: acct.id, zoneId: candidate.id, exact };
            }
          }
        }
        if (matchedForConn) {
          zoneMatches.push({
            connection: conn,
            accountId: matchedForConn.accountId,
            zoneId: matchedForConn.zoneId,
          });
        }
      } catch {
        // Degrade gracefully when one CF connection fails zone discovery
      }
    }
    if (zoneMatches.length === 1) {
      const match = zoneMatches[0]!;
      return {
        connection: match.connection,
        accountId: match.accountId,
        zoneId: input.zoneId ?? match.zoneId,
      };
    }
    if (zoneMatches.length > 1) {
      throw new EmailIntegrationError(
        'connection_selection_required',
        'Multiple active Cloudflare connections own a zone for this domain. Select a specific connection_uid.',
        409,
      );
    }
  }

  if (activeConnections.length === 1) {
    return { connection: activeConnections[0]!, accountId: input.accountId, zoneId: input.zoneId };
  }

  throw new EmailIntegrationError(
    'connection_selection_required',
    'Multiple active email connections exist and none matched this site domain. Select a specific connection_uid.',
    409,
  );
}

export async function saveEmailChannelDraft(input: {
  orgId: string;
  siteId: number;
  direction: EmailDirection;
  value: EmailChannelInput;
  auditActor: { userId?: number | null; email: string };
}) {
  const site = await assertSite(input.orgId, input.siteId);
  const address = normalizeEmailAddress(input.value.address);
  const clientDomain = domainFromEmail(address);
  const [existingChannel] = await systemDb
    .select({ id: emailSiteChannels.id, domain: emailSiteChannels.domain })
    .from(emailSiteChannels)
    .where(
      and(
        eq(emailSiteChannels.orgId, input.orgId),
        eq(emailSiteChannels.siteId, input.siteId),
        eq(emailSiteChannels.direction, input.direction),
      ),
    )
    .limit(1);
  // The authoritative domain is always server-derived: keep an existing legal
  // channel domain (e.g. a receiving subdomain set up before hardening) and
  // otherwise use the Site domain. A client-submitted foreign domain is
  // rejected so Site A can never bind Site B's domain.
  const domain = authoritativeChannelDomain({
    siteDomain: site.domain,
    existingDomain: existingChannel?.domain ?? null,
  });
  if (!isDomainLegalForSite(site.domain, domain)) {
    throw new EmailIntegrationError(
      'email_domain_not_supported',
      'The existing email channel uses a domain that is no longer allowed for this site. Save the channel with a domain belonging to the site.',
      422,
    );
  }
  if (clientDomain !== domain) {
    throw new EmailIntegrationError(
      'email_domain_not_site',
      existingChannel && existingChannel.domain !== domain
        ? `The email address must use this channel\u2019s existing domain (${domain}). Choose an address prefix under that domain.`
        : 'The email address must use the site domain. Choose an address prefix under this site\u2019s domain.',
      422,
    );
  }
  const resolved = await resolveEmailConnectionForSite({
    orgId: input.orgId,
    domain,
    connectionUid: input.value.connection_uid,
    accountId: input.value.account_id,
    zoneId: input.value.zone_id,
  });
  const initialConnection = resolved.connection;
  const resolvedAccountId = resolved.accountId ?? input.value.account_id;
  const resolvedZoneId = resolved.zoneId ?? input.value.zone_id;
  try {
    return await systemDb.transaction(async (tx) => {
      await tx.execute(sql`
        SELECT pg_advisory_xact_lock(
          hashtext(${emailConnectionMutationLockKey(input.orgId, initialConnection.id)})
        )
      `);
      const [connection] = await tx
        .select()
        .from(emailProviderConnections)
        .where(
          and(
            eq(emailProviderConnections.orgId, input.orgId),
            eq(emailProviderConnections.id, initialConnection.id),
            eq(emailProviderConnections.connectionUid, initialConnection.connectionUid),
          ),
        )
        .for('update')
        .limit(1);
      if (!connection) {
        throw new EmailIntegrationError(
          'connection_not_found',
          'Provider connection was not found.',
          404,
        );
      }
      if (connection.status !== 'active') {
        throw new EmailIntegrationError(
          'connection_not_active',
          'Reconnect the provider before binding a channel.',
          409,
        );
      }
      let providerResource: EmailChannelProviderResource | null = null;
      if (connection.provider === 'cloudflare_email') {
        if (!resolvedAccountId || !resolvedZoneId) {
          throw new EmailIntegrationError(
            'cloudflare_selection_required',
            'Cloudflare account and zone are required.',
            422,
          );
        }
        const allowedAccounts = connection.externalAccountJson?.accounts ?? [];
        if (!allowedAccounts.some((account) => account.id === resolvedAccountId)) {
          throw new EmailIntegrationError(
            'cloudflare_account_not_granted',
            'The selected Cloudflare account is outside this OAuth grant.',
            403,
          );
        }
        providerResource = { accountId: resolvedAccountId, zoneId: resolvedZoneId };
      }
      if (input.direction === 'send') {
        const inFlight = (await tx.execute(sql`
          SELECT id
          FROM inbox_outbound_deliveries
          WHERE org_id = ${input.orgId}
            AND site_id = ${input.siteId}
            AND status = 'sending'
            AND started_at IS NOT NULL
            AND provider_binding_key LIKE 'v2:%'
          LIMIT 1
          FOR UPDATE
        `)) as unknown as Array<{ id: number }>;
        if (inFlight.length > 0) {
          throw new EmailIntegrationError(
            'email_delivery_in_progress',
            'Wait for the active email delivery to finish before reconfiguring this channel.',
            409,
          );
        }
      }
      const [row] = await tx
        .insert(emailSiteChannels)
        .values({
          channelUid: newChannelUid(),
          orgId: input.orgId,
          siteId: input.siteId,
          direction: input.direction,
          connectionId: connection.id,
          address,
          domain,
          status: 'draft',
          providerResourceJson: providerResource,
          dnsRecordsJson: null,
          lastHealthCheckAt: null,
          lastHealthStatus: null,
          lastHealthError: null,
          updatedAt: new Date(),
        })
        .onConflictDoUpdate({
          target: [emailSiteChannels.siteId, emailSiteChannels.direction],
          set: {
            orgId: input.orgId,
            connectionId: connection.id,
            address,
            domain,
            bindingVersion: sql`${emailSiteChannels.bindingVersion} + 1`,
            status: 'draft',
            providerResourceJson: providerResource,
            dnsRecordsJson: null,
            lastHealthCheckAt: null,
            lastHealthStatus: null,
            lastHealthError: null,
            updatedAt: new Date(),
          },
        })
        .returning();
      if (!row) {
        throw new EmailIntegrationError(
          'email_channel_save_failed',
          'Email channel was not saved.',
          500,
        );
      }
      if (input.direction === 'receive') {
        await syncPrimaryReceiveAddress(tx, {
          orgId: input.orgId,
          siteId: input.siteId,
          channelId: row.id,
          address,
          localPart: address.slice(0, address.indexOf('@')),
        });
      }
      await insertTransactionalCredentialAudit(tx, {
        auditScope: 'tenant',
        orgId: input.orgId,
        actor: input.auditActor,
        action: 'email.channel_draft_saved',
        targetType: 'email_site_channel',
        targetId: row.channelUid,
        siteId: input.siteId,
      });
      return publicChannel(row, connection.provider, connection.connectionUid);
    });
  } catch (error) {
    if (input.direction === 'receive' && isReceiveAddressConflict(error)) {
      throw new EmailIntegrationError(
        'receive_address_in_use',
        'This receiving address is already assigned to another site in the workspace.',
        409,
      );
    }
    throw error;
  }
}

async function cloudflareSendingDnsReadback(input: {
  accessToken: string;
  zoneId: string;
  records: ProviderDnsRecord[];
}): Promise<EmailDnsRecord[]> {
  const actual = await listCloudflareDnsRecordsByName({
    accessToken: input.accessToken,
    zoneId: input.zoneId,
    names: input.records.map((record) => record.name),
  });
  return cloudflareDnsReadback(input.records, actual);
}

function dnsForPresentation(
  records: ProviderDnsRecord[],
  status: EmailDnsRecord['status'],
): EmailDnsRecord[] {
  return records.map((record) => ({ ...record, status }));
}

function cloudflareAddressRules(
  rules: CloudflareRoutingRule[],
  address: string,
): CloudflareRoutingRule[] {
  const normalized = address.toLowerCase();
  return rules.filter((rule) =>
    rule.matchers?.some(
      (matcher) =>
        matcher.type === 'literal' &&
        matcher.field === 'to' &&
        matcher.value?.toLowerCase() === normalized,
    ),
  );
}

function ruleRoutesOnlyAddressToWorker(
  rule: CloudflareRoutingRule,
  address: string,
  workerName: string,
): boolean {
  const normalized = address.toLowerCase();
  return (
    rule.matchers?.length === 1 &&
    rule.matchers[0]?.type === 'literal' &&
    rule.matchers[0]?.field === 'to' &&
    rule.matchers[0]?.value?.toLowerCase() === normalized &&
    rule.actions?.length === 1 &&
    rule.actions[0]?.type === 'worker' &&
    rule.actions[0]?.value?.length === 1 &&
    rule.actions[0].value[0] === workerName
  );
}

type AddressPlan = {
  proposedWrites: EmailProvisionPlan['proposed_writes'];
  conflicts: EmailProvisionPlan['conflicts'];
  ready: boolean;
  ruleId: string | null;
  ruleEnabled: boolean | null;
  ruleTargetsWorker: boolean;
};

/**
 * Plan one exact receiving address against the current Cloudflare rules.
 * Every address gets its own literal routing rule; the catch-all API is never
 * touched. Disable intent never deletes a rule - it flips `enabled=false` on
 * the Arcops-managed rule after a reviewed apply.
 */
function planCloudflareAddress(input: {
  address: string;
  desiredEnabled: boolean;
  workerName: string;
  rules: CloudflareRoutingRule[];
}): AddressPlan {
  const proposedWrites: EmailProvisionPlan['proposed_writes'] = [];
  const conflicts: EmailProvisionPlan['conflicts'] = [];
  const addressRules = cloudflareAddressRules(input.rules, input.address);
  const rule = addressRules[0] ?? null;
  const ruleTargetsWorker = Boolean(
    rule && ruleRoutesOnlyAddressToWorker(rule, input.address, input.workerName),
  );
  const ruleActive = Boolean(rule && rule.enabled === true);
  if (addressRules.length > 1) {
    conflicts.push({
      code: 'cloudflare_duplicate_address_rules',
      message:
        'More than one Cloudflare routing rule matches this address. Resolve the duplicates in Cloudflare before Arcops changes routing.',
      details: {
        address: input.address,
        rule_ids: addressRules.flatMap((candidate) => (candidate.id ? [candidate.id] : [])),
      },
    });
  } else if (!input.desiredEnabled) {
    // Disable intent is handled FIRST and never takes over a foreign rule: we
    // only disable an Arcops-managed literal rule that is currently enabled.
    // A rule pointing elsewhere stays untouched (Arcops is not receiving this
    // address, so the address is effectively disabled) and a missing rule is a
    // no-op. Under no circumstance does disabling enable an Arcops route.
    if (rule && ruleTargetsWorker && ruleActive) {
      proposedWrites.push({
        operation: 'cloudflare.email_routing.rule.disable',
        target: rule.id ?? input.address,
      });
    }
  } else if (rule && !rule.id) {
    conflicts.push({
      code: 'cloudflare_address_rule_id_missing',
      message:
        'Cloudflare returned the existing address rule without an identifier, so Arcops cannot update it safely.',
      details: { address: input.address },
    });
  } else if (rule && !ruleTargetsWorker) {
    const snapshot = replaceableCloudflareRuleSnapshot(rule, input.address);
    if (!snapshot) {
      conflicts.push({
        code: 'cloudflare_address_rule_complex_conflict',
        message:
          'This address uses a Cloudflare routing rule with additional matchers, actions, or destinations. Arcops will not replace it automatically.',
        details: { address: input.address, rule_id: rule.id ?? null },
      });
    } else {
      proposedWrites.push({
        operation: 'cloudflare.email_routing.rule.update',
        target: snapshot.id,
        input: { worker: input.workerName, enabled: true },
      });
      conflicts.push({
        code: 'cloudflare_address_rule_conflict',
        message: 'This address already has a Cloudflare routing rule with a different destination.',
        details: {
          address: input.address,
          rule_id: snapshot.id,
          current_action_type: snapshot.action.type,
          current_destination: snapshot.action.value,
          current_enabled: snapshot.enabled,
          target_destination: input.workerName,
          rule_fingerprint: cloudflareRuleSnapshotFingerprint(snapshot),
          resolution: 'replace_existing_route',
        },
      });
    }
  } else if (!rule) {
    if (input.desiredEnabled) {
      proposedWrites.push({
        operation: 'cloudflare.email_routing.rule.create',
        target: input.address,
        input: { worker: input.workerName },
      });
    }
  } else if (rule.enabled !== true) {
    if (input.desiredEnabled) {
      proposedWrites.push({
        operation: 'cloudflare.email_routing.rule.update',
        target: rule.id ?? input.address,
        input: { worker: input.workerName, enabled: true },
      });
    }
  }
  const ready =
    conflicts.length === 0 &&
    (input.desiredEnabled
      ? ruleTargetsWorker && ruleActive
      : // For disable intent, Arcops is done when the address is not delivering
        // to the managed Worker - a foreign enabled rule does not deliver here.
        !(rule && ruleTargetsWorker && ruleActive));
  return {
    proposedWrites,
    conflicts,
    ready,
    ruleId: rule?.id ?? null,
    ruleEnabled: rule?.enabled ?? null,
    ruleTargetsWorker,
  };
}

/**
 * Conflicts that block provisioning/health independent of user confirmation.
 * An existing rule pointing elsewhere is resolvable through the explicit
 * replace route and is not a blocker by itself.
 */
function blockingPlanConflicts(plan: EmailProvisionPlan): EmailProvisionPlan['conflicts'] {
  return plan.conflicts.filter(
    (conflict) =>
      !(
        conflict.code === 'cloudflare_address_rule_conflict' &&
        conflict.details?.resolution === 'replace_existing_route'
      ),
  );
}

/**
 * Derive an address's effective status from a fresh plan readback during a
 * health check. Desired-disabled addresses whose rule is still live keep their
 * prior effective state - the route keeps working until a reviewed apply.
 */
function healthReceiveAddressStatus(
  entry: { desired_enabled?: boolean; ready?: boolean; rule_id?: string | null },
  priorStatus: string,
): EmailReceiveAddressStatus {
  if (entry.ready) {
    return entry.desired_enabled === false ? 'disabled' : 'active';
  }
  if (entry.desired_enabled !== false) {
    if (priorStatus === 'error') return 'error';
    return entry.rule_id ? 'pending_provider' : 'draft';
  }
  return priorStatus === 'disabled' ? 'disabled' : 'active';
}

function resendDnsForPresentation(
  domain: ResendDomain | null,
  direction: EmailDirection,
): EmailDnsRecord[] {
  if (!domain) return [];
  return resendCapabilityRecords(domain, direction).flatMap((record) => {
    const dns = providerDnsRecords([record])[0];
    if (!dns) return [];
    return [
      {
        ...dns,
        status: record.status === 'verified' ? ('present' as const) : ('required' as const),
      },
    ];
  });
}

async function resendPlan(input: {
  channel: ChannelRow;
  connection: ConnectionRow;
  credentials: EmailCredentialBundle;
  accessToken: string;
  baseUrl: string;
}): Promise<{ plan: EmailProvisionPlan; context: Partial<PlanContext> }> {
  const direction = input.channel.direction as EmailDirection;
  const domain = await findResendDomain(input.accessToken, input.channel.domain);
  const capability = direction === 'send' ? 'sending' : 'receiving';
  const capabilityReady = resendCapabilityReady(domain, direction);
  const proposedWrites: EmailProvisionPlan['proposed_writes'] = [];
  const conflicts: EmailProvisionPlan['conflicts'] = [];
  let publicMx: Array<{ priority: number; target: string }> = [];
  if (!domain) {
    proposedWrites.push({
      operation: 'resend.domain.create',
      target: input.channel.domain,
      input: {
        capabilities: {
          sending: direction === 'send' ? 'enabled' : 'disabled',
          receiving: direction === 'receive' ? 'enabled' : 'disabled',
        },
      },
    });
  } else if (domain.capabilities?.[capability] !== 'enabled') {
    proposedWrites.push({
      operation: 'resend.domain.update',
      target: domain.id,
      input: { capabilities: { [capability]: 'enabled' } },
    });
  }
  if (!capabilityReady && domain?.status !== 'pending') {
    proposedWrites.push({
      operation: 'resend.domain.verify',
      target: domain?.id ?? input.channel.domain,
      ...(!domain ? { input: { after: 'resend.domain.create' } } : {}),
    });
  }
  if (direction === 'receive') {
    publicMx = await listPublicMxRecords(input.channel.domain);
    const allowedTargets = domain
      ? resendCapabilityRecords(domain, 'receive').flatMap((record) =>
          record.value ? [record.value] : [],
        )
      : [];
    if (publicMx.length > 0 && hasMxOutsideTargets(publicMx, allowedTargets)) {
      conflicts.push({
        code: 'resend_existing_mx_conflict',
        message:
          'Automatic receiving setup is blocked because this domain already receives mail elsewhere. Use a receiving subdomain or manual forwarding.',
        details: { records: publicMx },
      });
    }
  }
  const endpoint = `${input.baseUrl}/api/email/webhooks/resend/${input.connection.connectionUid}`;
  const webhook = await findResendWebhook(input.accessToken, endpoint);
  let webhookSigningSecret =
    webhook?.id === input.credentials.webhookId
      ? input.credentials.webhookSigningSecret
      : undefined;
  if (webhook) {
    if (!webhookSigningSecret) {
      const details = await getResendWebhook(input.accessToken, webhook.id);
      if (details.endpoint === endpoint && details.signingSecret) {
        webhookSigningSecret = details.signingSecret;
        proposedWrites.push({
          operation: 'arcops.webhook_secret.store',
          target: webhook.id,
        });
      } else {
        conflicts.push({
          code: 'resend_webhook_secret_unavailable',
          message:
            'An existing Resend webhook uses this endpoint, but Resend did not return its signing secret.',
          details: { webhook_id: webhook.id },
        });
      }
    }
    if (
      webhook.status !== 'enabled' ||
      RESEND_WEBHOOK_EVENTS.some((event) => !webhook.events.includes(event))
    ) {
      proposedWrites.push({
        operation: 'resend.webhook.update',
        target: webhook.id,
        input: { status: 'enabled', events: RESEND_WEBHOOK_EVENTS },
      });
    }
  } else {
    proposedWrites.push({
      operation: 'resend.webhook.create',
      target: endpoint,
      input: {
        events: RESEND_WEBHOOK_EVENTS,
      },
    });
  }
  const ready =
    capabilityReady &&
    Boolean(
      webhook &&
      input.credentials.webhookId === webhook.id &&
      input.credentials.webhookSigningSecret &&
      webhook.status === 'enabled' &&
      RESEND_WEBHOOK_EVENTS.every((event) => webhook.events.includes(event)),
    );
  return {
    plan: {
      version: 1,
      channel_uid: input.channel.channelUid,
      connection_uid: input.connection.connectionUid,
      provider: 'resend',
      direction,
      address: input.channel.address,
      domain: input.channel.domain,
      provider_revision: {
        credential_version: input.connection.credentialVersion,
        binding_version: input.channel.bindingVersion,
        channel_updated_at: input.channel.updatedAt.toISOString(),
        domain_id: domain?.id ?? null,
        domain_status: domain?.status ?? null,
        capabilities: domain?.capabilities ?? null,
        webhook_id: input.credentials.webhookId ?? webhook?.id ?? null,
        webhook_status: webhook?.status ?? null,
        webhook_events: webhook?.events ?? [],
        webhook_secret_state:
          input.credentials.webhookSigningSecret && input.credentials.webhookId === webhook?.id
            ? 'stored'
            : webhookSigningSecret
              ? 'recoverable'
              : 'missing',
        ready,
      },
      proposed_writes: proposedWrites,
      dns_records: resendDnsForPresentation(domain, direction),
      conflicts,
      expires_at: planExpiry(),
    },
    context: {
      resendDomain: domain,
      resendWebhook: webhook,
      resendWebhookSigningSecret: webhookSigningSecret,
      resendPublicMx: publicMx,
    },
  };
}

async function cloudflarePlan(input: {
  channel: ChannelRow;
  connection: ConnectionRow;
  credentials: EmailCredentialBundle;
  accessToken: string;
  baseUrl: string;
}): Promise<{ plan: EmailProvisionPlan; context: Partial<PlanContext> }> {
  const resource = input.channel.providerResourceJson;
  const accountId = resource?.accountId;
  const zoneId = resource?.zoneId;
  if (!accountId || !zoneId) {
    throw new EmailIntegrationError(
      'cloudflare_selection_required',
      'Cloudflare account and zone are required.',
      422,
    );
  }
  const direction = input.channel.direction as EmailDirection;
  const zone = await getCloudflareZone(input.accessToken, zoneId);
  assertCloudflareZoneSelection({ zone, accountId, domain: input.channel.domain });
  const proposedWrites: EmailProvisionPlan['proposed_writes'] = [];
  const conflicts: EmailProvisionPlan['conflicts'] = [];
  let dnsRecords: EmailDnsRecord[] = [];
  let mx: PlanContext['cloudflareMx'] = [];
  let rule: CloudflareRoutingRule | null = null;
  let sendingSubdomain: CloudflareSendingSubdomain | null = null;
  let workerExists = false;
  let workerUrlMatches = false;
  let workerSourceMatches = false;
  let workerSecretExists = false;
  let workerSecretGenerationMatches = false;
  let routingDnsMissing = 0;
  let routingEnabled = false;
  let routingStatus: string | null = null;
  let routingReady = false;
  let routingSupportsSubaddress = false;
  let ruleTargetsWorker = false;
  let channelReceiveReady = false;
  let addressRevision: Record<string, unknown> = {};
  if (direction === 'receive') {
    const addressRows = await listReceiveAddressesForChannel(input.channel.orgId, input.channel.id);
    const [mxRecords, routingDns, routingSettings] = await Promise.all([
      listCloudflareMxRecords({
        accessToken: input.accessToken,
        zoneId,
        domain: input.channel.domain,
      }),
      getCloudflareRoutingDns({
        accessToken: input.accessToken,
        zoneId,
        zoneName: zone.name,
        domain: input.channel.domain,
      }),
      getCloudflareRoutingSettings({ accessToken: input.accessToken, zoneId }),
    ]);
    mx = mxRecords;
    routingEnabled = routingSettings.enabled;
    routingStatus = routingSettings.status ?? null;
    routingReady = cloudflareRoutingReady(routingSettings);
    routingSupportsSubaddress = routingSettings.support_subaddress === true;
    const routingRecords = [...routingDns.records, ...routingDns.missing];
    if (hasNonCloudflareMx(mx, [...routingDns.records, ...routingDns.missing])) {
      conflicts.push({
        code: 'cloudflare_existing_mx_conflict',
        message:
          "Automatic receiving setup is blocked because this domain has an MX record outside Cloudflare's exact routing plan.",
        details: {
          records: mx.map((record) => ({
            name: record.name,
            value: record.content,
            priority: record.priority,
          })),
        },
      });
    }
    dnsRecords = routingReady
      ? [
          ...dnsForPresentation(routingDns.records, 'present'),
          ...dnsForPresentation(routingDns.missing, 'required'),
        ]
      : dnsForPresentation(routingRecords, 'required');
    routingDnsMissing = routingReady ? routingDns.missing.length : routingRecords.length;
    const workerName = cloudflareWorkerName(input.connection.connectionUid);
    const webhookUrl = `${input.baseUrl}/api/email/webhooks/cloudflare/${input.connection.connectionUid}`;
    const [workerState, secretExists] = await Promise.all([
      getCloudflareWorkerState({
        accessToken: input.accessToken,
        accountId,
        workerName,
        webhookUrl,
      }),
      cloudflareWorkerSecretExists({ accessToken: input.accessToken, accountId, workerName }),
    ]);
    workerExists = workerState.exists;
    workerUrlMatches = workerState.webhookUrlMatches;
    workerSourceMatches = workerState.sourceMatches;
    workerSecretExists = secretExists;
    workerSecretGenerationMatches =
      input.channel.providerResourceJson?.workerSecretAuthorizationVersion ===
      input.connection.authorizationVersion;
    const workerNeedsUpsert = !workerExists || !workerUrlMatches || !workerSourceMatches;
    if (workerNeedsUpsert) {
      proposedWrites.push({
        operation: 'cloudflare.worker.upsert',
        target: `${accountId}/${workerName}`,
        input: { webhook_url: webhookUrl },
      });
    }
    if (
      workerNeedsUpsert ||
      !workerSecretExists ||
      !input.credentials.webhookSigningSecret ||
      !workerSecretGenerationMatches
    ) {
      proposedWrites.push({
        operation: 'cloudflare.worker.secret.upsert',
        target: `${accountId}/${workerName}/ARCOPS_INBOX_SECRET`,
      });
    }
    // Zone-apex Routing `ready` does not imply a receiving subdomain has been
    // onboarded. When the current domain's DNS readback still reports missing
    // records, the plan must include the domain/subdomain enable step.
    if (!routingReady || routingDnsMissing > 0) {
      proposedWrites.push({
        operation: 'cloudflare.email_routing.enable',
        target: input.channel.domain,
      });
    }
    if (!routingSupportsSubaddress) {
      proposedWrites.push({
        operation: 'cloudflare.email_routing.subaddress.enable',
        target: input.channel.domain,
        input: { support_subaddress: true },
      });
    }
    const rules = await listCloudflareRoutingRules({ accessToken: input.accessToken, zoneId });
    type AddressPlanEntry = {
      address: ReceiveAddressRow;
      plan: AddressPlan;
      pendingPlan: AddressPlan | null;
    };
    const addressPlans: AddressPlanEntry[] = [];
    for (const row of addressRows) {
      const plan = planCloudflareAddress({
        address: row.address,
        desiredEnabled: row.desiredEnabled,
        workerName,
        rules,
      });
      // The reconfigure branch of `syncPrimaryReceiveAddress` stashed the
      // prior primary address + its live CF ruleId on this row's sidecar. Plan
      // the orphan's disable here using the same disable logic as a surviving
      // `desiredEnabled=false` address: this only emits a disable op for an
      // Arcops-managed enabled literal `to` rule routing only to our worker,
      // and surfaces a conflict (duplicate / foreign / id-missing) instead of
      // silently taking over a foreign rule. `keep` means the rule was already
      // gone (or foreign) - the apply then no-ops. The op is plan-only; the
      // address revision carries it so the apply can dispatch the disable for
      // the OLD address against the surviving NEW address row.
      const pendingSidecar = row.pendingDisableRuleJson;
      const pendingPlan =
        pendingSidecar && pendingSidecar.ruleId
          ? planCloudflareAddress({
              address: pendingSidecar.address,
              desiredEnabled: false,
              workerName,
              rules,
            })
          : null;
      addressPlans.push({ address: row, plan, pendingPlan });
      proposedWrites.push(...plan.proposedWrites);
      conflicts.push(...plan.conflicts);
      if (pendingPlan) {
        proposedWrites.push(...pendingPlan.proposedWrites);
        conflicts.push(...pendingPlan.conflicts);
      }
    }
    const primaryAddress = (
      addressPlans.find((entry) => entry.address.isPrimary) ?? addressPlans[0]
    )?.address;
    rule = primaryAddress
      ? (cloudflareAddressRules(rules, primaryAddress.address)[0] ?? null)
      : null;
    ruleTargetsWorker = primaryAddress
      ? Boolean(rule && ruleRoutesOnlyAddressToWorker(rule, primaryAddress.address, workerName))
      : false;
    addressRevision = Object.fromEntries(
      addressPlans.map(({ address, plan, pendingPlan }) => [
        address.addressUid,
        {
          address_uid: address.addressUid,
          desired_enabled: address.desiredEnabled,
          local_status: address.status,
          local_updated_at: address.updatedAt.toISOString(),
          rule_id: plan.ruleId,
          rule_enabled: plan.ruleEnabled,
          rule_targets_worker: plan.ruleTargetsWorker,
          ready: plan.ready,
          op: plan.proposedWrites[0]?.operation ?? 'keep',
          pending_disable:
            address.pendingDisableRuleJson && pendingPlan
              ? {
                  address: address.pendingDisableRuleJson.address,
                  rule_id: address.pendingDisableRuleJson.ruleId,
                  op: pendingPlan.proposedWrites[0]?.operation ?? 'keep',
                  last_error: address.pendingDisableRuleJson.lastError ?? null,
                }
              : null,
        },
      ]),
    );
    const anyEnabledAddressReady = addressPlans.some(
      ({ address, plan }) => plan.ready && address.desiredEnabled,
    );
    channelReceiveReady =
      addressPlans.length > 0 &&
      anyEnabledAddressReady &&
      workerExists &&
      workerUrlMatches &&
      workerSourceMatches &&
      workerSecretExists &&
      Boolean(input.credentials.webhookSigningSecret) &&
      workerSecretGenerationMatches &&
      routingReady &&
      routingSupportsSubaddress &&
      routingDnsMissing === 0 &&
      conflicts.length === 0;
  } else {
    // Sending subdomain reads carry the `send` context so the provider layer
    // classifies a confirmed Workers Paid denial (403 + entitlement marker) as
    // cloudflare_email_sending_requires_workers_paid while still surfacing a
    // revoked token (401) as a reconnect error and other 403s as permission
    // errors. Do not re-map provider_auth_rejected here.
    const subdomains = await listCloudflareSendingSubdomains({
      accessToken: input.accessToken,
      zoneId,
    });
    sendingSubdomain =
      subdomains.find((item) => item.name.toLowerCase() === input.channel.domain) ?? null;
    if (!sendingSubdomain?.enabled) {
      proposedWrites.push({
        operation: 'cloudflare.email_sending.subdomain.create',
        target: input.channel.domain,
        input: { zone_id: zoneId },
      });
    }
    if (sendingSubdomain?.tag) {
      const records = await getCloudflareSendingDns({
        accessToken: input.accessToken,
        zoneId,
        subdomainId: sendingSubdomain.tag,
      });
      dnsRecords = sendingSubdomain.enabled
        ? await cloudflareSendingDnsReadback({
            accessToken: input.accessToken,
            zoneId,
            records,
          })
        : dnsForPresentation(records, 'required');
    }
  }
  return {
    plan: {
      version: 1,
      channel_uid: input.channel.channelUid,
      connection_uid: input.connection.connectionUid,
      provider: 'cloudflare_email',
      direction,
      address: input.channel.address,
      domain: input.channel.domain,
      provider_revision: {
        credential_version: input.connection.credentialVersion,
        binding_version: input.channel.bindingVersion,
        channel_updated_at: input.channel.updatedAt.toISOString(),
        account_id: accountId,
        zone_id: zoneId,
        zone_name: zone.name,
        mx: mx.map((record) => ({
          id: record.id,
          name: record.name,
          value: record.content,
          priority: record.priority,
        })),
        routing_rule_id: rule?.id ?? null,
        ...(direction === 'receive'
          ? {
              worker_exists: workerExists,
              worker_url_matches: workerUrlMatches,
              worker_source_matches: workerSourceMatches,
              worker_secret_exists: workerSecretExists,
              routing_dns_missing: routingDnsMissing,
              routing_enabled: routingEnabled,
              routing_status: routingStatus,
              routing_supports_subaddress: routingSupportsSubaddress,
              routing_rule_targets_worker: ruleTargetsWorker,
              addresses: addressRevision,
              // At least one enabled address must be live and all shared provider
              // infrastructure (Worker, secret, routing, DNS) must be satisfied
              // before the channel counts as ready.
              ready: channelReceiveReady,
            }
          : {}),
        sending_subdomain_id: sendingSubdomain?.tag ?? null,
        sending_enabled: sendingSubdomain?.enabled ?? false,
        ...(direction === 'send' ? { ready: sendingSubdomain?.enabled === true } : {}),
      },
      proposed_writes: proposedWrites,
      dns_records: dnsRecords,
      conflicts,
      expires_at: planExpiry(),
    },
    context: {
      cloudflareZone: zone,
      cloudflareMx: mx,
      cloudflareRule: rule,
      cloudflareSendingSubdomain: sendingSubdomain,
    },
  };
}

async function computeEmailProvisionPlan(input: {
  orgId: string;
  siteId: number;
  direction: EmailDirection;
  baseUrl: string;
  connectionUid?: string;
}): Promise<{ plan: EmailProvisionPlan; planHash: string; context: PlanContext }> {
  const { channel, connection } = await channelWithConnection(
    input.orgId,
    input.siteId,
    input.direction,
  );
  if (input.connectionUid) {
    const [requested] = await systemDb
      .select({ id: emailProviderConnections.id })
      .from(emailProviderConnections)
      .where(
        and(
          eq(emailProviderConnections.orgId, input.orgId),
          eq(emailProviderConnections.connectionUid, input.connectionUid),
        ),
      )
      .limit(1);
    if (!requested) {
      throw new EmailIntegrationError(
        'connection_not_found',
        'Provider connection was not found.',
        404,
      );
    }
    if (requested.id !== channel.connectionId) {
      throw new EmailIntegrationError(
        'connection_mismatch',
        'Channel is bound to a different provider connection. Save the channel with the selected connection first.',
        409,
      );
    }
  }
  if (channel.status === 'disabled') {
    throw new EmailIntegrationError(
      'email_channel_disabled',
      'Save the channel again before provisioning it.',
      409,
    );
  }
  const access = await connectionAccessToken({
    orgId: input.orgId,
    connectionUid: connection.connectionUid,
  });
  const provider = access.connection.provider as EmailProviderName;
  const result =
    provider === 'resend'
      ? await resendPlan({
          channel,
          connection: access.connection,
          credentials: access.credentials,
          accessToken: access.accessToken,
          baseUrl: input.baseUrl,
        })
      : await cloudflarePlan({
          channel,
          connection: access.connection,
          credentials: access.credentials,
          accessToken: access.accessToken,
          baseUrl: input.baseUrl,
        });
  const context: PlanContext = {
    channel,
    connection: access.connection,
    credentials: access.credentials,
    accessToken: access.accessToken,
    ...result.context,
  };
  return { plan: result.plan, planHash: emailPlanHash(result.plan), context };
}

export async function getEmailProvisionPlan(input: {
  orgId: string;
  siteId: number;
  direction: EmailDirection;
  baseUrl: string;
  connectionUid?: string;
}) {
  const result = await computeEmailProvisionPlan(input);
  return {
    plan: result.plan,
    plan_hash: result.planHash,
    provisioning_writes_enabled: provisioningWritesEnabled(),
  };
}

async function persistProvisionedChannel(input: {
  context: PlanContext;
  resource: EmailChannelProviderResource;
  dns: EmailDnsRecord[];
  status: string;
}) {
  const [row] = await systemDb
    .update(emailSiteChannels)
    .set({
      providerResourceJson: input.resource,
      dnsRecordsJson: input.dns,
      status: input.status,
      lastHealthCheckAt: new Date(),
      lastHealthStatus: input.status === 'active' ? 'ok' : 'unknown',
      lastHealthError: null,
      updatedAt: new Date(),
    })
    .where(
      and(
        eq(emailSiteChannels.orgId, input.context.channel.orgId),
        eq(emailSiteChannels.id, input.context.channel.id),
        eq(emailSiteChannels.updatedAt, input.context.channel.updatedAt),
        sql`EXISTS (
        SELECT 1
        FROM ${emailProviderConnections} connection_guard
        WHERE connection_guard.id = ${input.context.connection.id}
          AND connection_guard.org_id = ${input.context.connection.orgId}
          AND connection_guard.credential_version = ${input.context.connection.credentialVersion}
          AND connection_guard.status = 'active'
      )`,
      ),
    )
    .returning();
  if (!row) {
    throw new EmailIntegrationError(
      'email_channel_changed',
      'The channel or provider connection changed while provisioning. Provider writes were idempotent; review a fresh plan.',
      409,
    );
  }
  return publicChannel(
    row,
    input.context.connection.provider,
    input.context.connection.connectionUid,
  );
}

async function provisionResend(input: {
  plan: EmailProvisionPlan;
  context: PlanContext;
  baseUrl: string;
}) {
  let credentials = input.context.credentials;
  const domain = await ensureResendDomain({
    accessToken: input.context.accessToken,
    domain: input.context.channel.domain,
    direction: input.context.channel.direction as EmailDirection,
    existing: input.context.resendDomain ?? null,
  });
  const direction = input.context.channel.direction as EmailDirection;
  const operations = new Set(input.plan.proposed_writes.map((write) => write.operation));
  if (operations.has('resend.domain.verify')) {
    await requestResendDomainVerification(input.context.accessToken, domain.id);
  }
  const webhook = await ensureResendWebhook({
    accessToken: input.context.accessToken,
    endpoint: `${input.baseUrl}/api/email/webhooks/resend/${input.context.connection.connectionUid}`,
    existingWebhook: input.context.resendWebhook ?? undefined,
    existingSigningSecret: input.context.resendWebhook
      ? (input.context.resendWebhookSigningSecret ??
        (input.context.resendWebhook.id === credentials.webhookId
          ? credentials.webhookSigningSecret
          : undefined))
      : undefined,
  });
  if (
    credentials.webhookId !== webhook.id ||
    credentials.webhookSigningSecret !== webhook.signingSecret
  ) {
    credentials = {
      ...credentials,
      webhookId: webhook.id,
      webhookSigningSecret: webhook.signingSecret,
    };
    input.context.connection = await mergeConnectionProviderSecrets({
      orgId: input.context.connection.orgId,
      connectionId: input.context.connection.id,
      expectedCredentialVersion: input.context.connection.credentialVersion,
      webhookId: webhook.id,
      webhookSigningSecret: webhook.signingSecret,
    });
  }
  const endpoint = `${input.baseUrl}/api/email/webhooks/resend/${input.context.connection.connectionUid}`;
  const [readbackDomain, readbackWebhook] = await Promise.all([
    findResendDomain(input.context.accessToken, input.context.channel.domain),
    findResendWebhook(input.context.accessToken, endpoint),
  ]);
  const effectiveDomain = readbackDomain ?? domain;
  const webhookReady = Boolean(
    readbackWebhook &&
    readbackWebhook.id === webhook.id &&
    readbackWebhook.status === 'enabled' &&
    RESEND_WEBHOOK_EVENTS.every((event) => readbackWebhook.events.includes(event)) &&
    credentials.webhookSigningSecret === webhook.signingSecret,
  );
  const status =
    resendCapabilityReady(effectiveDomain, direction) && webhookReady
      ? 'active'
      : resendCapabilityReady(effectiveDomain, direction)
        ? 'pending_provider'
        : 'pending_dns';
  return persistProvisionedChannel({
    context: input.context,
    resource: {
      ...(input.context.channel.providerResourceJson ?? {}),
      domainId: effectiveDomain.id,
      ...(credentials.webhookId ? { webhookId: credentials.webhookId } : {}),
    },
    dns: resendDnsForPresentation(effectiveDomain, direction),
    status,
  });
}

/**
 * Apply one exact receiving address's Cloudflare rule change and read the rule
 * back before declaring an effective status. A write request succeeding is not
 * enough - the readback must match (test #20). A confirmed replacement of an
 * existing foreign rule keeps the explicit confirm / audit / rollback path.
 */
async function applyCloudflareAddressRule(input: {
  accessToken: string;
  zoneId: string;
  workerName: string;
  address: string;
  desiredEnabled: boolean;
  op: string;
  replacementConflict?: EmailProvisionPlan['conflicts'][number];
  onRouteReplacementEvent?: (event: CloudflareRouteReplacementEvent) => Promise<void>;
}): Promise<{
  status: EmailReceiveAddressStatus;
  ruleId: string | null;
  ruleSnapshot?: EmailReceiveAddressProviderResource['ruleSnapshot'];
  healthError?: string;
}> {
  const listRules = () =>
    listCloudflareRoutingRules({
      accessToken: input.accessToken,
      zoneId: input.zoneId,
    });
  const currentRule = async (): Promise<CloudflareRoutingRule | null> => {
    const rules = await listRules();
    return cloudflareAddressRules(rules, input.address)[0] ?? null;
  };
  const readbackRule = async (): Promise<CloudflareRoutingRule | null> => currentRule();

  const replacement = input.replacementConflict;
  if (replacement) {
    if (!input.onRouteReplacementEvent) {
      throw new EmailIntegrationError(
        'cloudflare_route_replacement_audit_required',
        'A durable replacement receipt is required before changing this route.',
        500,
      );
    }
    const latestRule = await currentRule();
    const snapshot = latestRule
      ? replaceableCloudflareRuleSnapshot(latestRule, input.address)
      : null;
    if (
      !snapshot ||
      cloudflareRuleSnapshotFingerprint(snapshot) !== replacement.details?.rule_fingerprint
    ) {
      throw new EmailIntegrationError(
        'email_plan_stale',
        'The existing Cloudflare route changed. Review a fresh provisioning plan.',
        409,
      );
    }
    await input.onRouteReplacementEvent({
      outcome: 'attempted',
      ruleId: snapshot.id,
      previousRule: snapshot,
      targetDestination: input.workerName,
    });
    try {
      await updateCloudflareRoutingRule({
        accessToken: input.accessToken,
        zoneId: input.zoneId,
        ruleId: snapshot.id,
        address: input.address,
        workerName: input.workerName,
      });
      const readback = await readbackRule();
      const ready = Boolean(
        readback &&
        readback.id === snapshot.id &&
        readback.enabled === true &&
        ruleRoutesOnlyAddressToWorker(readback, input.address, input.workerName),
      );
      await input.onRouteReplacementEvent({
        outcome: 'succeeded',
        ruleId: snapshot.id,
        previousRule: snapshot,
        targetDestination: input.workerName,
      });
      return {
        status: ready ? 'active' : 'pending_provider',
        ruleId: readback?.id ?? snapshot.id,
        ruleSnapshot: {
          name: snapshot.name,
          enabled: snapshot.enabled,
          matcher: snapshot.matcher,
          action: snapshot.action,
        },
      };
    } catch (error) {
      let rollback: CloudflareRouteReplacementEvent['rollback'] = 'manual_required';
      try {
        const current = await currentRule();
        const currentSnapshot = current
          ? replaceableCloudflareRuleSnapshot(current, input.address)
          : null;
        const targetSnapshot = arcopsCloudflareRuleSnapshot(
          snapshot.id,
          input.address,
          input.workerName,
        );
        if (
          currentSnapshot &&
          cloudflareRuleSnapshotFingerprint(currentSnapshot) ===
            cloudflareRuleSnapshotFingerprint(snapshot)
        ) {
          rollback = 'not_needed';
        } else if (
          currentSnapshot &&
          cloudflareRuleSnapshotFingerprint(currentSnapshot) ===
            cloudflareRuleSnapshotFingerprint(targetSnapshot)
        ) {
          await restoreCloudflareRoutingRule({
            accessToken: input.accessToken,
            zoneId: input.zoneId,
            ruleId: snapshot.id,
            name: snapshot.name,
            enabled: snapshot.enabled,
            matcher: snapshot.matcher,
            action: snapshot.action,
          });
          const restored = await currentRule();
          const restoredSnapshot = restored
            ? replaceableCloudflareRuleSnapshot(restored, input.address)
            : null;
          if (
            !restoredSnapshot ||
            cloudflareRuleSnapshotFingerprint(restoredSnapshot) !==
              cloudflareRuleSnapshotFingerprint(snapshot)
          ) {
            throw new Error('cloudflare_route_restore_mismatch');
          }
          rollback = 'succeeded';
        }
      } catch {
        rollback = 'manual_required';
      }
      await input.onRouteReplacementEvent({
        outcome: 'failed',
        ruleId: snapshot.id,
        previousRule: snapshot,
        targetDestination: input.workerName,
        rollback,
      });
      if (rollback === 'manual_required') {
        throw new EmailIntegrationError(
          'cloudflare_route_replacement_recovery_required',
          'Cloudflare route replacement did not complete cleanly. Review the provider route before retrying.',
          502,
        );
      }
      throw error;
    }
  }

  if (input.op === 'cloudflare.email_routing.rule.create') {
    const created = await createCloudflareRoutingRule({
      accessToken: input.accessToken,
      zoneId: input.zoneId,
      address: input.address,
      workerName: input.workerName,
    });
    const readback = await readbackRule();
    const ready = Boolean(
      readback &&
      readback.id === created.id &&
      readback.enabled === true &&
      ruleRoutesOnlyAddressToWorker(readback, input.address, input.workerName),
    );
    return {
      status: ready ? 'active' : 'pending_provider',
      ruleId: readback?.id ?? created.id ?? null,
    };
  }
  if (input.op === 'cloudflare.email_routing.rule.update') {
    const current = await currentRule();
    if (!current?.id) {
      throw new EmailIntegrationError(
        'cloudflare_address_rule_missing',
        'The address rule to enable was not found on Cloudflare. Review a fresh plan.',
        409,
      );
    }
    const updated = await updateCloudflareRoutingRule({
      accessToken: input.accessToken,
      zoneId: input.zoneId,
      ruleId: current.id,
      address: input.address,
      workerName: input.workerName,
    });
    const readback = await readbackRule();
    const ready = Boolean(
      readback &&
      readback.id === updated.id &&
      readback.enabled === true &&
      ruleRoutesOnlyAddressToWorker(readback, input.address, input.workerName),
    );
    return {
      status: ready ? 'active' : 'pending_provider',
      ruleId: readback?.id ?? updated.id ?? null,
    };
  }
  if (input.op === 'cloudflare.email_routing.rule.disable') {
    const current = await currentRule();
    if (!current?.id) {
      // The rule vanished on Cloudflare; locally there is nothing live to keep.
      return { status: 'disabled', ruleId: null };
    }
    if (!ruleRoutesOnlyAddressToWorker(current, input.address, input.workerName)) {
      throw new EmailIntegrationError(
        'email_plan_stale',
        'The Cloudflare route changed. Review a fresh provisioning plan.',
        409,
      );
    }
    const snapshot = replaceableCloudflareRuleSnapshot(current, input.address);
    const ruleSnapshot: EmailReceiveAddressProviderResource['ruleSnapshot'] = snapshot
      ? {
          name: snapshot.name,
          enabled: snapshot.enabled,
          matcher: snapshot.matcher,
          action: snapshot.action,
        }
      : undefined;
    await disableCloudflareRoutingRule({
      accessToken: input.accessToken,
      zoneId: input.zoneId,
      rule: current,
    });
    const readback = await readbackRule();
    const disabled = Boolean(readback && readback.enabled === false);
    if (!disabled) {
      // The write "succeeded" but the readback is not conclusive: the rule may
      // still be delivering to the managed Worker. Transitioning to disabled
      // (or error) here would make the resolver ignore the address while the
      // Worker keeps accepting mail - silently dropping it. Retain the prior
      // effective status so ingestion keeps working, and record a health
      // failure so the operator can investigate.
      return {
        // This apply just observed the exact Arcops rule still enabled. Keep
        // ingestion active even if the older local status had not converged.
        status: 'active',
        ruleId: readback?.id ?? current.id ?? null,
        ruleSnapshot,
        healthError: 'disable_readback_unconfirmed',
      };
    }
    return {
      status: 'disabled',
      ruleId: readback?.id ?? current.id ?? null,
      ruleSnapshot,
    };
  }
  // 'keep': re-read the rule and derive the effective status from provider
  // reality. Desired-enabled addresses must be live; disabled ones must be off.
  const current = await currentRule();
  const targetsWorker = Boolean(
    current && ruleRoutesOnlyAddressToWorker(current, input.address, input.workerName),
  );
  if (input.desiredEnabled) {
    return {
      status: targetsWorker && current?.enabled === true ? 'active' : 'pending_provider',
      ruleId: current?.id ?? null,
    };
  }
  return {
    status: !current || current.enabled === false || !targetsWorker ? 'disabled' : 'error',
    ruleId: current?.id ?? null,
  };
}

async function provisionCloudflare(input: {
  plan: EmailProvisionPlan;
  context: PlanContext;
  baseUrl: string;
  onRouteReplacementEvent?: (event: CloudflareRouteReplacementEvent) => Promise<void>;
}) {
  const resource = input.context.channel.providerResourceJson;
  const accountId = resource?.accountId;
  const zoneId = resource?.zoneId;
  if (!accountId || !zoneId) {
    throw new EmailIntegrationError(
      'cloudflare_selection_required',
      'Cloudflare account and zone are required.',
      422,
    );
  }
  const zoneName = input.context.cloudflareZone?.name;
  if (!zoneName) {
    throw new EmailIntegrationError(
      'cloudflare_zone_missing',
      'Cloudflare zone readback is unavailable. Review a fresh plan.',
      409,
    );
  }
  if (input.context.channel.direction === 'receive') {
    let credentials = input.context.credentials;
    const webhookSecret = credentials.webhookSigningSecret || newConnectionWebhookSecret();
    const workerName = cloudflareWorkerName(input.context.connection.connectionUid);
    const operations = new Set(input.plan.proposed_writes.map((write) => write.operation));
    if (operations.has('cloudflare.worker.upsert')) {
      await deployCloudflareInboxWorker({
        accessToken: input.context.accessToken,
        accountId,
        workerName,
        webhookUrl: `${input.baseUrl}/api/email/webhooks/cloudflare/${input.context.connection.connectionUid}`,
      });
    }
    if (operations.has('cloudflare.worker.secret.upsert')) {
      await setCloudflareInboxWorkerSecret({
        accessToken: input.context.accessToken,
        accountId,
        workerName,
        webhookSecret,
      });
    }
    if (operations.has('cloudflare.email_routing.enable')) {
      await enableCloudflareEmailRouting({
        accessToken: input.context.accessToken,
        zoneId,
        zoneName,
        domain: input.context.channel.domain,
      });
    }
    if (operations.has('cloudflare.email_routing.subaddress.enable')) {
      await enableCloudflareSubaddressing({
        accessToken: input.context.accessToken,
        zoneId,
      });
    }
    if (
      operations.has('cloudflare.worker.secret.upsert') &&
      credentials.webhookSigningSecret !== webhookSecret
    ) {
      credentials = { ...credentials, webhookSigningSecret: webhookSecret };
      input.context.connection = await mergeConnectionProviderSecrets({
        orgId: input.context.connection.orgId,
        connectionId: input.context.connection.id,
        expectedCredentialVersion: input.context.connection.credentialVersion,
        webhookSigningSecret: webhookSecret,
      });
    }
    // Every address is applied independently with its own write + readback.
    // One failing address must never block or reset the others; disabling only
    // touches the target address's rule.
    const addressRows = await listReceiveAddressesForChannel(
      input.context.channel.orgId,
      input.context.channel.id,
    );
    const planAddresses = (input.plan.provider_revision.addresses ?? {}) as Record<
      string,
      {
        address_uid?: string;
        desired_enabled?: boolean;
        op?: string;
        pending_disable?: {
          address: string;
          rule_id: string;
          op?: string;
          last_error?: string | null;
        } | null;
      }
    >;
    const replacementConflicts = new Map<string, EmailProvisionPlan['conflicts'][number]>();
    for (const conflict of input.plan.conflicts) {
      if (
        conflict.code === 'cloudflare_address_rule_conflict' &&
        conflict.details?.resolution === 'replace_existing_route' &&
        typeof conflict.details.address === 'string'
      ) {
        replacementConflicts.set(conflict.details.address, conflict);
      }
    }
    const appliedStatuses: Array<{ status: string }> = [];
    for (const row of addressRows) {
      const planEntry = planAddresses[row.addressUid];
      if (!planEntry) continue;
      const desiredEnabled = planEntry.desired_enabled !== false;
      const op = planEntry.op ?? 'keep';
      const replacementConflict = replacementConflicts.get(row.address);
      try {
        const outcome = await applyCloudflareAddressRule({
          accessToken: input.context.accessToken,
          zoneId,
          workerName,
          address: row.address,
          desiredEnabled,
          op,
          replacementConflict,
          onRouteReplacementEvent: input.onRouteReplacementEvent,
        });
        await persistReceiveAddressState({
          orgId: input.context.channel.orgId,
          addressId: row.id,
          status: outcome.status,
          resource: {
            ...(outcome.ruleId ? { ruleId: outcome.ruleId } : {}),
            ...(outcome.ruleSnapshot ? { ruleSnapshot: outcome.ruleSnapshot } : {}),
          },
          health: outcome.healthError
            ? { status: 'fail', error: outcome.healthError }
            : { status: 'ok', error: null },
        });
        appliedStatuses.push({ status: outcome.status });
      } catch (error) {
        const code = error instanceof EmailIntegrationError ? error.code : 'address_apply_failed';
        // The disable path revalidated an enabled Arcops rule immediately
        // before attempting the provider write. If the write throws, its
        // outcome is ambiguous: fail open for signed inbound delivery and
        // surface the provider failure through health instead of trusting a
        // potentially stale local pending/error status.
        const status: EmailReceiveAddressStatus =
          op === 'cloudflare.email_routing.rule.disable' ? 'active' : 'error';
        await persistReceiveAddressState({
          orgId: input.context.channel.orgId,
          addressId: row.id,
          status,
          resource: row.providerResourceJson ?? {},
          health: { status: 'fail', error: code },
        });
        appliedStatuses.push({ status });
      }
      // Reconfigure-of-primary cleanup: retire the prior primary's orphan CF
      // Email Routing rule. The OLD address no longer has an `email_receive_addresses`
      // row (the same row was rewritten to the new address), so this disable is
      // applied against the captured sidecar address. The outcome NEVER
      // contributes to the channel's aggregate status - the channel's receive
      // identity is the NEW address, and the orphan cleanup is best-effort
      // hygiene that runs through the same reviewed-apply / readback invariant
      // as a normal disable. The plan op is `cloudflare.email_routing.rule.disable`
      // when the orphan is live and `keep` when it was already disabled / is
      // missing / is foreign at plan time - both reuse `applyCloudflareAddressRule`'s
      // readback contract. On a confirmed disabled readback the sidecar is
      // cleared; on an unconfirmed disable (rule may still deliver) or a
      // transport failure the sidecar is preserved with `lastError` so the next
      // reviewed apply retries - mirroring the disable path's "fail open on
      // ambiguous disable" property without flipping the new address to `error`.
      // The disable only runs when the sidecar's address differs from this row's
      // own current address; a sidecar whose address was reclaimed by a rename
      // revert (A -> B with no apply, then B -> A) is the row's own live rule
      // again, not an orphan, so it is cleared instead of being disabled.
      const pendingDisable = planEntry.pending_disable;
      if (
        pendingDisable?.address &&
        pendingDisable.rule_id &&
        pendingDisable.address !== row.address
      ) {
        try {
          const pendingOutcome = await applyCloudflareAddressRule({
            accessToken: input.context.accessToken,
            zoneId,
            workerName,
            address: pendingDisable.address,
            desiredEnabled: false,
            op: pendingDisable.op ?? 'keep',
          });
          if (pendingOutcome.status === 'disabled') {
            await clearPendingReceiveAddressDisable({
              orgId: input.context.channel.orgId,
              addressId: row.id,
            });
          } else {
            // 'active' (unconfirmed disable readback) or 'error' (rule re-enabled
            // out of band) - preserve the sidecar and record the cause for surfacing.
            await setPendingReceiveAddressDisableError({
              orgId: input.context.channel.orgId,
              addressId: row.id,
              address: pendingDisable.address,
              ruleId: pendingDisable.rule_id,
              error: pendingOutcome.healthError ?? 'pending_disable_unconfirmed',
            });
          }
        } catch (error) {
          const code =
            error instanceof EmailIntegrationError ? error.code : 'pending_disable_failed';
          await setPendingReceiveAddressDisableError({
            orgId: input.context.channel.orgId,
            addressId: row.id,
            address: pendingDisable.address,
            ruleId: pendingDisable.rule_id,
            error: code,
          });
        }
      } else if (pendingDisable?.address === row.address) {
        // The sidecar's captured address is this row's own current address:
        // a rename was reverted before the next apply (A -> B, then B -> A)
        // and the prior primary's CF rule is the row's own live rule again.
        // Retiring it would disable the row's own routing; clear the stale
        // sidecar instead, leaving the rule untouched. The main apply above
        // already converged this row's own rule.
        await clearPendingReceiveAddressDisable({
          orgId: input.context.channel.orgId,
          addressId: row.id,
        });
      }
    }
    const webhookUrl = `${input.baseUrl}/api/email/webhooks/cloudflare/${input.context.connection.connectionUid}`;
    const [routingDns, routingSettings, workerState, secretExists] = await Promise.all([
      getCloudflareRoutingDns({
        accessToken: input.context.accessToken,
        zoneId,
        zoneName,
        domain: input.context.channel.domain,
      }),
      getCloudflareRoutingSettings({ accessToken: input.context.accessToken, zoneId }),
      getCloudflareWorkerState({
        accessToken: input.context.accessToken,
        accountId,
        workerName,
        webhookUrl,
      }),
      cloudflareWorkerSecretExists({
        accessToken: input.context.accessToken,
        accountId,
        workerName,
      }),
    ]);
    const routingReady = cloudflareRoutingReady(routingSettings);
    const routingSupportsSubaddress = routingSettings.support_subaddress === true;
    const routingRecords = [...routingDns.records, ...routingDns.missing];
    const infraReady =
      workerState.exists &&
      workerState.webhookUrlMatches &&
      workerState.sourceMatches &&
      secretExists &&
      Boolean(credentials.webhookSigningSecret) &&
      (operations.has('cloudflare.worker.secret.upsert') ||
        resource.workerSecretAuthorizationVersion ===
          input.context.connection.authorizationVersion);
    const aggregate = aggregateReceiveChannelStatus(appliedStatuses);
    const status =
      !routingReady || routingDns.missing.length > 0
        ? 'pending_dns'
        : !routingSupportsSubaddress || !infraReady
          ? 'pending_provider'
          : aggregate === 'draft'
            ? 'pending_provider'
            : aggregate;
    const channel = await persistProvisionedChannel({
      context: input.context,
      resource: {
        ...resource,
        workerName,
        ...(operations.has('cloudflare.worker.secret.upsert')
          ? { workerSecretAuthorizationVersion: input.context.connection.authorizationVersion }
          : {}),
      },
      dns: routingReady
        ? [
            ...dnsForPresentation(routingDns.records, 'present'),
            ...dnsForPresentation(routingDns.missing, 'required'),
          ]
        : dnsForPresentation(routingRecords, 'required'),
      status,
    });
    return channel;
  }
  const subdomain = await ensureCloudflareSendingSubdomain({
    accessToken: input.context.accessToken,
    zoneId,
    domain: input.context.channel.domain,
    existing: input.context.cloudflareSendingSubdomain ?? null,
  });
  const readbackSubdomains = await listCloudflareSendingSubdomains({
    accessToken: input.context.accessToken,
    zoneId,
  });
  const readbackSubdomain =
    readbackSubdomains.find(
      (candidate) => candidate.name.toLowerCase() === input.context.channel.domain.toLowerCase(),
    ) ?? null;
  const effectiveSubdomain = readbackSubdomain ?? subdomain;
  const dns = await getCloudflareSendingDns({
    accessToken: input.context.accessToken,
    zoneId,
    subdomainId: effectiveSubdomain.tag,
  });
  const dnsRecords = readbackSubdomain?.enabled
    ? await cloudflareSendingDnsReadback({
        accessToken: input.context.accessToken,
        zoneId,
        records: dns,
      })
    : dnsForPresentation(dns, 'required');
  const dnsReady = dnsRecords.every(
    (record) => record.status === 'present' || isAdvisoryDnsRecord(record),
  );
  return persistProvisionedChannel({
    context: input.context,
    resource: { ...resource, sendingSubdomainId: effectiveSubdomain.tag },
    dns: dnsRecords,
    status: !readbackSubdomain
      ? 'pending_provider'
      : readbackSubdomain.enabled && dnsReady
        ? 'active'
        : 'pending_dns',
  });
}

export async function provisionEmailChannel(input: {
  orgId: string;
  siteId: number;
  direction: EmailDirection;
  baseUrl: string;
  planHash: string;
  planExpiresAt: string;
  replaceExistingRoute?: boolean;
  connectionUid?: string;
  onRouteReplacementEvent?: (event: CloudflareRouteReplacementEvent) => Promise<void>;
}) {
  if (!provisioningWritesEnabled()) {
    throw new EmailIntegrationError(
      'email_provisioning_writes_disabled',
      'Email provisioning writes are disabled.',
      503,
    );
  }
  const planExpiresAt = new Date(input.planExpiresAt);
  const planExpiresAtMs = planExpiresAt.getTime();
  const nowMs = Date.now();
  if (
    Number.isNaN(planExpiresAtMs) ||
    planExpiresAtMs <= nowMs ||
    planExpiresAtMs > nowMs + PLAN_WINDOW_MS
  ) {
    throw new EmailIntegrationError(
      'email_plan_expired',
      'The provisioning plan expired. Review a fresh plan.',
      409,
    );
  }
  const initial = await channelWithConnection(input.orgId, input.siteId, input.direction);
  if (!isSelfHosted()) {
    const domainCap = await assertWorkspaceCapability(input.orgId, 'custom_email_domain');
    if (!domainCap.allowed) {
      throw new EmailIntegrationError('email_upgrade_required', domainCap.message, 402);
    }
  }
  return systemDb.transaction(async (tx) => {
    await tx.execute(sql`
      SELECT pg_advisory_xact_lock(
        hashtext(${emailConnectionMutationLockKey(input.orgId, initial.connection.id)})
      )
    `);
    const current = await computeEmailProvisionPlan(input);
    current.plan.expires_at = planExpiresAt.toISOString();
    current.planHash = emailPlanHash(current.plan);
    if (
      current.context.connection.id !== initial.connection.id ||
      current.planHash !== input.planHash
    ) {
      throw new EmailIntegrationError(
        'email_plan_stale',
        'Provider or DNS state changed. Review a fresh provisioning plan.',
        409,
      );
    }
    const unresolvedConflicts = unresolvedEmailPlanConflicts(current.plan, {
      replaceExistingRoute: input.replaceExistingRoute,
    });
    if (unresolvedConflicts.length > 0) {
      throw new EmailIntegrationError(
        'email_plan_conflicts',
        'Provisioning is blocked by provider or DNS conflicts.',
        409,
      );
    }
    const channel =
      current.plan.provider === 'resend'
        ? await provisionResend({
            plan: current.plan,
            context: current.context,
            baseUrl: input.baseUrl,
          })
        : await provisionCloudflare({
            plan: current.plan,
            context: current.context,
            baseUrl: input.baseUrl,
            onRouteReplacementEvent: input.onRouteReplacementEvent,
          });
    const replacementConflict = current.plan.conflicts.find(
      (conflict) =>
        conflict.code === 'cloudflare_address_rule_conflict' &&
        conflict.details?.resolution === 'replace_existing_route',
    );
    return {
      channel,
      applied_plan_hash: current.planHash,
      route_replacement: replacementConflict
        ? {
            rule_id: replacementConflict.details?.rule_id,
            current_destination: replacementConflict.details?.current_destination,
            target_destination: replacementConflict.details?.target_destination,
          }
        : null,
    };
  });
}

export async function checkEmailChannelHealth(input: {
  orgId: string;
  siteId: number;
  direction: EmailDirection;
  baseUrl: string;
}) {
  const initial = await channelWithConnection(input.orgId, input.siteId, input.direction);
  if (initial.channel.status === 'draft') {
    throw new EmailIntegrationError(
      'email_channel_not_provisioned',
      'Apply a reviewed provisioning plan before running health checks.',
      409,
    );
  }
  if (initial.channel.status === 'disabled') {
    throw new EmailIntegrationError(
      'email_channel_disabled',
      'Enable and provision the channel before running health checks.',
      409,
    );
  }
  const current = await computeEmailProvisionPlan(input);
  const hasRequiredDns = current.plan.dns_records.some(
    (record) =>
      (record.status === 'required' || record.status === 'conflict') &&
      !isAdvisoryDnsRecord(record),
  );
  const blockingConflicts =
    current.context.channel.direction === 'receive'
      ? blockingPlanConflicts(current.plan)
      : current.plan.conflicts;
  // The plan computation above performs provider calls and must stay outside
  // the lock. All local writes below run under the connection advisory lock
  // (the contract persistReceiveAddressState documents) so a concurrent
  // provision/health writer cannot interleave half-applied address state.
  return systemDb.transaction(async (tx) => {
    await tx.execute(sql`
      SELECT pg_advisory_xact_lock(
        hashtext(${emailConnectionMutationLockKey(input.orgId, initial.connection.id)})
      )
    `);
    let nextStatus: string;
    if (blockingConflicts.length > 0) {
      nextStatus = 'error';
    } else if (hasRequiredDns) {
      nextStatus = 'pending_dns';
    } else if (current.context.channel.direction === 'receive') {
      const planAddresses = (current.plan.provider_revision.addresses ?? {}) as Record<
        string,
        {
          desired_enabled?: boolean;
          ready?: boolean;
          rule_id?: string | null;
        }
      >;
      const addressRows = await listReceiveAddressesForChannel(
        current.context.channel.orgId,
        current.context.channel.id,
      );
      const statuses: Array<{ status: string }> = [];
      for (const row of addressRows) {
        const entry = planAddresses[row.addressUid];
        if (!entry) continue;
        const addressStatus = healthReceiveAddressStatus(entry, row.status);
        await persistReceiveAddressState({
          orgId: current.context.channel.orgId,
          addressId: row.id,
          status: addressStatus,
          resource: row.providerResourceJson ?? {},
          health: entry.ready
            ? { status: 'ok', error: null }
            : row.lastHealthStatus === 'fail'
              ? { status: 'fail', error: row.lastHealthError }
              : { status: 'unknown', error: null },
          tx,
        });
        statuses.push({ status: addressStatus });
      }
      const aggregate = aggregateReceiveChannelStatus(statuses);
      nextStatus =
        aggregate === 'active'
          ? 'active'
          : aggregate === 'disabled'
            ? 'disabled'
            : aggregate === 'error'
              ? 'error'
              : 'pending_provider';
    } else {
      nextStatus = current.plan.provider_revision.ready === true ? 'active' : 'pending_provider';
    }
    const healthReady = nextStatus === 'active';
    const [row] = await tx
      .update(emailSiteChannels)
      .set({
        status: nextStatus,
        dnsRecordsJson: current.plan.dns_records,
        lastHealthCheckAt: new Date(),
        lastHealthStatus: nextStatus === 'error' ? 'fail' : healthReady ? 'ok' : 'unknown',
        lastHealthError: blockingConflicts[0]?.code ?? null,
        updatedAt: new Date(),
      })
      .where(
        and(
          eq(emailSiteChannels.orgId, input.orgId),
          eq(emailSiteChannels.id, current.context.channel.id),
          eq(emailSiteChannels.updatedAt, current.context.channel.updatedAt),
          sql`EXISTS (
          SELECT 1
          FROM ${emailProviderConnections} connection_guard
          WHERE connection_guard.id = ${current.context.connection.id}
            AND connection_guard.org_id = ${current.context.connection.orgId}
            AND connection_guard.credential_version = ${current.context.connection.credentialVersion}
            AND connection_guard.status = 'active'
        )`,
        ),
      )
      .returning();
    if (!row) {
      throw new EmailIntegrationError(
        'email_channel_changed',
        'The channel or provider connection changed during the health check. Retry with fresh state.',
        409,
      );
    }
    return publicChannel(
      row,
      current.context.connection.provider,
      current.context.connection.connectionUid,
    );
  });
}

export async function disableEmailChannel(
  orgId: string,
  siteId: number,
  direction: EmailDirection,
) {
  const initial = await channelWithConnection(orgId, siteId, direction);
  return systemDb.transaction(async (tx) => {
    await tx.execute(sql`
      SELECT pg_advisory_xact_lock(
        hashtext(${emailConnectionMutationLockKey(orgId, initial.connection.id)})
      )
    `);
    const [connection] = await tx
      .select()
      .from(emailProviderConnections)
      .where(
        and(
          eq(emailProviderConnections.orgId, orgId),
          eq(emailProviderConnections.id, initial.connection.id),
        ),
      )
      .for('update')
      .limit(1);
    const [channel] = await tx
      .select()
      .from(emailSiteChannels)
      .where(
        and(
          eq(emailSiteChannels.orgId, orgId),
          eq(emailSiteChannels.id, initial.channel.id),
          eq(emailSiteChannels.siteId, siteId),
          eq(emailSiteChannels.direction, direction),
          eq(emailSiteChannels.connectionId, initial.connection.id),
        ),
      )
      .for('update')
      .limit(1);
    if (!connection || !channel) {
      throw new EmailIntegrationError(
        'email_channel_changed',
        'The channel changed while it was being disabled. Retry with fresh state.',
        409,
      );
    }
    if (direction === 'send') {
      const inFlight = (await tx.execute(sql`
        SELECT id
        FROM inbox_outbound_deliveries
        WHERE org_id = ${orgId}
          AND site_id = ${siteId}
          AND status = 'sending'
          AND started_at IS NOT NULL
          AND provider_binding_key LIKE 'v2:%'
        LIMIT 1
        FOR UPDATE
      `)) as unknown as Array<{ id: number }>;
      if (inFlight.length > 0) {
        throw new EmailIntegrationError(
          'email_delivery_in_progress',
          'Wait for the active email delivery to finish before disabling this channel.',
          409,
        );
      }
    }
    // Receiving channel disable is a local all-off switch (legacy compat): the
    // Cloudflare rules stay in place, every address is marked disabled and the
    // inbound resolver stops matching, so mail is ignored instead of dropped.
    if (direction === 'receive') {
      await tx
        .update(emailReceiveAddresses)
        .set({
          desiredEnabled: false,
          status: 'disabled',
          updatedAt: new Date(),
        })
        .where(
          and(
            eq(emailReceiveAddresses.orgId, orgId),
            eq(emailReceiveAddresses.channelId, channel.id),
          ),
        );
    }
    const [row] = await tx
      .update(emailSiteChannels)
      .set({ status: 'disabled', updatedAt: new Date() })
      .where(and(eq(emailSiteChannels.orgId, orgId), eq(emailSiteChannels.id, channel.id)))
      .returning();
    if (!row) {
      throw new EmailIntegrationError(
        'email_channel_changed',
        'The channel changed while it was being disabled. Retry with fresh state.',
        409,
      );
    }
    return publicChannel(row, connection.provider, connection.connectionUid);
  });
}
