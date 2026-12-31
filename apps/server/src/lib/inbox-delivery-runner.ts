import { randomUUID } from 'node:crypto';
import { and, eq, isNull, or, sql } from 'drizzle-orm';

import { emailProviderConnections, emailSiteChannels, inboxOutboundDeliveries } from '@/db/schema';
import { logAudit } from '@/lib/audit';
import { systemDb as db } from '@/lib/db/tenant';
import {
  emailConnectionMutationLockKey,
  parseV2EmailProviderBindingKey,
} from '@/lib/email-integrations/bindings';
import { emailV2Enabled } from '@/lib/email-integrations/contracts';
import { publish } from '@/lib/inbox-bus';
import { deliverQueuedInboxMessage, getUnreadCount, type InboxDeliveryStatus } from '@/lib/inbox';
import { deliverQueuedTelegramMessage } from '@/lib/telegram/delivery';
import { deliverQueuedDiscordMessage } from '@/lib/discord/delivery';
import { EmailSendError, type InboxDeliveryProvider } from '@/lib/integrations/types';
import type { EmailRecipientSummary } from '@/lib/integrations/types';
import { decideInboxDeliveryFailure } from '@/lib/inbox-delivery-policy';

const CLAIM_LIMIT = 10;
// Ten attachments can each consume an R2 request timeout before the provider
// call. Keep the lease beyond that worst-case envelope so a second worker never
// mistakes a still-running attempt for a crash.
const LEASE_MS = 10 * 60 * 1000;

type Provider = InboxDeliveryProvider;

export type ClaimedDelivery = {
  id: number;
  delivery_uid: string;
  org_id: string;
  site_id: number;
  thread_id: number;
  message_id: number;
  provider: Provider;
  provider_binding_key: string | null;
  attempt_count: number;
  accepted_by_email: string;
  accepted_at: Date;
  lease_token: string;
  headers_json: unknown;
};

type TransitionRow = {
  id: number;
  delivery_uid: string;
  org_id: string;
  site_id: number;
  thread_id: number;
  message_id: number;
  accepted_by_email: string;
};

function headersFrom(value: unknown): Record<string, string> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  return Object.fromEntries(
    Object.entries(value).filter(
      (entry): entry is [string, string] => typeof entry[1] === 'string',
    ),
  );
}

async function publishTransition(row: TransitionRow, status: InboxDeliveryStatus): Promise<void> {
  publish(row.site_id, {
    type: 'delivery_updated',
    siteId: row.site_id,
    threadId: row.thread_id,
    messageId: row.message_id,
    status,
    unreadCount: await getUnreadCount(row.site_id),
  });
}

async function auditTransition(
  row: TransitionRow,
  status: InboxDeliveryStatus,
  detail: Record<string, unknown> = {},
): Promise<void> {
  await logAudit({
    req: {
      org: { orgId: row.org_id },
      user: { email: row.accepted_by_email },
    },
    siteId: row.site_id,
    action: `inbox.delivery.${status}`,
    targetType: 'inbox_delivery',
    targetId: row.delivery_uid,
    metadata: { threadId: row.thread_id, messageId: row.message_id, ...detail },
  });
}

async function reopenThreadAfterTerminal(row: TransitionRow): Promise<void> {
  await db.execute(sql`
    UPDATE inbox_threads t
       SET status = 'open'
     WHERE t.id = ${row.thread_id}
       AND t.site_id = ${row.site_id}
       AND t.status = 'waiting'
       AND NOT EXISTS (
         SELECT 1
           FROM inbox_messages newer
          WHERE newer.thread_id = t.id
            AND newer.id > ${row.message_id}
       )
  `);
}

const AMBIGUOUS_CODE_PREFIX = 'ambiguous:';

// Recover expired work according to the last durable boundary crossed. A
// lease with started_at NULL never reached the provider call and is safe to
// queue again. Once provider IO started, only Resend can be replayed, and only
// inside its retained idempotency window.
export async function recoverExpiredLeases(): Promise<number> {
  await db.execute(sql`
    UPDATE inbox_outbound_deliveries
       SET status = 'queued',
           lease_token = NULL,
           lease_expires_at = NULL,
           available_at = now(),
           last_error_code = 'lease_expired_before_provider',
           last_error = 'Worker stopped before the provider request started; delivery was safely requeued.',
           updated_at = now()
     WHERE status = 'sending'
       AND lease_expires_at <= now()
       AND started_at IS NULL
  `);

  await db.execute(sql`
    UPDATE inbox_outbound_deliveries
       SET status = 'queued',
           lease_token = NULL,
           lease_expires_at = NULL,
           available_at = now(),
           started_at = NULL,
           last_error_code = ${AMBIGUOUS_CODE_PREFIX + 'lease_expired'},
           last_error = 'Worker stopped after the Resend request started; retrying with the retained idempotency key.',
           updated_at = now()
     WHERE status = 'sending'
       AND lease_expires_at <= now()
       AND started_at IS NOT NULL
       AND provider = 'resend'
       AND accepted_at > now() - interval '23 hours'
  `);

  const rows = (await db.execute(sql`
    UPDATE inbox_outbound_deliveries
       SET status = 'unknown',
           lease_token = NULL,
           lease_expires_at = NULL,
           last_error_code = 'lease_expired_ambiguous',
           last_error = 'Worker stopped after provider attempt; acceptance could not be determined safely.',
           failed_at = now(),
           updated_at = now()
     WHERE status = 'sending'
       AND lease_expires_at <= now()
       AND started_at IS NOT NULL
       AND (
         provider <> 'resend'
         OR accepted_at <= now() - interval '23 hours'
       )
     RETURNING id, delivery_uid, org_id, site_id, thread_id, message_id, accepted_by_email
  `)) as unknown as TransitionRow[];

  for (const row of rows) {
    await reopenThreadAfterTerminal(row);
    await auditTransition(row, 'unknown', { code: 'lease_expired_ambiguous' });
    await publishTransition(row, 'unknown');
  }
  return rows.length;
}

export async function expireQueuedAmbiguousResend(): Promise<number> {
  const rows = (await db.execute(sql`
    UPDATE inbox_outbound_deliveries
       SET status = 'unknown',
           last_error_code = 'resend_idempotency_window_expired',
           last_error = 'The Resend idempotency window expired before the ambiguous retry could run.',
           failed_at = now(),
           updated_at = now()
     WHERE status = 'queued'
       AND provider = 'resend'
       AND last_error_code LIKE ${AMBIGUOUS_CODE_PREFIX + '%'}
       AND accepted_at <= now() - interval '23 hours'
     RETURNING id, delivery_uid, org_id, site_id, thread_id, message_id, accepted_by_email
  `)) as unknown as TransitionRow[];
  for (const row of rows) {
    await reopenThreadAfterTerminal(row);
    await auditTransition(row, 'unknown', { code: 'resend_idempotency_window_expired' });
    await publishTransition(row, 'unknown');
  }
  return rows.length;
}

export async function failRetiredV2Bindings(): Promise<number> {
  const rows = (await db.execute(sql`
    UPDATE inbox_outbound_deliveries d
       SET status = 'failed',
           last_error_code = 'provider_binding_retired',
           last_error = 'The provider authorization or channel generation used at acceptance is no longer usable.',
           failed_at = now(),
           updated_at = now()
     WHERE d.status = 'queued'
       AND d.provider_binding_key LIKE 'v2:%'
       AND NOT EXISTS (
         SELECT 1
           FROM email_site_channels c
           JOIN email_provider_connections p
             ON p.id = c.connection_id AND p.org_id = c.org_id
          WHERE c.org_id = d.org_id
            AND c.site_id = d.site_id
            AND c.direction = 'send'
            AND p.provider = d.provider
            AND p.status = 'active'
            AND c.status <> 'disabled'
            AND 'v2:' || p.connection_uid || ':' || p.authorization_version
              || ':' || c.channel_uid || ':' || c.binding_version = d.provider_binding_key
       )
     RETURNING d.id, d.delivery_uid, d.org_id, d.site_id, d.thread_id,
               d.message_id, d.accepted_by_email
  `)) as unknown as TransitionRow[];
  for (const row of rows) {
    await reopenThreadAfterTerminal(row);
    await auditTransition(row, 'failed', { code: 'provider_binding_retired' });
    await publishTransition(row, 'failed');
  }
  return rows.length;
}

export async function claimDue(limit: number): Promise<ClaimedDelivery[]> {
  const leaseToken = randomUUID();
  const leaseExpiresAt = new Date(Date.now() + LEASE_MS);
  const v2ResolutionEnabled = emailV2Enabled();
  return db.transaction(async (tx) => {
    const rows = await tx.execute(sql`
      WITH candidate AS (
        SELECT d.id
          FROM inbox_outbound_deliveries d
          JOIN sites s ON s.id = d.site_id AND s.org_id = d.org_id
          JOIN inbox_messages m ON m.id = d.message_id AND m.site_id = d.site_id
         WHERE (
           d.status = 'queued'
           AND d.available_at <= now()
           AND d.provider_binding_key IS NOT NULL
           AND (
             d.provider_binding_key NOT LIKE 'v2:%'
             OR (
               ${v2ResolutionEnabled}
               AND EXISTS (
                 SELECT 1
                   FROM email_site_channels c
                   JOIN email_provider_connections p
                     ON p.id = c.connection_id AND p.org_id = c.org_id
                  WHERE c.org_id = d.org_id
                    AND c.site_id = d.site_id
                    AND c.direction = 'send'
                    AND c.status = 'active'
                    AND p.status = 'active'
                    AND p.provider = d.provider
                    AND 'v2:' || p.connection_uid || ':' || p.authorization_version
                      || ':' || c.channel_uid || ':' || c.binding_version = d.provider_binding_key
                    AND c.address = lower(m.from_email)
               )
             )
           )
           AND NOT (
             d.provider = 'resend'
             AND COALESCE(d.last_error_code LIKE ${AMBIGUOUS_CODE_PREFIX + '%'}, false)
             AND d.accepted_at <= now() - interval '23 hours'
           )
         )
         ORDER BY d.available_at, d.id
         LIMIT ${limit}
         FOR UPDATE OF d SKIP LOCKED
      )
      UPDATE inbox_outbound_deliveries d
         SET status = 'sending',
             lease_token = ${leaseToken},
             lease_expires_at = ${leaseExpiresAt.toISOString()}::timestamptz,
             attempt_count = d.attempt_count + 1,
             started_at = NULL,
             updated_at = now()
        FROM candidate
       WHERE d.id = candidate.id
       RETURNING d.id, d.delivery_uid, d.org_id, d.site_id, d.thread_id,
                 d.message_id, d.provider, d.provider_binding_key, d.attempt_count, d.accepted_by_email,
                 d.accepted_at, d.lease_token, d.headers_json
    `);
    return rows as unknown as ClaimedDelivery[];
  });
}

export type ProviderAttemptFence = 'started' | 'lease_lost' | 'binding_paused' | 'binding_retired';

export async function markProviderAttemptStarted(
  row: ClaimedDelivery,
): Promise<ProviderAttemptFence> {
  const bindingKey = row.provider_binding_key;
  if (!bindingKey?.startsWith('v2:')) {
    const updated = await db
      .update(inboxOutboundDeliveries)
      .set({ startedAt: new Date(), updatedAt: new Date() })
      .where(
        and(
          eq(inboxOutboundDeliveries.id, row.id),
          eq(inboxOutboundDeliveries.status, 'sending'),
          eq(inboxOutboundDeliveries.leaseToken, row.lease_token),
        ),
      )
      .returning({ id: inboxOutboundDeliveries.id });
    return updated.length === 1 ? 'started' : 'lease_lost';
  }
  const binding = parseV2EmailProviderBindingKey(bindingKey);
  if (!binding) return 'binding_retired';
  return db.transaction(async (tx) => {
    const [initialConnection] = (await tx.execute(sql`
      SELECT id
      FROM email_provider_connections
      WHERE org_id = ${row.org_id}
        AND connection_uid = ${binding.connectionUid}
      LIMIT 1
    `)) as unknown as Array<{ id: number }>;
    if (!initialConnection) return 'binding_retired';
    await tx.execute(sql`
      SELECT pg_advisory_xact_lock(
        hashtext(${emailConnectionMutationLockKey(row.org_id, initialConnection.id)})
      )
    `);
    const [connection] = await tx
      .select({
        id: emailProviderConnections.id,
        status: emailProviderConnections.status,
        provider: emailProviderConnections.provider,
        authorizationVersion: emailProviderConnections.authorizationVersion,
      })
      .from(emailProviderConnections)
      .where(
        and(
          eq(emailProviderConnections.orgId, row.org_id),
          eq(emailProviderConnections.id, initialConnection.id),
          eq(emailProviderConnections.connectionUid, binding.connectionUid),
        ),
      )
      .for('update')
      .limit(1);
    if (
      !connection ||
      connection.status !== 'active' ||
      connection.provider !== row.provider ||
      connection.authorizationVersion !== binding.authorizationVersion
    )
      return 'binding_retired';
    const [channel] = await tx
      .select({
        status: emailSiteChannels.status,
        bindingVersion: emailSiteChannels.bindingVersion,
      })
      .from(emailSiteChannels)
      .where(
        and(
          eq(emailSiteChannels.orgId, row.org_id),
          eq(emailSiteChannels.siteId, row.site_id),
          eq(emailSiteChannels.connectionId, connection.id),
          eq(emailSiteChannels.channelUid, binding.channelUid),
          eq(emailSiteChannels.direction, 'send'),
        ),
      )
      .for('update')
      .limit(1);
    if (
      !channel ||
      channel.status === 'disabled' ||
      channel.bindingVersion !== binding.bindingVersion
    ) {
      return 'binding_retired';
    }
    if (channel.status !== 'active') return 'binding_paused';
    const updated = await tx
      .update(inboxOutboundDeliveries)
      .set({ startedAt: new Date(), updatedAt: new Date() })
      .where(
        and(
          eq(inboxOutboundDeliveries.id, row.id),
          eq(inboxOutboundDeliveries.status, 'sending'),
          eq(inboxOutboundDeliveries.leaseToken, row.lease_token),
          eq(inboxOutboundDeliveries.providerBindingKey, bindingKey),
        ),
      )
      .returning({ id: inboxOutboundDeliveries.id });
    return updated.length === 1 ? 'started' : 'lease_lost';
  });
}

export async function finalizeSent(
  row: ClaimedDelivery,
  providerMessageId: string,
  providerOutcome: {
    providerEventStatus?: 'delivered' | 'bounced';
    recipientSummary?: EmailRecipientSummary;
  } = {},
): Promise<boolean> {
  const now = new Date();
  const updated = await db
    .update(inboxOutboundDeliveries)
    .set({
      status: 'sent',
      providerMessageId,
      ...(providerOutcome.providerEventStatus
        ? {
            providerEventStatus: providerOutcome.providerEventStatus,
            providerEventAt: now,
          }
        : {}),
      ...(providerOutcome.recipientSummary
        ? {
            providerEventJson: {
              source: 'send_response',
              recipient_summary: providerOutcome.recipientSummary,
            },
          }
        : {}),
      leaseToken: null,
      leaseExpiresAt: null,
      lastErrorCode: null,
      lastError: null,
      sentAt: now,
      updatedAt: now,
    })
    .where(
      and(
        eq(inboxOutboundDeliveries.id, row.id),
        eq(inboxOutboundDeliveries.leaseToken, row.lease_token),
        or(
          isNull(inboxOutboundDeliveries.providerMessageId),
          eq(inboxOutboundDeliveries.providerMessageId, providerMessageId),
        ),
      ),
    )
    .returning({ id: inboxOutboundDeliveries.id });
  return updated.length === 1;
}

export async function finalizeDeliveryFailure(
  row: ClaimedDelivery,
  error: EmailSendError,
): Promise<InboxDeliveryStatus | null> {
  const now = new Date();
  const bindingPaused =
    row.provider_binding_key?.startsWith('v2:') === true &&
    error.code === 'provider_binding_paused';
  const decision = bindingPaused
    ? { status: 'queued' as const, availableAt: new Date(now.getTime() + 60_000) }
    : decideInboxDeliveryFailure({
        provider: row.provider,
        acceptedAt: new Date(row.accepted_at),
        attemptCount: row.attempt_count,
        error,
        now,
      });
  const status = decision.status;
  const canRetry = status === 'queued';
  const errorCode =
    canRetry && error.outcome === 'unknown' ? `${AMBIGUOUS_CODE_PREFIX}${error.code}` : error.code;
  const updated = await db
    .update(inboxOutboundDeliveries)
    .set({
      status,
      availableAt: decision.availableAt,
      leaseToken: null,
      leaseExpiresAt: null,
      lastErrorCode: errorCode,
      lastError: error.message.slice(0, 2048),
      ...(error.evidence?.providerMessageId
        ? { providerMessageId: error.evidence.providerMessageId }
        : {}),
      ...(bindingPaused
        ? { attemptCount: sql`GREATEST(${inboxOutboundDeliveries.attemptCount} - 1, 0)` }
        : {}),
      ...(canRetry ? { startedAt: null } : {}),
      failedAt: canRetry ? null : now,
      updatedAt: now,
    })
    .where(
      and(
        eq(inboxOutboundDeliveries.id, row.id),
        eq(inboxOutboundDeliveries.leaseToken, row.lease_token),
      ),
    )
    .returning({ id: inboxOutboundDeliveries.id });
  return updated.length === 1 ? status : null;
}

async function deliverOne(row: ClaimedDelivery): Promise<InboxDeliveryStatus> {
  await publishTransition(row, 'sending');
  try {
    const beforeProviderSend = async () => {
      const fence = await markProviderAttemptStarted(row);
      if (fence === 'binding_paused') {
        throw new EmailSendError(
          row.provider,
          'provider_binding_paused',
          'The accepted email channel is temporarily unavailable and will retry after health recovers.',
          'not_accepted',
          true,
        );
      }
      if (fence === 'binding_retired') {
        throw new EmailSendError(
          row.provider,
          'provider_binding_retired',
          'The provider authorization or channel generation used at acceptance is no longer usable.',
          'not_accepted',
          false,
        );
      }
      if (fence === 'lease_lost') {
        throw new EmailSendError(
          row.provider,
          'lease_lost_before_provider',
          'Delivery lease was lost before the provider request started.',
          'not_accepted',
          false,
        );
      }
    };
    const result: {
      providerMessageId: string;
      providerEventStatus?: 'delivered' | 'bounced';
      recipientSummary?: EmailRecipientSummary;
    } =
      row.provider === 'telegram'
        ? await deliverQueuedTelegramMessage({
            siteId: row.site_id,
            messageId: row.message_id,
            providerBindingKey: row.provider_binding_key,
            deliveryUid: row.delivery_uid,
            headers: headersFrom(row.headers_json),
            beforeProviderSend,
          })
        : row.provider === 'discord'
          ? await deliverQueuedDiscordMessage({
              siteId: row.site_id,
              messageId: row.message_id,
              providerBindingKey: row.provider_binding_key,
              deliveryUid: row.delivery_uid,
              headers: headersFrom(row.headers_json),
              beforeProviderSend,
            })
          : await deliverQueuedInboxMessage({
              siteId: row.site_id,
              messageId: row.message_id,
              provider: row.provider,
              providerBindingKey: row.provider_binding_key,
              deliveryUid: row.delivery_uid,
              headers: headersFrom(row.headers_json),
              beforeProviderSend,
            });
    if (await finalizeSent(row, result.providerMessageId, result)) {
      if (result.providerEventStatus === 'bounced') {
        await reopenThreadAfterTerminal(row);
      } else {
        const { markMailThreadTasksDone } = await import('./inbox');
        await markMailThreadTasksDone(
          row.org_id,
          row.site_id,
          row.thread_id,
          new Date(),
          new Date(row.accepted_at),
        );
      }
      await auditTransition(row, 'sent', {
        provider: row.provider,
        providerMessageId: result.providerMessageId,
        ...(result.providerEventStatus ? { providerEventStatus: result.providerEventStatus } : {}),
        ...(result.recipientSummary ? { recipientSummary: result.recipientSummary } : {}),
      });
      await publishTransition(row, 'sent');
      return 'sent';
    }
    return 'unknown';
  } catch (err) {
    const failure =
      err instanceof EmailSendError
        ? err
        : new EmailSendError(
            row.provider,
            'delivery_internal_error',
            (err as Error).message,
            'unknown',
            false,
          );
    const status = await finalizeDeliveryFailure(row, failure);
    if (!status) return 'unknown';
    if (status === 'failed' || status === 'unknown') {
      await reopenThreadAfterTerminal(row);
      await auditTransition(row, status, {
        provider: row.provider,
        code: failure.code,
        ...(failure.evidence ?? {}),
      });
    }
    await publishTransition(row, status);
    return status;
  }
}

export type InboxDeliveryRunnerResult = {
  claimed: number;
  sent: number;
  queued: number;
  failed: number;
  unknown: number;
  recoveredUnknown: number;
  queuedBacklog: number;
  oldestQueuedAgeSeconds: number | null;
};

async function backlogSnapshot(): Promise<{
  queuedBacklog: number;
  oldestQueuedAgeSeconds: number | null;
}> {
  const [row] = (await db.execute(sql`
    SELECT
      count(*)::int AS queued_backlog,
      CASE
        WHEN min(
          CASE
            WHEN attempt_count = 0 AND available_at > now() THEN NULL
            WHEN attempt_count = 0 THEN available_at
            ELSE accepted_at
          END
        ) IS NULL THEN NULL
        ELSE GREATEST(
          0,
          floor(
            extract(
              epoch FROM (
                now() - min(
                  CASE
                    WHEN attempt_count = 0 AND available_at > now() THEN NULL
                    WHEN attempt_count = 0 THEN available_at
                    ELSE accepted_at
                  END
                )
              )
            )
          )
        )::int
      END AS oldest_queued_age_seconds
      FROM inbox_outbound_deliveries
     WHERE status = 'queued'
  `)) as unknown as Array<{ queued_backlog: number; oldest_queued_age_seconds: number | null }>;
  return {
    queuedBacklog: Number(row?.queued_backlog ?? 0),
    oldestQueuedAgeSeconds:
      row?.oldest_queued_age_seconds == null ? null : Number(row.oldest_queued_age_seconds),
  };
}

async function runOnce(limit: number): Promise<InboxDeliveryRunnerResult> {
  const recoveredUnknown = (await recoverExpiredLeases()) + (await expireQueuedAmbiguousResend());
  const retiredFailed = await failRetiredV2Bindings();
  const result: InboxDeliveryRunnerResult = {
    claimed: 0,
    sent: 0,
    queued: 0,
    failed: retiredFailed,
    unknown: 0,
    recoveredUnknown,
    queuedBacklog: 0,
    oldestQueuedAgeSeconds: null,
  };
  for (let i = 0; i < limit; i++) {
    const [row] = await claimDue(1);
    if (!row) break;
    result.claimed += 1;
    const status = await deliverOne(row);
    result[status === 'sending' ? 'unknown' : status] += 1;
  }
  Object.assign(result, await backlogSnapshot());
  return result;
}

let activeRun: Promise<InboxDeliveryRunnerResult> | null = null;

export function runPendingInboxDeliveries(limit = CLAIM_LIMIT): Promise<InboxDeliveryRunnerResult> {
  if (process.env.INBOX_DELIVERY_RUNNER_ENABLED === '0') {
    return Promise.resolve({
      claimed: 0,
      sent: 0,
      queued: 0,
      failed: 0,
      unknown: 0,
      recoveredUnknown: 0,
      queuedBacklog: 0,
      oldestQueuedAgeSeconds: null,
    });
  }
  if (activeRun) return activeRun;
  activeRun = runOnce(limit).finally(() => {
    activeRun = null;
  });
  return activeRun;
}

export async function kickInboxDeliveryRunner(): Promise<void> {
  await runPendingInboxDeliveries();
}
