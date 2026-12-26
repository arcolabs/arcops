import { createFileRoute } from '@tanstack/react-router';
import { allMethods } from '@/server/next-shim';
import { badRequest, methodNotAllowed, withApiErrorBoundary } from '@/lib/api-error';
import { logAudit } from '@/lib/audit';
import type { OpsIssueFilterStatus } from '@/lib/db/ops-issues';
import { withTenant } from '@/lib/db/tenant';
import {
  OPS_ISSUE_KINDS,
  OPS_ISSUE_SEVERITIES,
  OPS_ISSUE_VERIFICATION_MODES,
  type OpsIssueKind,
  type OpsIssueSeverity,
  type OpsIssueVerificationMode,
} from '@/lib/ops-issues';
import { withAuthOrToken } from '@/lib/withAuthOrToken';

const VALID_FILTER_STATUSES = new Set<OpsIssueFilterStatus>([
  'attention',
  'open',
  'in_progress',
  'verifying',
  'resolved',
  'dismissed',
  'active',
  'all',
]);

function firstString(v: unknown): string | undefined {
  if (typeof v === 'string') return v;
  if (Array.isArray(v) && typeof v[0] === 'string') return v[0];
  return undefined;
}

export const workspaceIssuesHandler = withApiErrorBoundary(async function handler(
  req: any,
  res: any,
) {
  if (req.method !== 'GET' && req.method !== 'POST') {
    return methodNotAllowed(res, ['GET', 'POST']);
  }

  return withTenant(req, res, async (tdb) => {
    if (req.method === 'GET') {
      const rawStatus = firstString(req.query?.status);
      const status = (rawStatus ?? 'attention') as OpsIssueFilterStatus;
      if (rawStatus !== undefined && !VALID_FILTER_STATUSES.has(status)) {
        return badRequest(res, {
          code: 'invalid_issue_status',
          message:
            'status must be one of attention, open, in_progress, verifying, resolved, dismissed, active, all.',
        });
      }

      const rawSite = firstString(req.query?.site) ?? firstString(req.query?.site_id);
      let siteId: number | undefined;
      if (rawSite !== undefined && rawSite.trim() !== '') {
        const site = await tdb.resolveSiteInOrgByIdOrDomain(rawSite);
        siteId = site.id;
      }

      const rawKind = firstString(req.query?.kind);
      if (rawKind !== undefined && !OPS_ISSUE_KINDS.includes(rawKind as OpsIssueKind)) {
        return badRequest(res, {
          code: 'invalid_issue_kind',
          message: `kind must be one of ${OPS_ISSUE_KINDS.join(', ')}.`,
        });
      }

      const rawSeverity = firstString(req.query?.severity);
      if (
        rawSeverity !== undefined &&
        !OPS_ISSUE_SEVERITIES.includes(rawSeverity as OpsIssueSeverity)
      ) {
        return badRequest(res, {
          code: 'invalid_issue_severity',
          message: `severity must be one of ${OPS_ISSUE_SEVERITIES.join(', ')}.`,
        });
      }

      const rawLimit = firstString(req.query?.limit);
      let limit = 50;
      if (rawLimit !== undefined && rawLimit !== '') {
        const parsed = Number(rawLimit);
        if (!Number.isInteger(parsed) || parsed < 1 || parsed > 200) {
          return badRequest(res, {
            code: 'invalid_limit',
            message: 'limit must be an integer between 1 and 200.',
          });
        }
        limit = parsed;
      }

      const result = await tdb.listOpsIssues({
        status,
        siteId,
        kind: rawKind as OpsIssueKind | undefined,
        severity: rawSeverity as OpsIssueSeverity | undefined,
        limit,
      });
      return res.status(200).json(result);
    }

    // POST /api/workspace/issues
    const body = req.body ?? {};
    const rawSite = body.site_id ?? body.site;
    if (rawSite === undefined || rawSite === null || String(rawSite).trim() === '') {
      return badRequest(res, {
        code: 'missing_site',
        message: 'site_id (or site) is required.',
      });
    }
    const site = await tdb.resolveSiteInOrgByIdOrDomain(rawSite);

    const title = typeof body.title === 'string' ? body.title.trim() : '';
    const summary = typeof body.summary === 'string' ? body.summary.trim() : '';
    if (!title || title.length > 300) {
      return badRequest(res, {
        code: 'invalid_title',
        message: 'title is required (1..300 characters).',
      });
    }
    if (!summary || summary.length > 4000) {
      return badRequest(res, {
        code: 'invalid_summary',
        message: 'summary is required (1..4000 characters).',
      });
    }

    const kind = (body.kind ?? 'manual') as OpsIssueKind;
    if (!OPS_ISSUE_KINDS.includes(kind)) {
      return badRequest(res, {
        code: 'invalid_issue_kind',
        message: `kind must be one of ${OPS_ISSUE_KINDS.join(', ')}.`,
      });
    }

    const severity = (body.severity ?? 'warning') as OpsIssueSeverity;
    if (!OPS_ISSUE_SEVERITIES.includes(severity)) {
      return badRequest(res, {
        code: 'invalid_issue_severity',
        message: `severity must be one of ${OPS_ISSUE_SEVERITIES.join(', ')}.`,
      });
    }

    const verificationMode = (body.verification_mode ?? 'manual') as OpsIssueVerificationMode;
    if (!OPS_ISSUE_VERIFICATION_MODES.includes(verificationMode)) {
      return badRequest(res, {
        code: 'invalid_verification_mode',
        message: `verification_mode must be one of ${OPS_ISSUE_VERIFICATION_MODES.join(', ')}.`,
      });
    }

    const fingerprint =
      typeof body.fingerprint === 'string' && body.fingerprint.trim()
        ? body.fingerprint.trim().slice(0, 256)
        : undefined;

    const evidenceJson =
      body.evidence_json &&
      typeof body.evidence_json === 'object' &&
      !Array.isArray(body.evidence_json)
        ? (body.evidence_json as Record<string, unknown>)
        : {};

    const { issue, created } = await tdb.createOpsIssue({
      siteId: site.id,
      kind,
      severity,
      fingerprint,
      title,
      summary,
      evidenceJson,
      verificationMode,
    });

    void logAudit({
      user: req.user,
      req,
      siteId: site.id,
      action: 'ops_issue.created',
      targetType: 'ops_issue',
      targetId: String(issue.id),
      metadata: { kind: issue.kind, severity: issue.severity, created },
    });

    return res.status(created ? 201 : 200).json({ issue });
  });
});

export const routeHandler = withAuthOrToken(workspaceIssuesHandler, {
  requiredScope: { GET: 'read', POST: 'write' },
});

export const Route = createFileRoute('/api/workspace/issues/')({
  server: { handlers: allMethods(routeHandler) },
});
