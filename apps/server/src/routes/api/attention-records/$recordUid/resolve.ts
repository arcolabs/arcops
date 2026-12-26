import { createFileRoute } from '@tanstack/react-router';

import { allMethods } from '@/server/next-shim';
import { jsonError } from '@/lib/api-error';
import { logAudit } from '@/lib/audit';
import { withTenant } from '@/lib/db/tenant';
import { requireCurrentOrgAdminActor, workspaceAdminRequired } from '@/lib/org-admin';
import { withAuthOrToken } from '@/lib/withAuthOrToken';

// POST /api/attention-records/:recordUid/resolve  { resolution: approved|dismissed|obeyed }
//
// Resolve one durable attention/decision record: stamps
// resolution/resolved_by/resolved_at and re-arms its occurrence key. Auth
// mirrors the organic work-card decision route: an identified human
// owner/admin of the current org (API keys are rejected - resolving is a
// human decision). The org predicate inside resolveAttentionRecord is the
// tenant boundary: another org's record is a 404, never a leak.
export async function attentionRecordResolveHandler(req: any, res: any) {
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    return jsonError(res, {
      code: 'method_not_allowed',
      message: 'Method not allowed.',
      httpStatus: 405,
    });
  }
  const recordUid = typeof req.query.recordUid === 'string' ? req.query.recordUid : '';
  if (!recordUid) {
    return jsonError(res, {
      code: 'attention_record_not_found',
      message: 'Attention record not found.',
      httpStatus: 404,
    });
  }
  const actor = await requireCurrentOrgAdminActor(req);
  if (!actor) return workspaceAdminRequired(res);
  const body = req.body ?? {};
  const resolution = typeof body.resolution === 'string' ? body.resolution : '';
  return withTenant(req, res, async (tdb) => {
    const record = await tdb.resolveAttentionRecord({
      recordUid,
      resolution,
      resolvedBy: actor.actor,
    });
    void logAudit({
      user: req.user,
      req,
      siteId: record.siteId ?? undefined,
      action: 'attention_record.resolved',
      targetType: 'attention_record',
      targetId: recordUid,
      metadata: { resolution: record.resolution },
    });
    return res.status(200).json({ attention_record: record });
  });
}

const routeHandler = withAuthOrToken(attentionRecordResolveHandler, {
  requiredScope: { POST: 'write' },
});

export const Route = createFileRoute('/api/attention-records/$recordUid/resolve')({
  server: { handlers: allMethods(routeHandler) },
});
