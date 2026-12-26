// Durable async enqueue & worker loop for Layer-2 inbound email decisions
// (Gemini Decision 2). Runs out-of-band after inbound commit with monotonic
// message ordering, cloud-triage policy enforcement, pre-send secret/auth
// gating, and strict lease verification before any thread side effects.

import crypto from 'node:crypto';
import { and, desc, eq, isNull, lte, or, sql } from 'drizzle-orm';

import {
  inboxDrafts,
  inboxMessages,
  inboxThreadDecisions,
  inboxThreads,
  organization,
  siteAgentPolicies,
  siteProfiles,
  sites,
} from '@/db/schema';
import type { DBOrTx } from '@/db/types';
import { systemDb as db } from '@/lib/db/tenant';
import { publish } from './inbox-bus';
import {
  evaluateInboxDecision,
  extractSubstantiveBodyText,
  getInboxDecisionApiKey,
  getSensitiveInboundSkipReason,
  INBOX_DECISION_MODEL,
  INBOX_DECISION_RUBRIC_VERSION,
  isInboxDecisionConfigured,
  resolveDecisionAction,
  type DecisionAttachmentMeta,
  type DecisionRubricProfile,
} from './inbox-decision';
import { readInboxDecisionPolicy } from './inbox-decision-policy';
import { isProtectedInfrastructureSender } from './inbox-email-shield';
import {
  isCloudTriageDisabledByPolicy,
  isCloudTriageDisabledOnDb,
  isKnownSiteCustomerEmail,
  isSelfManagedLocalTriageDomain,
} from './inbox-local-triage';
import { retireInboxThreadInTx } from './inbox-thread-retire';

const LEASE_DURATION_MS = 60_000;
const MAX_ATTEMPTS = 3;
const RETRY_BACKOFF_MS = [15_000, 60_000, 300_000] as const;

export type ClaimedDecisionRow = {
  id: number;
  siteId: number;
  threadId: number;
  messageId: number;
  profile: DecisionRubricProfile;
  attemptCount: number;
  leaseToken: string;
};

function sanitizeErrorCode(err: unknown): string {
  const msg = err instanceof Error ? err.message : 'unknown_error';
  if (/^decision_api_(http_\d+|invalid_body|key_missing)$/.test(msg)) return msg;
  if (err instanceof Error && err.name === 'TimeoutError') return 'decision_api_timeout';
  if (err instanceof Error && err.name === 'AbortError') return 'decision_api_aborted';
  return 'decision_eval_failed';
}

function isNewerOrEqualMessage(
  incoming: { receivedAt: Date; id: number },
  existing: { receivedAt: Date; id: number },
): boolean {
  const inMs = incoming.receivedAt.getTime();
  const exMs = existing.receivedAt.getTime();
  if (inMs !== exMs) return inMs > exMs;
  return incoming.id > existing.id;
}

export async function maybeEnqueueInboxDecision(
  dbHandle: DBOrTx,
  input: { siteId: number; threadId: number; messageId: number; now?: Date },
  opts?: { apiKey?: string | null },
): Promise<{ enqueued: boolean; reason?: string }> {
  const hasKey =
    opts?.apiKey !== undefined ? Boolean(opts.apiKey?.trim()) : isInboxDecisionConfigured();
  if (!hasKey) {
    return { enqueued: false, reason: 'decision_api_key_missing' };
  }

  let cloudTriageDisabled = false;
  try {
    cloudTriageDisabled = await isCloudTriageDisabledOnDb(dbHandle, input.siteId);
  } catch {
    return { enqueued: false, reason: 'cloud_triage_check_failed' };
  }
  if (cloudTriageDisabled) {
    return { enqueued: false, reason: 'cloud_triage_disabled' };
  }

  const [policyRow] = await dbHandle
    .select({ rateLimitsJson: siteAgentPolicies.rateLimitsJson })
    .from(siteAgentPolicies)
    .where(eq(siteAgentPolicies.siteId, input.siteId))
    .limit(1);

  const policy = readInboxDecisionPolicy(policyRow?.rateLimitsJson ?? null);
  if (policy.profile === 'off') {
    return { enqueued: false, reason: 'decision_profile_off' };
  }

  const now = input.now ?? new Date();
  const txFn =
    typeof (dbHandle as { transaction?: unknown }).transaction === 'function'
      ? (fn: (tx: DBOrTx) => Promise<{ enqueued: boolean; reason?: string }>) =>
          (dbHandle as typeof db).transaction(fn)
      : (fn: (tx: DBOrTx) => Promise<{ enqueued: boolean; reason?: string }>) => fn(dbHandle);

  return txFn(async (tx) => {
    const [incomingMsg] = await tx
      .select({
        id: inboxMessages.id,
        direction: inboxMessages.direction,
        receivedAt: inboxMessages.receivedAt,
      })
      .from(inboxMessages)
      .where(
        and(
          eq(inboxMessages.id, input.messageId),
          eq(inboxMessages.threadId, input.threadId),
          eq(inboxMessages.siteId, input.siteId),
        ),
      )
      .limit(1);

    if (!incomingMsg || incomingMsg.direction !== 'inbound') {
      return { enqueued: false, reason: 'not_inbound_message' };
    }

    // Serialize per-thread enqueue ordering so an older message whose post-commit
    // work finished late cannot overwrite a newer pending or completed decision.
    await tx.execute(
      sql`SELECT id FROM inbox_threads WHERE id = ${input.threadId} AND site_id = ${input.siteId} FOR UPDATE`,
    );

    const [existing] = await tx
      .select({
        id: inboxThreadDecisions.id,
        messageId: inboxThreadDecisions.messageId,
      })
      .from(inboxThreadDecisions)
      .where(eq(inboxThreadDecisions.threadId, input.threadId))
      .for('update')
      .limit(1);

    if (existing) {
      const [existingMsg] = await tx
        .select({
          id: inboxMessages.id,
          receivedAt: inboxMessages.receivedAt,
        })
        .from(inboxMessages)
        .where(eq(inboxMessages.id, existing.messageId))
        .limit(1);

      if (existingMsg && !isNewerOrEqualMessage(incomingMsg, existingMsg)) {
        return { enqueued: false, reason: 'stale_message' };
      }

      await tx
        .update(inboxThreadDecisions)
        .set({
          messageId: input.messageId,
          status: 'pending',
          attemptCount: 0,
          availableAt: now,
          leaseToken: null,
          leaseExpiresAt: null,
          profile: policy.profile,
          rubricVersion: INBOX_DECISION_RUBRIC_VERSION,
          model: INBOX_DECISION_MODEL,
          intent: null,
          intentConfidence: null,
          qualityScore: null,
          severityScore: null,
          scoreConfidence: null,
          suppressProbability: null,
          signalsJson: null,
          actionTaken: null,
          inputTokens: null,
          latencyMs: null,
          evaluatedAt: null,
          lastError: null,
          updatedAt: now,
        })
        .where(eq(inboxThreadDecisions.id, existing.id));

      return { enqueued: true };
    }

    await tx
      .insert(inboxThreadDecisions)
      .values({
        siteId: input.siteId,
        threadId: input.threadId,
        messageId: input.messageId,
        status: 'pending',
        attemptCount: 0,
        availableAt: now,
        leaseToken: null,
        leaseExpiresAt: null,
        profile: policy.profile,
        rubricVersion: INBOX_DECISION_RUBRIC_VERSION,
        model: INBOX_DECISION_MODEL,
        lastError: null,
        updatedAt: now,
      })
      .onConflictDoNothing({ target: inboxThreadDecisions.threadId });

    return { enqueued: true };
  });
}

export async function claimPendingInboxDecisions(
  limit = 5,
  now: Date = new Date(),
): Promise<ClaimedDecisionRow[]> {
  const safeLimit = Math.max(1, Math.min(20, Math.floor(limit)));
  const leaseExpiresAt = new Date(now.getTime() + LEASE_DURATION_MS);

  return db.transaction(async (tx) => {
    const due = await tx
      .select({
        id: inboxThreadDecisions.id,
        siteId: inboxThreadDecisions.siteId,
        threadId: inboxThreadDecisions.threadId,
        messageId: inboxThreadDecisions.messageId,
        profile: inboxThreadDecisions.profile,
        attemptCount: inboxThreadDecisions.attemptCount,
      })
      .from(inboxThreadDecisions)
      .where(
        and(
          eq(inboxThreadDecisions.status, 'pending'),
          lte(inboxThreadDecisions.availableAt, now),
          or(
            isNull(inboxThreadDecisions.leaseExpiresAt),
            lte(inboxThreadDecisions.leaseExpiresAt, now),
          ),
        ),
      )
      .orderBy(inboxThreadDecisions.availableAt, inboxThreadDecisions.id)
      .limit(safeLimit)
      .for('update', { skipLocked: true });

    const claimed: ClaimedDecisionRow[] = [];
    for (const row of due) {
      const leaseToken = crypto.randomUUID();
      await tx
        .update(inboxThreadDecisions)
        .set({
          leaseToken,
          leaseExpiresAt,
          updatedAt: now,
        })
        .where(eq(inboxThreadDecisions.id, row.id));
      claimed.push({
        id: row.id,
        siteId: row.siteId,
        threadId: row.threadId,
        messageId: row.messageId,
        profile: row.profile as DecisionRubricProfile,
        attemptCount: row.attemptCount,
        leaseToken,
      });
    }
    return claimed;
  });
}

async function markSkipped(row: ClaimedDecisionRow, reason: string, now: Date): Promise<boolean> {
  const updated = await db
    .update(inboxThreadDecisions)
    .set({
      status: 'skipped',
      actionTaken: 'none',
      leaseToken: null,
      leaseExpiresAt: null,
      lastError: reason,
      evaluatedAt: now,
      updatedAt: now,
    })
    .where(
      and(
        eq(inboxThreadDecisions.id, row.id),
        eq(inboxThreadDecisions.leaseToken, row.leaseToken),
        eq(inboxThreadDecisions.messageId, row.messageId),
      ),
    )
    .returning({ id: inboxThreadDecisions.id });
  return updated.length > 0;
}

async function getUnreadCountForSite(siteId: number): Promise<number> {
  const [row] = await db
    .select({ count: sql<number>`COUNT(*)::int` })
    .from(inboxThreads)
    .where(
      and(
        eq(inboxThreads.siteId, siteId),
        eq(inboxThreads.unreadForOps, true),
        sql`${inboxThreads.status} NOT IN ('closed', 'spam')`,
      ),
    );
  return Number(row?.count ?? 0) || 0;
}

export async function processPendingInboxDecisions(opts?: {
  limit?: number;
  now?: Date;
  apiKey?: string | null;
  fetchImpl?: typeof fetch;
  isKnownCustomerCheck?: typeof isKnownSiteCustomerEmail;
}): Promise<{
  claimed: number;
  completed: number;
  suppressed: number;
  skipped: number;
  failed: number;
}> {
  const apiKey =
    opts?.apiKey !== undefined ? opts.apiKey?.trim() || null : getInboxDecisionApiKey();
  if (!apiKey) {
    return { claimed: 0, completed: 0, suppressed: 0, skipped: 0, failed: 0 };
  }

  const now = opts?.now ?? new Date();
  const rows = await claimPendingInboxDecisions(opts?.limit ?? 5, now);
  let completed = 0;
  let suppressed = 0;
  let skipped = 0;
  let failed = 0;

  for (const row of rows) {
    try {
      let cloudTriageDisabled = true;
      try {
        cloudTriageDisabled = await isCloudTriageDisabledOnDb(db, row.siteId);
      } catch {
        cloudTriageDisabled = true;
      }
      if (cloudTriageDisabled) {
        if (await markSkipped(row, 'cloud_triage_disabled', now)) skipped++;
        continue;
      }

      const [thread] = await db
        .select({
          id: inboxThreads.id,
          siteId: inboxThreads.siteId,
          channel: inboxThreads.channel,
          status: inboxThreads.status,
          classification: inboxThreads.classification,
        })
        .from(inboxThreads)
        .where(and(eq(inboxThreads.id, row.threadId), eq(inboxThreads.siteId, row.siteId)))
        .limit(1);

      if (!thread) {
        if (await markSkipped(row, 'thread_missing', now)) skipped++;
        continue;
      }
      if (thread.channel !== 'email') {
        if (await markSkipped(row, 'non_email_channel', now)) skipped++;
        continue;
      }
      if (thread.status === 'spam' || thread.status === 'closed') {
        if (await markSkipped(row, `thread_${thread.status}`, now)) skipped++;
        continue;
      }

      const [message] = await db
        .select({
          id: inboxMessages.id,
          direction: inboxMessages.direction,
          fromEmail: inboxMessages.fromEmail,
          toEmailsJson: inboxMessages.toEmailsJson,
          ccEmailsJson: inboxMessages.ccEmailsJson,
          subject: inboxMessages.subject,
          bodyText: inboxMessages.bodyText,
          bodyHtml: inboxMessages.bodyHtml,
          snippet: inboxMessages.snippet,
          attachmentsJson: inboxMessages.attachmentsJson,
          channelMetaJson: inboxMessages.channelMetaJson,
        })
        .from(inboxMessages)
        .where(and(eq(inboxMessages.id, row.messageId), eq(inboxMessages.threadId, row.threadId)))
        .limit(1);

      if (!message || message.direction !== 'inbound') {
        if (await markSkipped(row, 'not_inbound_message', now)) skipped++;
        continue;
      }

      const [siteRow] = await db
        .select({
          name: sites.name,
          domain: sites.domain,
          oneLiner: siteProfiles.oneLiner,
          enabledWorkflowsJson: siteAgentPolicies.enabledWorkflowsJson,
          rateLimitsJson: siteAgentPolicies.rateLimitsJson,
          orgMetadata: organization.metadata,
        })
        .from(sites)
        .leftJoin(siteProfiles, eq(siteProfiles.siteId, sites.id))
        .leftJoin(siteAgentPolicies, eq(siteAgentPolicies.siteId, sites.id))
        .leftJoin(organization, eq(organization.id, sites.orgId))
        .where(eq(sites.id, row.siteId))
        .limit(1);

      const preSendCloudTriageDisabled =
        !siteRow ||
        isSelfManagedLocalTriageDomain(siteRow.domain) ||
        isCloudTriageDisabledByPolicy({
          enabledWorkflowsJson: siteRow.enabledWorkflowsJson,
          rateLimitsJson: siteRow.rateLimitsJson,
          orgMetadata: siteRow.orgMetadata ?? null,
        });
      if (preSendCloudTriageDisabled) {
        if (await markSkipped(row, 'cloud_triage_disabled', now)) skipped++;
        continue;
      }

      const policy = readInboxDecisionPolicy(siteRow.rateLimitsJson ?? null);
      if (policy.profile === 'off') {
        if (await markSkipped(row, 'decision_profile_off', now)) skipped++;
        continue;
      }

      const emailShield =
        message.channelMetaJson &&
        typeof message.channelMetaJson === 'object' &&
        !Array.isArray(message.channelMetaJson)
          ? ((message.channelMetaJson as Record<string, unknown>).email_shield as
              | Record<string, unknown>
              | undefined)
          : undefined;
      const fromEmail = message.fromEmail ?? '';
      const shieldSignals = Array.isArray(emailShield?.signals) ? emailShield.signals : [];
      if (
        emailShield?.reason === 'transactional_verification_exempt' ||
        shieldSignals.includes('transactional_verification_exempt')
      ) {
        if (await markSkipped(row, 'transactional_verification_exempt', now)) skipped++;
        continue;
      }
      const isKnownCustomer = emailShield?.is_known_customer === true;
      const isProtectedSender =
        emailShield?.is_protected_sender === true ||
        isProtectedInfrastructureSender(fromEmail, siteRow?.domain ?? null);
      const isExistingActiveThread = shieldSignals.includes('existing_active_thread');

      const bodyExtract = extractSubstantiveBodyText({
        bodyText: message.bodyText,
        bodyHtml: message.bodyHtml,
        snippet: message.snippet,
        subject: message.subject,
      });

      const attachments = Array.isArray(message.attachmentsJson)
        ? (message.attachmentsJson as DecisionAttachmentMeta[])
        : [];

      const sensitiveSkip = getSensitiveInboundSkipReason({
        subject: message.subject,
        bodyText: bodyExtract.text,
        attachments,
        isProtectedSender,
      });
      if (sensitiveSkip) {
        if (await markSkipped(row, sensitiveSkip, now)) skipped++;
        continue;
      }

      const atIdx = fromEmail.lastIndexOf('@');
      const senderDomain = atIdx >= 0 ? fromEmail.slice(atIdx + 1).toLowerCase() : null;
      const toEmails = Array.isArray(message.toEmailsJson) ? message.toEmailsJson : [];
      const ccEmails = Array.isArray(message.ccEmailsJson) ? message.ccEmailsJson : [];
      const recipientCount = toEmails.length + ccEmails.length;

      const evaluation = await evaluateInboxDecision(
        {
          profile: policy.profile,
          siteName: siteRow?.name ?? null,
          siteDomain: siteRow?.domain ?? null,
          siteOneLiner: siteRow?.oneLiner ?? null,
          senderDomain,
          recipientCount,
          attachments,
          subject: message.subject,
          bodyText: bodyExtract.text,
        },
        { apiKey, fetchImpl: opts?.fetchImpl },
      );

      const evaluatedAt = new Date();
      let staleClaim = false;
      let policySkipped = false;
      let actuallySuppressed = false;

      // Re-verify known-customer membership outside the commit transaction so
      // a real Postgres statement error cannot abort the transaction and always
      // falls back cleanly to fail-closed score-only mode.
      const checkKnownCustomer = opts?.isKnownCustomerCheck ?? isKnownSiteCustomerEmail;
      let isKnownCustomerLive = isKnownCustomer;
      if (!isKnownCustomerLive && fromEmail) {
        try {
          isKnownCustomerLive = await checkKnownCustomer(db, row.siteId, fromEmail);
        } catch {
          isKnownCustomerLive = true;
        }
      }

      await db.transaction(async (tx) => {
        // Global canonical lock order across all inbox/policy writers:
        // site_agent_policies -> inbox_threads -> inbox_thread_decisions
        // (matches updateSiteInboxBlocklist: site_agent_policies -> inbox_threads
        // and maybeEnqueueInboxDecision: inbox_threads -> inbox_thread_decisions).
        const [livePolicyRow] = await tx
          .select({
            enabledWorkflowsJson: siteAgentPolicies.enabledWorkflowsJson,
            rateLimitsJson: siteAgentPolicies.rateLimitsJson,
          })
          .from(siteAgentPolicies)
          .where(eq(siteAgentPolicies.siteId, row.siteId))
          .limit(1)
          .for('update');
        const livePolicy = readInboxDecisionPolicy(livePolicyRow?.rateLimitsJson ?? null);

        const [liveSiteRow] = await tx
          .select({ domain: sites.domain, orgId: sites.orgId })
          .from(sites)
          .where(eq(sites.id, row.siteId))
          .limit(1);
        const liveOrgRow = liveSiteRow?.orgId
          ? (
              await tx
                .select({ metadata: organization.metadata })
                .from(organization)
                .where(eq(organization.id, liveSiteRow.orgId))
                .limit(1)
            )[0]
          : undefined;
        const cloudTriageDisabledLive =
          !liveSiteRow ||
          isSelfManagedLocalTriageDomain(liveSiteRow.domain) ||
          isCloudTriageDisabledByPolicy({
            enabledWorkflowsJson: livePolicyRow?.enabledWorkflowsJson,
            rateLimitsJson: livePolicyRow?.rateLimitsJson,
            orgMetadata: liveOrgRow?.metadata ?? null,
          });

        const [lockedThread] = await tx
          .select({
            status: inboxThreads.status,
            classificationReason: inboxThreads.classificationReason,
          })
          .from(inboxThreads)
          .where(and(eq(inboxThreads.id, row.threadId), eq(inboxThreads.siteId, row.siteId)))
          .for('update');

        // Lock and verify the claim BEFORE any thread retirement or side effect
        // so a superseded worker can never close a thread with a newer inquiry.
        const [lockedDecision] = await tx
          .select({
            id: inboxThreadDecisions.id,
            leaseToken: inboxThreadDecisions.leaseToken,
            messageId: inboxThreadDecisions.messageId,
            status: inboxThreadDecisions.status,
          })
          .from(inboxThreadDecisions)
          .where(eq(inboxThreadDecisions.id, row.id))
          .for('update');

        if (
          !lockedDecision ||
          lockedDecision.status !== 'pending' ||
          lockedDecision.leaseToken !== row.leaseToken ||
          lockedDecision.messageId !== row.messageId
        ) {
          staleClaim = true;
          return;
        }

        if (
          cloudTriageDisabledLive ||
          livePolicy.profile === 'off' ||
          livePolicy.profile !== evaluation.profile
        ) {
          await tx
            .update(inboxThreadDecisions)
            .set({
              status: 'skipped',
              actionTaken: 'none',
              leaseToken: null,
              leaseExpiresAt: null,
              lastError: cloudTriageDisabledLive
                ? 'cloud_triage_disabled'
                : livePolicy.profile === 'off'
                  ? 'decision_profile_off'
                  : 'decision_profile_changed',
              evaluatedAt,
              updatedAt: evaluatedAt,
            })
            .where(
              and(
                eq(inboxThreadDecisions.id, row.id),
                eq(inboxThreadDecisions.leaseToken, row.leaseToken),
                eq(inboxThreadDecisions.messageId, row.messageId),
              ),
            );
          policySkipped = true;
          return;
        }

        const [lockedOut] = await tx
          .select({ count: sql<number>`COUNT(*)::int` })
          .from(inboxMessages)
          .where(
            and(eq(inboxMessages.threadId, row.threadId), eq(inboxMessages.direction, 'outbound')),
          );
        const hasHumanOutboundReply = (Number(lockedOut?.count ?? 0) || 0) > 0;

        const [latestInbound] = await tx
          .select({ id: inboxMessages.id })
          .from(inboxMessages)
          .where(
            and(eq(inboxMessages.threadId, row.threadId), eq(inboxMessages.direction, 'inbound')),
          )
          .orderBy(desc(inboxMessages.receivedAt), desc(inboxMessages.id))
          .limit(1);
        const isLatestInbound = latestInbound?.id === row.messageId;

        const [unsentDraftRow] = await tx
          .select({ count: sql<number>`COUNT(*)::int` })
          .from(inboxDrafts)
          .where(
            and(
              eq(inboxDrafts.threadId, row.threadId),
              eq(inboxDrafts.siteId, row.siteId),
              isNull(inboxDrafts.sentAt),
            ),
          );
        const [inboundCountRow] = await tx
          .select({ count: sql<number>`COUNT(*)::int` })
          .from(inboxMessages)
          .where(
            and(
              eq(inboxMessages.threadId, row.threadId),
              eq(inboxMessages.siteId, row.siteId),
              eq(inboxMessages.direction, 'inbound'),
            ),
          );
        const isExistingActiveThreadLive =
          isExistingActiveThread || (Number(inboundCountRow?.count ?? 0) || 0) > 1;

        const hasUnsentDraft = (Number(unsentDraftRow?.count ?? 0) || 0) > 0;

        const resolved = resolveDecisionAction({
          policy: livePolicy,
          evaluation,
          isKnownCustomer: isKnownCustomerLive,
          isProtectedSender,
          isExistingActiveThread: isExistingActiveThreadLive,
          hasUnsentDraft,
          hasHumanOutboundReply,
          hasSubstantiveBody: bodyExtract.hasSubstantiveBody,
          isLatestInbound,
        });

        let finalAction = resolved.actionTaken;
        if (
          resolved.actionTaken === 'suppressed_noise' &&
          resolved.retireStatus &&
          resolved.retireClassification
        ) {
          const reopenedByOperator = lockedThread?.classificationReason === 'reopened_by_operator';
          const stillOpen =
            lockedThread && (lockedThread.status === 'open' || lockedThread.status === 'waiting');
          if (
            stillOpen &&
            !reopenedByOperator &&
            !isKnownCustomerLive &&
            !isExistingActiveThreadLive &&
            !hasUnsentDraft &&
            !hasHumanOutboundReply &&
            isLatestInbound &&
            livePolicy.profile === evaluation.profile &&
            livePolicy.autoSuppressNoise
          ) {
            await retireInboxThreadInTx(tx, {
              siteId: row.siteId,
              threadId: row.threadId,
              status: resolved.retireStatus,
              now: evaluatedAt,
              classification: resolved.retireClassification,
              classificationReason: `decision2:${evaluation.intent}`,
              lockThread: false,
            });
            actuallySuppressed = true;
          } else {
            finalAction = 'scored_only';
          }
        }

        await tx
          .update(inboxThreadDecisions)
          .set({
            status: 'completed',
            profile: evaluation.profile,
            rubricVersion: evaluation.rubricVersion,
            model: evaluation.model,
            intent: evaluation.intent,
            intentConfidence: evaluation.intentConfidence,
            qualityScore: evaluation.qualityScore,
            severityScore: evaluation.severityScore,
            scoreConfidence: evaluation.scoreConfidence,
            suppressProbability: evaluation.suppressProbability,
            signalsJson: evaluation.signals,
            actionTaken: finalAction,
            inputTokens: evaluation.inputTokens,
            latencyMs: evaluation.latencyMs,
            lastError: null,
            leaseToken: null,
            leaseExpiresAt: null,
            evaluatedAt,
            updatedAt: evaluatedAt,
          })
          .where(
            and(
              eq(inboxThreadDecisions.id, row.id),
              eq(inboxThreadDecisions.leaseToken, row.leaseToken),
              eq(inboxThreadDecisions.messageId, row.messageId),
            ),
          );
      });

      if (staleClaim || policySkipped) {
        skipped++;
        continue;
      }

      if (actuallySuppressed) suppressed++;
      completed++;

      publish(row.siteId, {
        type: 'thread_updated',
        siteId: row.siteId,
        threadId: row.threadId,
        unreadCount: await getUnreadCountForSite(row.siteId),
      });
    } catch (err) {
      failed++;
      const nextAttempts = row.attemptCount + 1;
      const errCode = sanitizeErrorCode(err);
      const isTerminal = nextAttempts >= MAX_ATTEMPTS;
      const backoffMs = RETRY_BACKOFF_MS[Math.min(nextAttempts - 1, RETRY_BACKOFF_MS.length - 1)];

      await db
        .update(inboxThreadDecisions)
        .set({
          status: isTerminal ? 'failed' : 'pending',
          attemptCount: nextAttempts,
          availableAt: isTerminal ? now : new Date(now.getTime() + backoffMs),
          leaseToken: null,
          leaseExpiresAt: null,
          lastError: errCode,
          updatedAt: new Date(),
        })
        .where(
          and(
            eq(inboxThreadDecisions.id, row.id),
            eq(inboxThreadDecisions.leaseToken, row.leaseToken),
            eq(inboxThreadDecisions.messageId, row.messageId),
          ),
        );
    }
  }

  return { claimed: rows.length, completed, suppressed, skipped, failed };
}
