import { createFileRoute } from '@tanstack/react-router';
import { z } from 'zod';
import { allMethods } from '@/server/next-shim';
import { badRequest, methodNotAllowed, withApiErrorBoundary } from '@/lib/api-error';
import { logAudit } from '@/lib/audit';
import {
  completeAgentJob,
  MAX_AGENT_BODY_HTML_CHARS,
  MAX_AGENT_BODY_TEXT_CHARS,
  MAX_INVESTIGATION_SUMMARY_CHARS,
} from '@/lib/agent-jobs';
import { systemDb, withTenant } from '@/lib/db/tenant';
import { withAuthOrToken } from '@/lib/withAuthOrToken';

const completeBodySchema = z
  .object({
    runtime_uid: z.string().trim().min(2).max(128),
    lease_token: z.string().trim().min(1).max(256),
    status: z.enum(['completed', 'failed']).optional(),
    verdict: z.enum(['draft', 'classify_noise', 'noop']).optional(),
    classification: z.enum(['marketing', 'spam', 'phishing']).optional(),
    classification_reason: z.string().max(240).nullable().optional(),
    last_seen_message_id: z.number().int().positive().optional(),
    body_text: z.string().max(MAX_AGENT_BODY_TEXT_CHARS).nullable().optional(),
    body_html: z.string().max(MAX_AGENT_BODY_HTML_CHARS).nullable().optional(),
    investigation_summary: z.string().max(MAX_INVESTIGATION_SUMMARY_CHARS).nullable().optional(),
    pr_url: z.string().max(2048).nullable().optional(),
    summary: z.string().max(MAX_INVESTIGATION_SUMMARY_CHARS).nullable().optional(),
    log_tail: z.string().max(32_000).nullable().optional(),
    error_message: z.string().max(500).nullable().optional(),
  })
  .strict();

export function createCompleteAgentJobHandler(
  deps: {
    db?: typeof systemDb;
    resolveOrg?: (req: any, res: any) => Promise<string | undefined>;
    logAuditFn?: typeof logAudit;
  } = {},
) {
  const db = deps.db ?? systemDb;
  const auditFn = deps.logAuditFn ?? logAudit;
  const resolveOrg =
    deps.resolveOrg ??
    (async (req: any, res: any) => {
      let orgId: string | undefined;
      await withTenant(req, res, async (tdb) => {
        orgId = tdb.orgId;
      });
      return orgId;
    });

  return withApiErrorBoundary(async function handler(req: any, res: any) {
    if (req.method !== 'POST') return methodNotAllowed(res, ['POST']);

    const jobUid = String(req.query?.jobUid ?? req.params?.jobUid ?? '').trim();
    if (!jobUid) {
      return badRequest(res, { code: 'invalid_job_uid', message: 'Invalid job uid.' });
    }

    const orgId = await resolveOrg(req, res);
    if (!orgId) return;

    const parsed = completeBodySchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      return badRequest(res, {
        code: 'invalid_complete_payload',
        message: parsed.error.issues[0]?.message ?? 'Invalid complete payload.',
      });
    }

    const outcome = await completeAgentJob(db, {
      orgId,
      jobUid,
      runtimeUid: parsed.data.runtime_uid,
      leaseToken: parsed.data.lease_token,
      siteConstraint: req.org?.siteConstraint ?? null,
      siteConstraints: req.org?.siteConstraints ?? null,
      apiKeyCreatedByUserId: req.apiKey?.createdByUserId ?? null,
      status: parsed.data.status,
      verdict: parsed.data.verdict,
      classification: parsed.data.classification,
      classificationReason: parsed.data.classification_reason,
      lastSeenMessageId: parsed.data.last_seen_message_id,
      bodyText: parsed.data.body_text,
      bodyHtml: parsed.data.body_html,
      investigationSummary: parsed.data.investigation_summary,
      prUrl: parsed.data.pr_url,
      summary: parsed.data.summary,
      logTail: parsed.data.log_tail,
      errorMessage: parsed.data.error_message,
    });

    const isClassifiedNoise = Boolean(outcome.classification);
    const isNoop = outcome.verdict === 'noop';
    await auditFn({
      req,
      siteId: outcome.job.site_id,
      action:
        outcome.job.status === 'failed'
          ? 'agent_job.failed'
          : isClassifiedNoise
            ? 'agent_job.classified_noise'
            : isNoop
              ? 'agent_job.noop'
              : 'agent_job.completed',
      targetType: 'agent_job',
      targetId: outcome.job.job_uid,
      metadata: {
        kind: outcome.job.kind,
        thread_id: outcome.job.thread_id,
        issue_id: outcome.job.issue_id,
        runtime_uid: parsed.data.runtime_uid,
        result_draft_id: outcome.draft?.id ?? null,
        result_pr_url: outcome.job.result_pr_url,
        safety_flags: outcome.draft?.safety_flags ?? [],
        ...(outcome.superseded_draft_ids?.length
          ? { superseded_draft_ids: outcome.superseded_draft_ids }
          : {}),
        ...(isClassifiedNoise
          ? {
              classification: outcome.classification,
              classification_reason: outcome.classification_reason ?? null,
            }
          : {}),
        ...(isNoop
          ? {
              verdict: 'noop',
              noop_reason: outcome.noop_reason ?? null,
            }
          : {}),
      },
    });

    return res.status(200).json({
      job: outcome.job,
      draft: outcome.draft,
      safety: outcome.safety
        ? {
            ok: outcome.safety.ok,
            blocked: outcome.safety.blocked,
            safety_flags: outcome.safety.safetyFlags,
            details: outcome.safety.details,
          }
        : null,
      ...(outcome.issue !== undefined ? { issue: outcome.issue } : {}),
      ...(isClassifiedNoise
        ? {
            classification: outcome.classification,
            classification_reason: outcome.classification_reason ?? null,
          }
        : {}),
      ...(isNoop
        ? {
            verdict: 'noop',
            noop_reason: outcome.noop_reason ?? null,
          }
        : {}),
    });
  });
}

export const handler = createCompleteAgentJobHandler();

export const routeHandler = withAuthOrToken(handler, {
  requiredScope: 'agent_runtime',
  allowSiteConstrainedWithoutSiteParam: true,
});

export const Route = createFileRoute('/api/agent/jobs/$jobUid/complete')({
  server: { handlers: allMethods(routeHandler) },
});
