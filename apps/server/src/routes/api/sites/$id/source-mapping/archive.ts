import { createFileRoute } from '@tanstack/react-router';
import { z } from 'zod';

import { jsonError, methodNotAllowed } from '@/lib/api-error';
import { logAuditRequired } from '@/lib/audit';
import { withTenant } from '@/lib/db/tenant';
import { SourceMappingArchiveError } from '@/lib/db/source-mapping';
import { requireCurrentOrgAdminActor, workspaceAdminRequired } from '@/lib/org-admin';
import { withAuthOrToken } from '@/lib/withAuthOrToken';
import { allMethods } from '@/server/next-shim';

const archiveInput = z.object({ reason: z.string().trim().min(1).max(1000) }).strict();

export async function archiveSourceMapping(req: any, res: any) {
  if (req.method !== 'POST') return methodNotAllowed(res, ['POST']);
  const siteId = Number(req.query.id);
  if (!Number.isInteger(siteId) || siteId <= 0) {
    return jsonError(res, { code: 'not_found', message: 'Site not found.', httpStatus: 404 });
  }

  return withTenant(req, res, async (tdb) => {
    await tdb.assertSiteInOrg(siteId);
    const actor = await requireCurrentOrgAdminActor(req);
    if (!actor) return workspaceAdminRequired(res);

    const parsed = archiveInput.safeParse(req.body);
    if (!parsed.success) {
      return jsonError(res, {
        code: 'invalid_source_mapping_archive',
        message: parsed.error.issues[0]?.message ?? 'A reason is required.',
        httpStatus: 422,
      });
    }

    try {
      const archived = await tdb.archiveOrphanedSiteGitSource(siteId, parsed.data.reason);
      await logAuditRequired({
        user: req.user,
        req,
        siteId,
        action: 'site.git_source_archived',
        targetType: 'site_git_source',
        targetId: siteId,
        metadata: {
          repository_url: archived.repositoryUrl,
          prior_binding_state: 'absent',
          archived_at: archived.archivedAt?.toISOString() ?? null,
          reason: parsed.data.reason,
          cascade_rows: [],
          retained_references: ['page_mappings', 'verification_receipts', 'evidence', 'work_cards'],
        },
      });
      return res.status(200).json({
        archived: true,
        site_id: siteId,
        repository_url: archived.repositoryUrl,
        archived_at: archived.archivedAt?.toISOString() ?? null,
      });
    } catch (error) {
      if (error instanceof SourceMappingArchiveError) {
        return jsonError(res, {
          code: error.code,
          message: error.message,
          detail: error.references.length > 0 ? { references: error.references } : undefined,
          httpStatus: error.httpStatus,
        });
      }
      throw error;
    }
  });
}

const routeHandler = withAuthOrToken(archiveSourceMapping, {
  requiredScope: { POST: 'write' },
});

export const Route = createFileRoute('/api/sites/$id/source-mapping/archive')({
  server: { handlers: allMethods(routeHandler) },
});
