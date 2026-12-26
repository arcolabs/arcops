import { and, eq, isNull, lt, or, sql } from 'drizzle-orm';

import { inboxMessages, inboxOutboundDeliveries, inboxThreads } from '@/db/schema';
import { systemDb } from '@/lib/db/tenant';
import { publish } from '@/lib/inbox-bus';
import { verifySvixSignature } from '@/lib/integrations/email/resend';
import { VerifyError } from '@/lib/integrations/types';
import type { PreviousEmailWebhookSecret } from './contracts';

const RESEND_TERMINAL_EVENTS: ReadonlyMap<
  string,
  'delivered' | 'bounced' | 'failed' | 'complained'
> = new Map([
  ['email.delivered', 'delivered'],
  ['email.bounced', 'bounced'],
  ['email.failed', 'failed'],
  ['email.complained', 'complained'],
  ['email.suppressed', 'failed'],
] as const);

function terminalStatusRank(status: string): number {
  return status === 'delivered' ? 1 : 2;
}

export type ResendWebhookEnvelope = {
  type?: string;
  created_at?: string;
  data?: {
    email_id?: string;
    created_at?: string;
    from?: string;
    to?: string[];
    cc?: string[];
    bcc?: string[];
    subject?: string;
    tags?: Record<string, string>;
  };
};

function boundedString(value: unknown, maxLength: number): string | undefined {
  return typeof value === 'string' && value.length > 0 && value.length <= maxLength
    ? value
    : undefined;
}

function stringList(value: unknown): string[] | undefined {
  if (!Array.isArray(value) || value.length > 100) return undefined;
  const strings = value
    .map((item) => boundedString(item, 320))
    .filter((item): item is string => Boolean(item));
  return strings.length === value.length ? strings : undefined;
}

function stringTags(value: unknown): Record<string, string> | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const entries = Object.entries(value);
  if (entries.length > 50) return undefined;
  const tags: Record<string, string> = {};
  for (const [key, rawValue] of entries) {
    const safeKey = boundedString(key, 100);
    const safeValue = boundedString(rawValue, 500);
    if (!safeKey || !safeValue) return undefined;
    tags[safeKey] = safeValue;
  }
  return tags;
}

export function verifyResendWebhookSignature(
  rawBody: string,
  headers: Record<string, string>,
  currentSecret: string,
  previousSecrets: PreviousEmailWebhookSecret[] = [],
  nowMs = Date.now(),
): 'current' | 'previous' {
  try {
    verifySvixSignature(rawBody, headers, currentSecret, Math.floor(nowMs / 1_000));
    return 'current';
  } catch (error) {
    if (!(error instanceof VerifyError)) throw error;
  }
  for (const previous of previousSecrets) {
    if (Date.parse(previous.expiresAt) <= nowMs) continue;
    try {
      verifySvixSignature(rawBody, headers, previous.signingSecret, Math.floor(nowMs / 1_000));
      return 'previous';
    } catch (error) {
      if (!(error instanceof VerifyError)) throw error;
    }
  }
  throw new VerifyError('svix signature mismatch');
}

export function parseResendWebhookEnvelope(rawBody: Buffer): ResendWebhookEnvelope {
  try {
    const parsed = JSON.parse(rawBody.toString('utf8')) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const record = parsed as Record<string, unknown>;
    const rawData = record.data;
    const dataRecord =
      rawData && typeof rawData === 'object' && !Array.isArray(rawData)
        ? (rawData as Record<string, unknown>)
        : null;
    return {
      type: boundedString(record.type, 100),
      created_at: boundedString(record.created_at, 100),
      ...(dataRecord
        ? {
            data: {
              email_id: boundedString(dataRecord.email_id, 200),
              created_at: boundedString(dataRecord.created_at, 100),
              from: boundedString(dataRecord.from, 1_000),
              to: stringList(dataRecord.to),
              cc: stringList(dataRecord.cc),
              bcc: stringList(dataRecord.bcc),
              subject: boundedString(dataRecord.subject, 2_000),
              tags: stringTags(dataRecord.tags),
            },
          }
        : {}),
    };
  } catch {
    return {};
  }
}

export async function recordResendDeliveryEvent(
  orgId: string,
  payload: ResendWebhookEnvelope,
  options: { eventId?: string } = {},
): Promise<{ matched: number; status: string | null }> {
  const status = payload.type ? RESEND_TERMINAL_EVENTS.get(payload.type) : undefined;
  const rawProviderMessageId = payload.data?.email_id;
  const providerMessageId = boundedString(rawProviderMessageId, 200) ? rawProviderMessageId : null;
  if (!status || !providerMessageId) return { matched: 0, status: null };
  const taggedDeliveryUid = payload.data?.tags?.arcops_delivery;
  const deliveryUid =
    typeof taggedDeliveryUid === 'string' && /^idl_[A-Za-z0-9_-]{1,200}$/.test(taggedDeliveryUid)
      ? taggedDeliveryUid
      : null;
  const rawEventAtCandidate = payload.created_at ?? payload.data?.created_at;
  const rawEventAt = boundedString(rawEventAtCandidate, 100) ? rawEventAtCandidate : null;
  if (!rawEventAt || Number.isNaN(Date.parse(rawEventAt))) {
    return { matched: 0, status };
  }
  const providerEventAt = new Date(rawEventAt);
  const eventId = boundedString(options.eventId, 200) ? options.eventId : undefined;
  const rows = await systemDb.transaction(async (tx) => {
    const updated = await tx
      .update(inboxOutboundDeliveries)
      .set({
        status: sql`CASE
          WHEN ${inboxOutboundDeliveries.status} = 'unknown' THEN 'sent'
          ELSE ${inboxOutboundDeliveries.status}
        END`,
        providerEventStatus: status,
        providerMessageId,
        providerEventAt,
        providerEventJson: {
          ...(eventId ? { event_id: eventId } : {}),
          type: payload.type,
          to_count: payload.data?.to?.length ?? 0,
          has_subject: Boolean(payload.data?.subject),
        },
        sentAt: sql`CASE
          WHEN ${inboxOutboundDeliveries.status} = 'unknown'
            THEN COALESCE(
              ${inboxOutboundDeliveries.sentAt},
              ${sql.param(providerEventAt, inboxOutboundDeliveries.sentAt)}
            )
          ELSE ${inboxOutboundDeliveries.sentAt}
        END`,
        failedAt: sql`CASE
          WHEN ${inboxOutboundDeliveries.status} = 'unknown' THEN NULL
          ELSE ${inboxOutboundDeliveries.failedAt}
        END`,
        lastErrorCode: sql`CASE
          WHEN ${inboxOutboundDeliveries.status} = 'unknown' THEN NULL
          ELSE ${inboxOutboundDeliveries.lastErrorCode}
        END`,
        lastError: sql`CASE
          WHEN ${inboxOutboundDeliveries.status} = 'unknown' THEN NULL
          ELSE ${inboxOutboundDeliveries.lastError}
        END`,
        updatedAt: new Date(),
      })
      .where(
        and(
          eq(inboxOutboundDeliveries.orgId, orgId),
          eq(inboxOutboundDeliveries.provider, 'resend'),
          deliveryUid
            ? eq(inboxOutboundDeliveries.deliveryUid, deliveryUid)
            : eq(inboxOutboundDeliveries.providerMessageId, providerMessageId),
          or(
            isNull(inboxOutboundDeliveries.providerMessageId),
            eq(inboxOutboundDeliveries.providerMessageId, providerMessageId),
          ),
          eventId
            ? or(
                isNull(inboxOutboundDeliveries.providerEventJson),
                sql`COALESCE(${inboxOutboundDeliveries.providerEventJson}->>'event_id', '') <> ${eventId}`,
              )
            : undefined,
          or(
            isNull(inboxOutboundDeliveries.providerEventAt),
            lt(inboxOutboundDeliveries.providerEventAt, providerEventAt),
            and(
              eq(inboxOutboundDeliveries.providerEventAt, providerEventAt),
              sql`CASE ${inboxOutboundDeliveries.providerEventStatus}
              WHEN 'delivered' THEN 1
              WHEN 'bounced' THEN 2
              WHEN 'failed' THEN 2
              WHEN 'complained' THEN 2
              ELSE 0
            END < ${terminalStatusRank(status)}`,
            ),
          ),
        ),
      )
      .returning({
        id: inboxOutboundDeliveries.id,
        siteId: inboxOutboundDeliveries.siteId,
        threadId: inboxOutboundDeliveries.threadId,
        messageId: inboxOutboundDeliveries.messageId,
        deliveryStatus: inboxOutboundDeliveries.status,
      });
    if (status !== 'delivered') {
      for (const row of updated) {
        await tx
          .update(inboxThreads)
          .set({ status: 'open', unreadForOps: true })
          .where(
            and(
              eq(inboxThreads.id, row.threadId),
              eq(inboxThreads.siteId, row.siteId),
              eq(inboxThreads.status, 'waiting'),
              sql`NOT EXISTS (
              SELECT 1
              FROM ${inboxMessages} newer
              WHERE newer.thread_id = ${inboxThreads.id}
                AND newer.id > ${row.messageId}
            )`,
            ),
          );
      }
    }
    return updated;
  });
  for (const row of rows) {
    const [count] = await systemDb
      .select({ value: sql<number>`count(*)::int` })
      .from(inboxThreads)
      .where(
        and(
          eq(inboxThreads.siteId, row.siteId),
          eq(inboxThreads.unreadForOps, true),
          sql`${inboxThreads.status} <> 'closed'`,
        ),
      );
    publish(row.siteId, {
      type: 'delivery_updated',
      siteId: row.siteId,
      threadId: row.threadId,
      messageId: row.messageId,
      status: row.deliveryStatus as 'queued' | 'sending' | 'sent' | 'failed' | 'unknown',
      unreadCount: Number(count?.value ?? 0),
    });
  }
  return { matched: rows.length, status };
}
