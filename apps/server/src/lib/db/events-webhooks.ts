// src/lib/db/events-webhooks.ts
// Domain module split out of lib/db/tenant.ts (TenantDB stays the facade).
// Method bodies moved verbatim; `ctx` carries what they used to read via
// `this`: orgId, the raw db handle, and the org-scoped exec/lock/assert
// helpers (implementations remain in tenant.ts, the sole raw-db module).

import type { TenantScope } from './internal';
import { eventDeliveries, notificationEndpoints, outboundEvents, sites } from '@/db/schema';
import { currentCiphertextKeyId } from '@/lib/crypto';
import { newEventUid } from '@/lib/events/ids';
import { and, eq, inArray, sql } from 'drizzle-orm';

// ── S8d events & webhooks (org-level product surface, design §8) ────────
// notification_endpoints / outbound_events / event_deliveries are org-scoped
// by their own org_id column (endpoints, events) or via the owning endpoint
// (deliveries). org_id on writes is stamped from the request context. The
// ciphertext (encrypted_config) may leave these verbs but plaintext secrets
// never do — projection is the route's job (events/endpoint-config.ts).

export async function listNotificationEndpoints(ctx: TenantScope) {
  return ctx.db
    .select()
    .from(notificationEndpoints)
    .where(
      and(
        eq(notificationEndpoints.orgId, ctx.orgId),
        inArray(notificationEndpoints.transport, ['webhook', 'lark', 'slack']),
      ),
    )
    .orderBy(notificationEndpoints.createdAt);
}

export async function getNotificationEndpoint(ctx: TenantScope, endpointUid: string) {
  const [row] = await ctx.db
    .select()
    .from(notificationEndpoints)
    .where(
      and(
        eq(notificationEndpoints.orgId, ctx.orgId),
        eq(notificationEndpoints.endpointUid, endpointUid),
        inArray(notificationEndpoints.transport, ['webhook', 'lark', 'slack']),
      ),
    );
  return row ?? null;
}

export async function createNotificationEndpoint(
  ctx: TenantScope,
  input: {
    endpointUid: string;
    transport: string;
    name: string;
    encryptedConfig: string;
    ciphertextKeyId?: string | null;
    credentialVersion?: number;
    enabledEvents: string[];
    siteFilter: number[] | null;
  },
) {
  const [row] = await ctx.db
    .insert(notificationEndpoints)
    .values({
      endpointUid: input.endpointUid,
      orgId: ctx.orgId,
      transport: input.transport,
      name: input.name,
      encryptedConfig: input.encryptedConfig,
      ciphertextKeyId: input.ciphertextKeyId ?? currentCiphertextKeyId(),
      credentialVersion: input.credentialVersion ?? 1,
      enabledEvents: input.enabledEvents,
      siteFilter: input.siteFilter,
    })
    .returning();
  return row;
}

export async function updateNotificationEndpoint(
  ctx: TenantScope,
  endpointUid: string,
  patch: Partial<{
    name: string;
    encryptedConfig: string;
    ciphertextKeyId?: string | null;
    /** Required when rewriting encryptedConfig from a prior read. */
    expectedCredentialVersion: number;
    enabledEvents: string[];
    siteFilter: number[] | null;
    status: string;
    consecutiveFailures: number;
  }>,
) {
  const { expectedCredentialVersion, ...dbPatch } = patch;
  const predicates = [
    eq(notificationEndpoints.orgId, ctx.orgId),
    eq(notificationEndpoints.endpointUid, endpointUid),
  ];
  if (expectedCredentialVersion !== undefined) {
    predicates.push(eq(notificationEndpoints.credentialVersion, expectedCredentialVersion));
  }
  const [row] = await ctx.db
    .update(notificationEndpoints)
    .set({
      ...dbPatch,
      ...(dbPatch.encryptedConfig !== undefined
        ? {
            ciphertextKeyId: dbPatch.ciphertextKeyId ?? currentCiphertextKeyId(),
            credentialVersion: sql`${notificationEndpoints.credentialVersion} + 1`,
          }
        : {}),
      updatedAt: new Date(),
    })
    .where(and(...predicates))
    .returning();
  return row ?? null;
}

export async function deleteNotificationEndpoint(ctx: TenantScope, endpointUid: string) {
  const [row] = await ctx.db
    .delete(notificationEndpoints)
    .where(
      and(
        eq(notificationEndpoints.orgId, ctx.orgId),
        eq(notificationEndpoints.endpointUid, endpointUid),
      ),
    )
    .returning({ id: notificationEndpoints.id });
  return row ?? null;
}

// Test ping (design §7): a real `ping` event + a single delivery row for
// exactly this endpoint (subscription matching deliberately bypassed — the
// test must exercise THE endpoint), so the runner delivers it for real.
export async function createTestPingDelivery(
  ctx: TenantScope,
  endpointUid: string,
): Promise<{ eventUid: string; deliveryId: number } | null> {
  const ep = await ctx.self.getNotificationEndpoint(endpointUid);
  if (!ep) return null;
  const [event] = await ctx.db
    .insert(outboundEvents)
    .values({
      eventUid: newEventUid(),
      orgId: ctx.orgId,
      siteId: null,
      eventType: 'ping',
      payloadJson: {
        reason: 'webhook_endpoint_test',
        endpoint_uid: ep.endpointUid,
        endpoint_name: ep.name,
      },
    })
    .returning({ id: outboundEvents.id, eventUid: outboundEvents.eventUid });
  const [delivery] = await ctx.db
    .insert(eventDeliveries)
    .values({ eventId: event.id, endpointId: ep.id, status: 'pending', nextAttemptAt: new Date() })
    .returning({ id: eventDeliveries.id });
  return { eventUid: event.eventUid, deliveryId: delivery.id };
}

export async function listOutboundEvents(
  ctx: TenantScope,
  opts: {
    type?: string;
    siteId?: number;
    since?: Date;
    beforeId?: number;
    limit: number;
  },
) {
  return ctx.exec(sql`
    SELECT id, event_uid, site_id, event_type, payload_json, created_at
    FROM outbound_events
    WHERE org_id = ${ctx.orgId}
    ${opts.type ? sql`AND event_type = ${opts.type}` : sql``}
    ${opts.siteId != null ? sql`AND site_id = ${opts.siteId}` : sql``}
    ${opts.since ? sql`AND created_at >= ${opts.since}` : sql``}
    ${opts.beforeId != null ? sql`AND id < ${opts.beforeId}` : sql``}
    ORDER BY id DESC
    LIMIT ${opts.limit}
  `);
}

export async function getOutboundEventByUid(ctx: TenantScope, eventUid: string) {
  const rows = await ctx.exec(sql`
    SELECT e.id, e.event_uid, e.site_id, e.event_type, e.payload_json, e.created_at,
           s.domain AS site_domain
    FROM outbound_events e
    LEFT JOIN sites s ON s.id = e.site_id
    WHERE e.org_id = ${ctx.orgId} AND e.event_uid = ${eventUid}
    LIMIT 1
  `);
  return (rows[0] as any) ?? null;
}

// Callers must have already asserted the event belongs to this org
// (getOutboundEventByUid) — deliveries hang off the event, so org
// containment is inherited from it.
export async function listDeliveriesForEvent(ctx: TenantScope, eventId: number) {
  return ctx.exec(sql`
    SELECT d.id, d.status, d.attempt_count, d.next_attempt_at, d.last_http_status,
           d.last_error, d.delivered_at, d.created_at,
           e.endpoint_uid, e.name AS endpoint_name, e.transport
    FROM event_deliveries d
    JOIN notification_endpoints e ON e.id = d.endpoint_id
    WHERE d.event_id = ${eventId}
    ORDER BY d.id ASC
  `);
}

// Per-endpoint delivery log (backs `arcops webhook deliveries` + the F3
// per-endpoint log screen). Callers assert the endpoint belongs to this org
// (getNotificationEndpoint) first; newest first, cursor = numeric row id.
export async function listDeliveriesForEndpoint(
  ctx: TenantScope,
  endpointId: number,
  opts: { status?: string; beforeId?: number; limit: number },
) {
  return ctx.exec(sql`
    SELECT d.id, d.status, d.attempt_count, d.next_attempt_at, d.last_http_status,
           d.last_error, d.delivered_at, d.created_at,
           e.event_uid
    FROM event_deliveries d
    JOIN outbound_events e ON e.id = d.event_id
    WHERE d.endpoint_id = ${endpointId}
    ${opts.status ? sql`AND d.status = ${opts.status}` : sql``}
    ${opts.beforeId != null ? sql`AND d.id < ${opts.beforeId}` : sql``}
    ORDER BY d.id DESC
    LIMIT ${opts.limit}
  `);
}

// ── inbox outbound deliveries (KEH-322) ─────────────────────────────────

export async function getInboxOutboundDelivery(
  ctx: TenantScope,
  siteId: number,
  deliveryUid: string,
) {
  await ctx.assertSiteInOrg(siteId);
  const rows = await ctx.exec(sql`
    SELECT delivery_uid, site_id, thread_id, message_id, provider, status,
           attempt_count, available_at, provider_message_id,
           provider_event_status, provider_event_at, provider_event_json,
           last_error_code, last_error, accepted_at, started_at, sent_at,
           failed_at, updated_at
      FROM inbox_outbound_deliveries
     WHERE org_id = ${ctx.orgId}
       AND site_id = ${siteId}
       AND delivery_uid = ${deliveryUid}
     LIMIT 1
  `);
  return rows[0] ?? null;
}

export async function retryInboxOutboundDelivery(
  ctx: TenantScope,
  siteId: number,
  deliveryUid: string,
  options: { allowUnknown?: boolean } = {},
) {
  await ctx.assertSiteInOrg(siteId);
  return ctx.db.transaction(async (tx) => {
    const [existing] = (await tx.execute(sql`
      SELECT id, delivery_uid, site_id, thread_id, message_id, provider, status,
             attempt_count, available_at, provider_message_id,
             provider_event_status, provider_event_at, provider_event_json,
             last_error_code, last_error, accepted_at, started_at, sent_at,
             failed_at, updated_at
        FROM inbox_outbound_deliveries
       WHERE org_id = ${ctx.orgId}
         AND site_id = ${siteId}
         AND delivery_uid = ${deliveryUid}
       FOR UPDATE
    `)) as unknown as any[];
    if (!existing) return null;
    const previousStatus = existing.status as string;
    const blockedCode = existing.last_error_code as string | null;
    const retryable =
      previousStatus === 'failed'
        ? blockedCode !== 'provider_binding_retired'
        : previousStatus === 'unknown' && options.allowUnknown === true;
    if (!retryable) return { delivery: existing, previousStatus, blockedCode };

    const [delivery] = (await tx.execute(sql`
      UPDATE inbox_outbound_deliveries
         SET status = 'queued',
             attempt_count = 0,
             available_at = now(),
             lease_token = NULL,
             lease_expires_at = NULL,
             provider_message_id = NULL,
             provider_event_status = NULL,
             provider_event_at = NULL,
             provider_event_json = NULL,
             last_error_code = NULL,
             last_error = NULL,
             started_at = NULL,
             sent_at = NULL,
             failed_at = NULL,
             updated_at = now()
       WHERE id = ${existing.id}
       RETURNING delivery_uid, site_id, thread_id, message_id, provider, status,
                 attempt_count, available_at, accepted_at, updated_at
    `)) as unknown as any[];
    await tx.execute(sql`
      UPDATE inbox_threads t
         SET status = 'waiting'
       WHERE t.id = ${delivery.thread_id}
         AND t.site_id = ${siteId}
         AND NOT EXISTS (
           SELECT 1 FROM inbox_messages newer
            WHERE newer.thread_id = t.id
              AND newer.id > ${delivery.message_id}
         )
    `);
    return { delivery, previousStatus, blockedCode: null };
  });
}

// Org boundary rides on the owning endpoint (cross-org => null => 404).
export async function getDeliveryForOrg(ctx: TenantScope, deliveryId: number) {
  const rows = await ctx.exec(sql`
    SELECT d.id, d.event_id, d.endpoint_id, d.status, d.attempt_count, d.next_attempt_at,
           d.last_http_status, d.last_error, d.delivered_at, d.created_at,
           e.endpoint_uid, e.name AS endpoint_name, e.transport
    FROM event_deliveries d
    JOIN notification_endpoints e ON e.id = d.endpoint_id AND e.org_id = ${ctx.orgId}
    WHERE d.id = ${deliveryId}
    LIMIT 1
  `);
  return (rows[0] as any) ?? null;
}
