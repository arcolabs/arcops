import { createFileRoute } from '@tanstack/react-router';
import { allMethods } from '@/server/next-shim';

import { withAuthOrToken } from '@/lib/withAuthOrToken';
import { db } from '@/lib/db';
import { withTenant } from '@/lib/db/tenant';
import { sites, inboxThreads, inboxDrafts, inboxMessages, telegramBots } from '@/db/schema';
import { eq, and, isNull, desc, ne, sql } from 'drizzle-orm';
import { logAudit } from '@/lib/audit';
import { ApiError, sendApiError, withApiErrorBoundary } from '@/lib/api-error';
import { resolveHumanApproverEmail } from '@/lib/inbox-decision-policy';
import {
  checkInboxOutboundSafety,
  type InboxChannel,
  type InboxVisibility,
} from '@/lib/inbox-safety';
import { supersedeUnapprovedAgentDraftsInTx } from '@/lib/agent-jobs';
import { resolveTelegramThreadSafetyContext } from '@/lib/telegram/safety-context';
import {
  assertAttachmentLimits,
  firstFormField,
  parseInboxMultipart,
  type ParsedAttachment,
} from '@/lib/inbox-multipart';
import {
  defaultArcopsMailboxAddress,
  formatMikaDraftEnvelope,
  parseMikaDraftBody,
  sendReply,
} from '@/lib/inbox';
import {
  isCloudTriageDisabledOnDb,
  isSelfManagedLocalTriageDomain,
} from '@/lib/inbox-local-triage';
import { isSelfHosted } from '@/lib/features/contracts';
import { assertWorkspaceCapability } from '@/lib/platform-billing/service';
import { resolveEmailSendIntegration } from '@/lib/integrations/email/resolve';

export const handler = withApiErrorBoundary(
  async function handler(req, res) {
    const siteId = Number(req.query.id);
    const threadId = Number(req.query.threadId);
    if (!Number.isFinite(siteId) || !Number.isFinite(threadId)) {
      return sendApiError(
        res,
        new ApiError({
          code: 'invalid_ids',
          httpStatus: 400,
          message: 'Invalid site or thread id.',
        }),
      );
    }
    let orgId: string | undefined;
    await withTenant(req, res, async (tdb) => {
      await tdb.assertSiteInOrg(siteId);
      orgId = tdb.orgId;
    });
    if (!orgId) return;

    const [site] = await db
      .select({
        id: sites.id,
        orgId: sites.orgId,
        name: sites.name,
        domain: sites.domain,
        cfEmailAccountId: sites.cfEmailAccountId,
        cfEmailTokenEncrypted: sites.cfEmailTokenEncrypted,
      })
      .from(sites)
      .where(and(eq(sites.id, siteId), eq(sites.orgId, orgId)));
    if (!site)
      return sendApiError(
        res,
        new ApiError({ code: 'site_not_found', httpStatus: 404, message: 'Site not found.' }),
      );
    const [thread] = await db
      .select({
        id: inboxThreads.id,
        channel: inboxThreads.channel,
        visibility: inboxThreads.visibility,
        tgBotId: inboxThreads.tgBotId,
        tgUsername: inboxThreads.tgUsername,
        subject: inboxThreads.subject,
        participantEmailsJson: inboxThreads.participantEmailsJson,
      })
      .from(inboxThreads)
      .where(and(eq(inboxThreads.id, threadId), eq(inboxThreads.siteId, siteId)));
    if (!thread)
      return sendApiError(
        res,
        new ApiError({
          code: 'thread_not_found',
          httpStatus: 404,
          message: 'Inbox thread not found.',
        }),
      );

    if (req.method === 'GET') {
      const drafts = await db
        .select()
        .from(inboxDrafts)
        .where(and(eq(inboxDrafts.threadId, threadId), isNull(inboxDrafts.sentAt)))
        .orderBy(desc(inboxDrafts.createdAt));
      return res.status(200).json({ drafts });
    }
    if (req.method === 'POST') {
      const contentType = String(req.headers?.['content-type'] ?? '');
      let postBody: Record<string, unknown>;
      let parsedAttachments: ParsedAttachment[] = [];
      if (contentType.includes('multipart/form-data')) {
        try {
          const parsed = await parseInboxMultipart(req);
          assertAttachmentLimits(parsed.attachments);
          parsedAttachments = parsed.attachments;
          postBody = {
            action: firstFormField(parsed.fields.action) || undefined,
            ...(parsed.fields.draftId !== undefined
              ? { draftId: firstFormField(parsed.fields.draftId) }
              : {}),
            body_text: firstFormField(parsed.fields.body_text),
            bodyHtml: firstFormField(parsed.fields.bodyHtml) || undefined,
            instruction: firstFormField(parsed.fields.instruction),
            current_body: firstFormField(parsed.fields.current_body),
            investigation_summary:
              parsed.fields.investigation_summary !== undefined
                ? firstFormField(parsed.fields.investigation_summary)
                : undefined,
          };
        } catch (err) {
          if (err instanceof ApiError) return sendApiError(res, err);
          return sendApiError(
            res,
            new ApiError({
              code: 'parse_failed',
              httpStatus: 400,
              message: 'Could not parse request body.',
              detail: { error: (err as Error).message },
            }),
          );
        }
      } else {
        postBody = (req.body ?? {}) as Record<string, unknown>;
      }

      if (parsedAttachments.length > 0 && postBody?.action !== 'approve') {
        return sendApiError(
          res,
          new ApiError({
            code: 'attachments_not_supported',
            httpStatus: 422,
            message: 'Attachments are only supported when approving and sending a draft.',
          }),
        );
      }

      if (postBody?.action === 'approve') {
        const operatorEmail = resolveHumanApproverEmail(req);
        if (!operatorEmail) {
          return sendApiError(
            res,
            new ApiError({
              code: 'human_approval_required',
              httpStatus: 403,
              message:
                'Draft approval requires an authenticated human browser session; API keys cannot approve drafts.',
            }),
          );
        }
        let requestedDraftId: number | null = null;
        if (postBody?.draftId !== undefined) {
          const parsedDraftId =
            typeof postBody.draftId === 'number'
              ? postBody.draftId
              : typeof postBody.draftId === 'string' && /^[1-9]\d*$/.test(postBody.draftId.trim())
                ? Number(postBody.draftId.trim())
                : Number.NaN;
          if (!Number.isSafeInteger(parsedDraftId) || parsedDraftId <= 0) {
            return sendApiError(
              res,
              new ApiError({
                code: 'invalid_draft_id',
                httpStatus: 400,
                message: 'draftId must be a positive integer.',
              }),
            );
          }
          requestedDraftId = parsedDraftId;
        }
        const draftColumns = {
          id: inboxDrafts.id,
          bodyText: inboxDrafts.bodyText,
          bodyHtml: inboxDrafts.bodyHtml,
          approvalStatus: inboxDrafts.approvalStatus,
        };
        const [draft] =
          requestedDraftId !== null
            ? await db
                .select(draftColumns)
                .from(inboxDrafts)
                .where(
                  and(
                    eq(inboxDrafts.id, requestedDraftId),
                    eq(inboxDrafts.threadId, threadId),
                    isNull(inboxDrafts.sentAt),
                  ),
                )
            : await db
                .select(draftColumns)
                .from(inboxDrafts)
                .where(
                  and(
                    eq(inboxDrafts.threadId, threadId),
                    isNull(inboxDrafts.sentAt),
                    ne(inboxDrafts.approvalStatus, 'rejected'),
                  ),
                )
                .orderBy(desc(inboxDrafts.createdAt), desc(inboxDrafts.id))
                .limit(1);
        if (!draft)
          return sendApiError(
            res,
            new ApiError({
              code: 'no_unsent_draft',
              httpStatus: 409,
              message: 'No unsent draft is available to approve.',
            }),
          );
        if (draft.approvalStatus === 'rejected') {
          return sendApiError(
            res,
            new ApiError({
              code: 'draft_rejected',
              httpStatus: 409,
              message: 'This draft was rejected or superseded and cannot be approved.',
            }),
          );
        }
        const storedPlainBody = parseMikaDraftBody(draft.bodyText).bodyText;
        const customReplyText =
          typeof postBody?.body_text === 'string' ? postBody.body_text.trim() : '';
        const replyText = customReplyText || storedPlainBody;
        // Only include the stored HTML part when the operator has not overridden
        // the draft text inline; otherwise recipients would see stale HTML.
        const effectiveBodyHtml =
          draft.bodyHtml && (!customReplyText || customReplyText === storedPlainBody)
            ? draft.bodyHtml
            : undefined;
        if (!replyText) {
          return sendApiError(
            res,
            new ApiError({
              code: 'body_text_required',
              httpStatus: 422,
              message: 'Reply text is required.',
            }),
          );
        }
        const tgSafetyCtx =
          thread.channel === 'telegram'
            ? await resolveTelegramThreadSafetyContext(db, {
                siteId,
                threadId,
                tgBotId: thread.tgBotId ?? null,
                tgUsername: thread.tgUsername ?? null,
              })
            : null;
        const safety = checkInboxOutboundSafety({
          body: replyText,
          channel: (thread.channel as InboxChannel) ?? 'email',
          visibility: (thread.visibility as InboxVisibility) ?? 'private',
          siteDomain: site.domain,
          tgUsername: thread.tgUsername,
          allowedTgHandles: tgSafetyCtx?.allowedTgHandles,
          forbiddenTerms: tgSafetyCtx?.forbiddenTerms,
        });
        if (!safety.ok) {
          return sendApiError(
            res,
            new ApiError({
              code: 'outbound_safety_blocked',
              httpStatus: 422,
              message: 'Draft approval blocked by outbound safety checks.',
              detail: { safety_flags: safety.safetyFlags, details: safety.details },
            }),
          );
        }

        const platformResendConfigured =
          !site.cfEmailAccountId &&
          !site.cfEmailTokenEncrypted &&
          process.env.EMAIL_INTEGRATION_V2_ENABLED !== '0' &&
          Boolean(process.env.RESEND_API_KEY?.trim());
        const sendChannelConfigured =
          thread.channel === 'telegram' ||
          thread.channel === 'discord' ||
          thread.channel === 'web_widget' ||
          Boolean(await resolveEmailSendIntegration(siteId)) ||
          Boolean(site.cfEmailAccountId && site.cfEmailTokenEncrypted) ||
          platformResendConfigured;
        const deliveryOrgId = orgId || site.orgId;
        if (deliveryOrgId && !isSelfHosted()) {
          const cap = await assertWorkspaceCapability(deliveryOrgId, 'outbound_email_send');
          if (!cap.allowed) {
            return sendApiError(
              res,
              new ApiError({
                code: cap.code,
                httpStatus: cap.httpStatus,
                message: cap.message,
              }),
            );
          }
        }
        let messageId: number;
        if (sendChannelConfigured && deliveryOrgId) {
          // Always use the durable, idempotent outbound-delivery path when a
          // sending provider is configured: sendReply atomically claims
          // claimDraftId, inserts the outbound message, and enqueues the
          // delivery row in one transaction so a retry never duplicates an email.
          try {
            const sent = await sendReply(siteId, threadId, {
              body: replyText,
              ...(effectiveBodyHtml ? { bodyHtml: effectiveBodyHtml } : {}),
              attachments: parsedAttachments.length > 0 ? parsedAttachments : undefined,
              operatorEmail,
              deliveryOrgId,
              deliveryDedupeKey: `mika_approve_draft:${draft.id}`,
              claimDraftId: draft.id,
            });
            messageId = sent.messageId;
          } catch (err) {
            if (err instanceof ApiError) {
              return sendApiError(res, err);
            }
            const code = err instanceof Error ? err.message : '';
            if (code === 'draft_superseded') {
              return sendApiError(
                res,
                new ApiError({
                  code: 'draft_superseded',
                  httpStatus: 409,
                  message:
                    'A newer draft exists for this thread. Review and send the latest draft.',
                }),
              );
            }
            if (code === 'draft_rejected') {
              return sendApiError(
                res,
                new ApiError({
                  code: 'draft_rejected',
                  httpStatus: 409,
                  message: 'This draft was rejected or superseded and cannot be approved.',
                }),
              );
            }
            if (code === 'draft_already_sent') {
              return sendApiError(
                res,
                new ApiError({
                  code: 'draft_already_sent',
                  httpStatus: 409,
                  message: 'This draft was already sent.',
                }),
              );
            }
            if (code === 'payload_too_large') {
              return sendApiError(
                res,
                new ApiError({
                  code: 'payload_too_large',
                  httpStatus: 413,
                  message:
                    'Email and attachments exceed the provider size limit (5 MB encoded for Cloudflare Email).',
                }),
              );
            }
            return sendApiError(
              res,
              new ApiError({
                code: 'send_failed',
                httpStatus: 502,
                message: 'The reply could not be delivered. Try again.',
              }),
            );
          }
          await db
            .update(inboxMessages)
            .set({ fromName: 'Mika' })
            .where(eq(inboxMessages.id, messageId))
            .catch(() => undefined);
          void import('@/lib/inbox-delivery-runner')
            .then(({ kickInboxDeliveryRunner }) => kickInboxDeliveryRunner())
            .catch((err) => console.error('[Inbox Delivery] kick failed:', err));
        } else {
          if (parsedAttachments.length > 0) {
            return sendApiError(
              res,
              new ApiError({
                code: 'attachments_require_send_channel',
                httpStatus: 422,
                message: 'An active email sending channel is required to send attachments.',
              }),
            );
          }
          // No sending provider is configured for this site (local dev or the
          // default mailbox before setup): claim the draft and record the
          // approved reply in one transaction so a retry cannot duplicate it.
          const participants = Array.isArray(thread.participantEmailsJson)
            ? (thread.participantEmailsJson as string[])
            : [];
          const fromAddr = defaultArcopsMailboxAddress(site.domain, site.id);
          const toList = participants.filter(
            (e) =>
              typeof e === 'string' &&
              !e.toLowerCase().endsWith(`@${site.domain.toLowerCase()}`) &&
              !e.toLowerCase().endsWith('@arcops.cc'),
          );
          const now = new Date();
          const recordedOutcome = await db.transaction(async (tx) => {
            await tx.execute(sql`SELECT id FROM inbox_threads WHERE id = ${threadId} FOR UPDATE`);
            const [latestUnsent] = await tx
              .select({ id: inboxDrafts.id })
              .from(inboxDrafts)
              .where(
                and(
                  eq(inboxDrafts.siteId, siteId),
                  eq(inboxDrafts.threadId, threadId),
                  isNull(inboxDrafts.sentAt),
                  ne(inboxDrafts.approvalStatus, 'rejected'),
                ),
              )
              .orderBy(desc(inboxDrafts.createdAt), desc(inboxDrafts.id))
              .limit(1);
            if (latestUnsent && latestUnsent.id !== draft.id) {
              return { kind: 'superseded' as const };
            }
            const [claimed] = await tx
              .update(inboxDrafts)
              .set({
                sentAt: now,
                approvalStatus: 'sent',
                approvedByEmail: operatorEmail,
                approvedAt: now,
                safetyFlagsJson: safety.safetyFlags,
              })
              .where(
                and(
                  eq(inboxDrafts.id, draft.id),
                  isNull(inboxDrafts.sentAt),
                  ne(inboxDrafts.approvalStatus, 'rejected'),
                ),
              )
              .returning({ id: inboxDrafts.id });
            if (!claimed) return { kind: 'already_sent' as const };
            await tx
              .update(inboxDrafts)
              .set({ sentAt: now, approvalStatus: 'sent' })
              .where(
                and(
                  eq(inboxDrafts.threadId, threadId),
                  isNull(inboxDrafts.sentAt),
                  ne(inboxDrafts.approvalStatus, 'rejected'),
                ),
              );
            const [inserted] = await tx
              .insert(inboxMessages)
              .values({
                threadId,
                siteId,
                externalId: null,
                direction: 'outbound',
                fromEmail: fromAddr,
                fromName: 'Mika',
                toEmailsJson: toList.length > 0 ? toList : participants.slice(0, 1),
                ccEmailsJson: [],
                subject: thread.subject ? `Re: ${thread.subject.replace(/^re:\s*/i, '')}` : 'Re:',
                snippet: replyText.slice(0, 200),
                bodyText: replyText,
                bodyHtml: effectiveBodyHtml ?? null,
                receivedAt: now,
                sentByEmail: operatorEmail,
                createdAt: now,
              })
              .returning({ id: inboxMessages.id });
            await tx
              .update(inboxThreads)
              .set({
                status: 'waiting',
                unreadForOps: false,
                lastMessageAt: now,
              })
              .where(eq(inboxThreads.id, threadId));
            return { kind: 'ok' as const, id: inserted.id };
          });
          if (recordedOutcome.kind === 'superseded') {
            return sendApiError(
              res,
              new ApiError({
                code: 'draft_superseded',
                httpStatus: 409,
                message: 'A newer draft exists for this thread. Review and send the latest draft.',
              }),
            );
          }
          if (recordedOutcome.kind === 'already_sent') {
            return sendApiError(
              res,
              new ApiError({
                code: 'draft_already_sent',
                httpStatus: 409,
                message: 'This draft was already sent.',
              }),
            );
          }
          messageId = recordedOutcome.id;
        }
        return res.status(200).json({ ok: true, messageId });
      }
      if (postBody?.action === 'revise') {
        if (
          isSelfManagedLocalTriageDomain(site.domain) ||
          (await isCloudTriageDisabledOnDb(db, siteId, {
            domain: site.domain,
            orgId: site.orgId,
          }))
        ) {
          return sendApiError(
            res,
            new ApiError({
              code: 'local_triage_managed',
              httpStatus: 409,
              message:
                'This site is managed by local Nous triage; cloud Mika draft revision is disabled.',
            }),
          );
        }
        return sendApiError(
          res,
          new ApiError({
            code: 'cloud_triage_retired',
            httpStatus: 410,
            message: 'Cloud Mika draft revision has been retired.',
          }),
        );
      }
      const body = (postBody?.body_text ?? '').toString();
      if (!body.trim())
        return sendApiError(
          res,
          new ApiError({
            code: 'body_text_required',
            httpStatus: 422,
            message: 'body_text is required.',
          }),
        );
      if (body.length > 50_000)
        return sendApiError(
          res,
          new ApiError({
            code: 'body_text_too_large',
            httpStatus: 422,
            message: 'body_text exceeds the 50KB cap.',
          }),
        );
      // KEH-276: optional pre-rendered HTML part, same wire contract as the
      // reply/send routes (camelCase `bodyHtml`, whitespace-only = absent).
      // Stored alongside body_text; draft send passes it to sendReply so the
      // outbound is multipart/alternative. Legacy/plain drafts stay text-only.
      const bodyHtmlRaw = postBody?.bodyHtml;
      const bodyHtml =
        typeof bodyHtmlRaw === 'string' && bodyHtmlRaw.trim() ? bodyHtmlRaw : undefined;
      if (bodyHtml && bodyHtml.length > 200_000)
        return sendApiError(
          res,
          new ApiError({
            code: 'body_html_too_large',
            httpStatus: 422,
            message: 'body_html exceeds the 200KB cap.',
          }),
        );
      const tgSafetyCtxForDraft =
        thread.channel === 'telegram'
          ? await resolveTelegramThreadSafetyContext(db, {
              siteId,
              threadId,
              tgBotId: thread.tgBotId ?? null,
              tgUsername: thread.tgUsername ?? null,
            })
          : null;
      const draftSafety = checkInboxOutboundSafety({
        body,
        channel: (thread.channel as InboxChannel) ?? 'email',
        visibility: (thread.visibility as InboxVisibility) ?? 'private',
        siteDomain: site.domain,
        tgUsername: thread.tgUsername,
        allowedTgHandles: tgSafetyCtxForDraft?.allowedTgHandles,
        forbiddenTerms: tgSafetyCtxForDraft?.forbiddenTerms,
      });
      const rawSource = typeof postBody?.source === 'string' ? postBody.source : undefined;
      const source =
        rawSource === 'human' || rawSource === 'agent_daemon' || rawSource === 'cli'
          ? rawSource
          : req.apiKey
            ? 'cli'
            : 'human';
      const rawApprovalStatus =
        typeof postBody?.approval_status === 'string' ? postBody.approval_status : undefined;
      const approvalStatus =
        rawApprovalStatus === 'pending_approval' || rawApprovalStatus === 'draft'
          ? rawApprovalStatus
          : source === 'agent_daemon'
            ? 'pending_approval'
            : 'draft';

      let draft: typeof inboxDrafts.$inferSelect;
      let supersededDraftIds: number[] = [];
      if (source === 'agent_daemon' && typeof db.transaction === 'function') {
        const txRes = await db.transaction(async (tx) => {
          await tx.execute(sql`SELECT id FROM inbox_threads WHERE id = ${threadId} FOR UPDATE`);
          const superseded = await supersedeUnapprovedAgentDraftsInTx(tx, {
            siteId,
            threadId,
          });
          const [created] = await tx
            .insert(inboxDrafts)
            .values({
              siteId,
              threadId,
              authorUserId: req.user.userId,
              bodyText: body,
              ...(bodyHtml ? { bodyHtml } : {}),
              source,
              approvalStatus,
              safetyFlagsJson: draftSafety.safetyFlags,
            })
            .returning();
          return { created: created!, superseded };
        });
        draft = txRes.created;
        supersededDraftIds = txRes.superseded;
      } else {
        const [created] = await db
          .insert(inboxDrafts)
          .values({
            siteId,
            threadId,
            authorUserId: req.user.userId,
            bodyText: body,
            ...(bodyHtml ? { bodyHtml } : {}),
            source,
            approvalStatus,
            safetyFlagsJson: draftSafety.safetyFlags,
          })
          .returning();
        draft = created!;
      }
      await logAudit({
        user: req.user,
        req,
        siteId,
        action: 'inbox.draft.create',
        targetType: 'inbox_draft',
        targetId: draft.id,
        metadata: {
          threadId,
          source,
          approvalStatus,
          safetyFlags: draftSafety.safetyFlags,
          ...(supersededDraftIds.length > 0 ? { supersededDraftIds } : {}),
        },
      });
      return res.status(201).json({ draft });
    }
    res.setHeader('Allow', 'GET, POST');
    return sendApiError(
      res,
      new ApiError({
        code: 'method_not_allowed',
        httpStatus: 405,
        message: 'Method not allowed. Supported: GET, POST.',
        detail: { allow: ['GET', 'POST'] },
      }),
    );
  },
  {
    fallbackCode: 'internal',
    logLabel: 'inbox drafts',
    logContext: (req) => ({
      site: req.query.id,
      thread: req.query.threadId,
      operator: req.user?.email,
    }),
  },
);

export const routeHandler = withAuthOrToken(handler, {
  requiredScope: { POST: 'write' },
  requireFeature: 'unified_inbox',
});

export const Route = createFileRoute('/api/sites/$id/inbox/threads/$threadId/drafts')({
  server: { handlers: allMethods(routeHandler, { maxBodyBytes: 26214400 }) },
});
