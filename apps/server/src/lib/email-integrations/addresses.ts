import crypto from 'node:crypto';
import { and, eq, ne, or, sql } from 'drizzle-orm';

import {
  emailProviderConnections,
  emailReceiveAddresses,
  emailSiteChannels,
  type EmailReceiveAddressProviderResource,
  type EmailReceiveAddressPendingDisableRule,
} from '@/db/schema';
import { systemDb } from '@/lib/db/tenant';
import { insertTransactionalCredentialAudit } from '@/lib/transactional-audit';
import { emailConnectionMutationLockKey } from './bindings';
import { EmailIntegrationError, type EmailReceiveAddressStatus } from './contracts';
import {
  aggregateReceiveChannelStatus,
  authoritativeChannelDomain,
  isDomainLegalForSite,
  matchInboundRecipient,
  plusBaseAddress,
  type InboundAddressMatch,
} from './addresses-core';

export {
  aggregateReceiveChannelStatus,
  authoritativeChannelDomain,
  isDomainLegalForSite,
  matchInboundRecipient,
  plusBaseAddress,
};
export type { InboundAddressMatch };

export type ReceiveAddressRow = typeof emailReceiveAddresses.$inferSelect;

function newAddressUid(): string {
  return `ear_${crypto.randomUUID().replaceAll('-', '')}`;
}

function isAddressConflict(error: unknown): boolean {
  let current: unknown = error;
  for (let depth = 0; depth < 3 && current && typeof current === 'object'; depth += 1) {
    const candidate = current as {
      code?: unknown;
      constraint_name?: unknown;
      constraint?: unknown;
      cause?: unknown;
    };
    const constraint = candidate.constraint_name ?? candidate.constraint;
    if (
      candidate.code === '23505' &&
      (constraint === 'email_receive_addresses_org_address_uq' ||
        constraint === 'email_receive_addresses_org_desired_address_uq')
    ) {
      return true;
    }
    current = candidate.cause;
  }
  return false;
}

export function publicReceiveAddress(row: ReceiveAddressRow) {
  return {
    address_uid: row.addressUid,
    site_id: row.siteId,
    address: row.address,
    local_part: row.localPart,
    is_primary: row.isPrimary,
    desired_enabled: row.desiredEnabled,
    status: row.status as EmailReceiveAddressStatus,
    provider_resource: row.providerResourceJson,
    pending_disable: row.pendingDisableRuleJson
      ? {
          address: row.pendingDisableRuleJson.address,
          rule_id: row.pendingDisableRuleJson.ruleId,
          last_error: row.pendingDisableRuleJson.lastError ?? null,
        }
      : null,
    health: {
      status: row.lastHealthStatus,
      checked_at: row.lastHealthCheckAt,
      error: row.lastHealthError,
    },
    created_at: row.createdAt,
    updated_at: row.updatedAt,
  };
}

export async function listReceiveAddressesForChannel(
  orgId: string,
  channelId: number,
): Promise<ReceiveAddressRow[]> {
  return systemDb
    .select()
    .from(emailReceiveAddresses)
    .where(
      and(eq(emailReceiveAddresses.orgId, orgId), eq(emailReceiveAddresses.channelId, channelId)),
    )
    .orderBy(
      sql`${emailReceiveAddresses.isPrimary} DESC`,
      emailReceiveAddresses.createdAt,
      emailReceiveAddresses.id,
    );
}

export async function resolveReceiveChannelForSite(
  orgId: string,
  siteId: number,
): Promise<{ channelId: number; connectionId: number }> {
  const [row] = await systemDb
    .select({
      channelId: emailSiteChannels.id,
      connectionId: emailSiteChannels.connectionId,
    })
    .from(emailSiteChannels)
    .where(
      and(
        eq(emailSiteChannels.orgId, orgId),
        eq(emailSiteChannels.siteId, siteId),
        eq(emailSiteChannels.direction, 'receive'),
      ),
    )
    .limit(1);
  if (!row) {
    throw new EmailIntegrationError('email_channel_not_found', 'Email channel was not found.', 404);
  }
  return row;
}

async function receiveChannelForMutation(input: {
  orgId: string;
  siteId: number;
  connectionId: number;
  channelId: number;
}): Promise<{ channelId: number; connectionId: number }> {
  const [row] = await systemDb
    .select({
      channelId: emailSiteChannels.id,
      connectionId: emailSiteChannels.connectionId,
    })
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
        eq(emailSiteChannels.orgId, input.orgId),
        eq(emailSiteChannels.siteId, input.siteId),
        eq(emailSiteChannels.id, input.channelId),
        eq(emailSiteChannels.direction, 'receive'),
        eq(emailSiteChannels.connectionId, input.connectionId),
      ),
    )
    .limit(1);
  if (!row) {
    throw new EmailIntegrationError('email_channel_not_found', 'Email channel was not found.', 404);
  }
  return row;
}

export async function addReceiveAddress(input: {
  orgId: string;
  siteId: number;
  channelId: number;
  connectionId: number;
  localPart: string;
  auditActor: { userId?: number | null; email: string };
}) {
  const channel = await receiveChannelForMutation(input);
  const [channelRow] = await systemDb
    .select({ address: emailSiteChannels.address, domain: emailSiteChannels.domain })
    .from(emailSiteChannels)
    .where(
      and(eq(emailSiteChannels.id, channel.channelId), eq(emailSiteChannels.orgId, input.orgId)),
    )
    .limit(1);
  if (!channelRow) {
    throw new EmailIntegrationError('email_channel_not_found', 'Email channel was not found.', 404);
  }
  const localPart = input.localPart.trim().toLowerCase();
  const address = `${localPart}@${channelRow.domain}`;
  try {
    return await systemDb.transaction(async (tx) => {
      await tx.execute(sql`
        SELECT pg_advisory_xact_lock(
          hashtext(${emailConnectionMutationLockKey(input.orgId, channel.connectionId)})
        )
      `);
      const [connection] = await tx
        .select()
        .from(emailProviderConnections)
        .where(
          and(
            eq(emailProviderConnections.orgId, input.orgId),
            eq(emailProviderConnections.id, channel.connectionId),
          ),
        )
        .for('update')
        .limit(1);
      if (!connection || connection.status !== 'active') {
        throw new EmailIntegrationError(
          'connection_not_active',
          'Reconnect the provider before adding a receiving address.',
          409,
        );
      }
      const [row] = await tx
        .insert(emailReceiveAddresses)
        .values({
          addressUid: newAddressUid(),
          orgId: input.orgId,
          siteId: input.siteId,
          channelId: channel.channelId,
          address,
          localPart,
          isPrimary: false,
          desiredEnabled: true,
          status: 'draft',
          providerResourceJson: null,
          lastHealthCheckAt: null,
          lastHealthStatus: null,
          lastHealthError: null,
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
      await insertTransactionalCredentialAudit(tx, {
        auditScope: 'tenant',
        orgId: input.orgId,
        actor: input.auditActor,
        action: 'email.receive_address_added',
        targetType: 'email_receive_address',
        targetId: row.addressUid,
        siteId: input.siteId,
      });
      return publicReceiveAddress(row);
    });
  } catch (error) {
    if (isAddressConflict(error)) {
      throw new EmailIntegrationError(
        'receive_address_in_use',
        'This receiving address is already assigned to another site in the workspace.',
        409,
      );
    }
    throw error;
  }
}

export async function setReceiveAddressDesired(input: {
  orgId: string;
  siteId: number;
  channelId: number;
  connectionId: number;
  addressUid: string;
  desiredEnabled: boolean;
  auditActor: { userId?: number | null; email: string };
}) {
  const channel = await receiveChannelForMutation(input);
  try {
    return await systemDb.transaction(async (tx) => {
      await tx.execute(sql`
        SELECT pg_advisory_xact_lock(
          hashtext(${emailConnectionMutationLockKey(input.orgId, channel.connectionId)})
        )
      `);
      const [row] = await tx
        .select()
        .from(emailReceiveAddresses)
        .where(
          and(
            eq(emailReceiveAddresses.orgId, input.orgId),
            eq(emailReceiveAddresses.siteId, input.siteId),
            eq(emailReceiveAddresses.channelId, channel.channelId),
            eq(emailReceiveAddresses.addressUid, input.addressUid),
          ),
        )
        .for('update')
        .limit(1);
      if (!row) {
        throw new EmailIntegrationError(
          'receive_address_not_found',
          'Receiving address was not found.',
          404,
        );
      }
      if (row.desiredEnabled === input.desiredEnabled) {
        return publicReceiveAddress(row);
      }
      if (input.desiredEnabled) {
        const [conflict] = await tx
          .select({ id: emailReceiveAddresses.id })
          .from(emailReceiveAddresses)
          .where(
            and(
              eq(emailReceiveAddresses.orgId, input.orgId),
              eq(emailReceiveAddresses.address, row.address),
              ne(emailReceiveAddresses.id, row.id),
              or(
                ne(emailReceiveAddresses.status, 'disabled'),
                eq(emailReceiveAddresses.desiredEnabled, true),
              ),
            ),
          )
          .limit(1);
        if (conflict) {
          throw new EmailIntegrationError(
            'receive_address_in_use',
            'This receiving address is already assigned to another site in the workspace.',
            409,
          );
        }
      }
      // Desired-state only. The Cloudflare rule is untouched until a reviewed
      // apply changes the effective status, so existing mail keeps flowing.
      const [updated] = await tx
        .update(emailReceiveAddresses)
        .set({
          desiredEnabled: input.desiredEnabled,
          updatedAt: new Date(),
        })
        .where(
          and(eq(emailReceiveAddresses.orgId, input.orgId), eq(emailReceiveAddresses.id, row.id)),
        )
        .returning();
      if (!updated) {
        throw new EmailIntegrationError(
          'receive_address_changed',
          'The receiving address changed while it was being updated. Retry with fresh state.',
          409,
        );
      }
      await insertTransactionalCredentialAudit(tx, {
        auditScope: 'tenant',
        orgId: input.orgId,
        actor: input.auditActor,
        action: 'email.receive_address_desired_changed',
        targetType: 'email_receive_address',
        targetId: row.addressUid,
        siteId: input.siteId,
        metadata: { desired_enabled: input.desiredEnabled },
      });
      return publicReceiveAddress(updated);
    });
  } catch (error) {
    if (isAddressConflict(error)) {
      throw new EmailIntegrationError(
        'receive_address_in_use',
        'This receiving address is already assigned to another site in the workspace.',
        409,
      );
    }
    throw error;
  }
}

/**
 * Clear the pending-disable sidecar on a receive address. Called by
 * `provisionCloudflare` after the orphan CF Email Routing rule's disable
 * readback confirms `enabled=false` - the cleanup intent has been satisfied,
 * so the capture is no longer needed.
 */
export async function clearPendingReceiveAddressDisable(input: {
  orgId: string;
  addressId: number;
}): Promise<void> {
  await systemDb
    .update(emailReceiveAddresses)
    .set({ pendingDisableRuleJson: null, updatedAt: new Date() })
    .where(
      and(
        eq(emailReceiveAddresses.orgId, input.orgId),
        eq(emailReceiveAddresses.id, input.addressId),
      ),
    );
}

/**
 * Record a cleanup-attempt error on the pending-disable sidecar without
 * clearing it, so the next reviewed apply retries. Mirrors the disable
 * path's "fail open on ambiguous disable" property: the new primary
 * address keeps its own effective status, and the orphan cleanup failure
 * is observable through `pending_disable.last_error` on the public row.
 */
export async function setPendingReceiveAddressDisableError(input: {
  orgId: string;
  addressId: number;
  address: string;
  ruleId: string;
  error: string;
}): Promise<void> {
  const pendingDisableRuleJson: EmailReceiveAddressPendingDisableRule = {
    address: input.address,
    ruleId: input.ruleId,
    lastError: input.error,
  };
  await systemDb
    .update(emailReceiveAddresses)
    .set({ pendingDisableRuleJson, updatedAt: new Date() })
    .where(
      and(
        eq(emailReceiveAddresses.orgId, input.orgId),
        eq(emailReceiveAddresses.id, input.addressId),
      ),
    );
}

/**
 * Persist a receive address's effective state after a provider apply. Guarded
 * by the address row's updatedAt so a concurrent address change makes the
 * whole apply fail instead of silently overwriting newer intent. Callers hold
 * the connection advisory lock, so this is belt-and-suspenders on top of the
 * plan hash check.
 */
type DbTx = Parameters<Parameters<typeof systemDb.transaction>[0]>[0];

export async function persistReceiveAddressState(input: {
  orgId: string;
  addressId: number;
  status: EmailReceiveAddressStatus;
  resource: EmailReceiveAddressProviderResource;
  health?: { status: 'ok' | 'fail' | 'unknown'; error: string | null };
  tx?: DbTx;
}): Promise<void> {
  // Callers hold the connection advisory lock and provision additionally
  // verifies the plan hash (which embeds every address's local_updated_at), so
  // no row can change underneath the apply. A timestamp equality guard would be
  // fragile: Postgres stores microseconds while a JS Date readback truncates to
  // milliseconds, so DB-default `now()` rows can never round-trip.
  const [updated] = await (input.tx ?? systemDb)
    .update(emailReceiveAddresses)
    .set({
      status: input.status,
      providerResourceJson: input.resource,
      lastHealthCheckAt: new Date(),
      lastHealthStatus: input.health?.status ?? null,
      lastHealthError: input.health?.error ?? null,
      updatedAt: new Date(),
    })
    .where(
      and(
        eq(emailReceiveAddresses.orgId, input.orgId),
        eq(emailReceiveAddresses.id, input.addressId),
      ),
    )
    .returning({ id: emailReceiveAddresses.id });
  if (!updated) {
    throw new EmailIntegrationError(
      'receive_address_changed',
      'A receiving address changed during the apply. Review a fresh plan before retrying.',
      409,
    );
  }
}

export function isReceiveAddressConflict(error: unknown): boolean {
  return isAddressConflict(error);
}

export { newAddressUid };
