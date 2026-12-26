import { createFileRoute } from '@tanstack/react-router';
import { z } from 'zod';
import { jsonError } from '@/lib/api-error';
import { logAudit } from '@/lib/audit';
import {
  runLiveSiteSeoAudit,
  siteSeoAuditSnapshotSchema,
  type SiteSeoAuditSnapshot,
} from '@/lib/db/site-seo-audit';
import { withTenant } from '@/lib/db/tenant';
import { withAuthOrToken } from '@/lib/withAuthOrToken';
import { allMethods } from '@/server/next-shim';

const seoAuditPostSchema = z.discriminatedUnion('action', [
  z.object({
    action: z.literal('save_snapshot'),
    snapshot: siteSeoAuditSnapshotSchema,
  }),
  z.object({
    action: z.literal('run_live'),
    demandKeywords: z.array(z.string().trim().min(1).max(200)).max(25).optional(),
  }),
]);

export const routeHandler = withAuthOrToken(
  async function seoAuditHandler(req: any, res: any) {
    if (req.method !== 'GET' && req.method !== 'POST') {
      res.setHeader('Allow', 'GET, POST');
      return jsonError(res, {
        code: 'method_not_allowed',
        message: 'Method not allowed.',
        httpStatus: 405,
      });
    }

    if (req.method === 'POST' && req.shareLink) {
      return jsonError(res, {
        code: 'share_link_read_only',
        message: 'Shared report links are strictly read-only.',
        httpStatus: 403,
      });
    }

    const siteId = Number(req.query.id);
    if (!Number.isInteger(siteId) || siteId <= 0) {
      return jsonError(res, {
        code: 'invalid_site_id',
        message: 'Site id must be a positive integer.',
        httpStatus: 422,
      });
    }

    return withTenant(req, res, async (tdb) => {
      if (req.method === 'GET') {
        const snapshot = await tdb.seoAudit(siteId).get();
        return res.status(200).json({ snapshot });
      }

      const site = (await tdb.siteWithSignals(siteId)) as {
        id: number;
        domain: string;
      } | null;
      if (!site) {
        return jsonError(res, {
          code: 'site_not_found',
          message: 'Site not found.',
          httpStatus: 404,
        });
      }

      const parsed = seoAuditPostSchema.safeParse(req.body ?? {});
      if (!parsed.success) {
        const issue = parsed.error.issues[0];
        return jsonError(res, {
          code: 'seo_audit_request_invalid',
          message: issue?.message ?? 'Invalid SEO audit request.',
          detail: { field: issue?.path.join('.') || null },
          httpStatus: 422,
        });
      }

      if (parsed.data.action === 'save_snapshot') {
        const saved = await tdb.seoAudit(siteId).save(parsed.data.snapshot as SiteSeoAuditSnapshot);
        await logAudit({
          req,
          user: req.user,
          siteId,
          action: 'site.seo_audit_saved',
          targetType: 'site_seo_audit',
          targetId: siteId,
          metadata: {
            action: 'save_snapshot',
            findingsCount: saved.findings.length,
          },
        });
        return res.status(200).json({ snapshot: saved });
      }

      const liveSnapshot = await runLiveSiteSeoAudit({
        domain: site.domain,
        demandKeywords: parsed.data.demandKeywords,
      });
      const saved = await tdb.seoAudit(siteId).save(liveSnapshot);
      await logAudit({
        req,
        user: req.user,
        siteId,
        action: 'site.seo_audit_run',
        targetType: 'site_seo_audit',
        targetId: siteId,
        metadata: {
          action: 'run_live',
          findingsCount: saved.findings.length,
        },
      });
      return res.status(200).json({ snapshot: saved });
    });
  },
  { requiredScope: { GET: 'read', POST: 'write' } },
);

export const Route = createFileRoute('/api/sites/$id/seo-audit')({
  server: { handlers: allMethods(routeHandler) },
});
