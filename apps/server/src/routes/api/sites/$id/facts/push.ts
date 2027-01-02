import { createFileRoute } from '@tanstack/react-router';
import { z } from 'zod';
import { allMethods } from '@/server/next-shim';
import { badRequest, jsonError, methodNotAllowed } from '@/lib/api-error';
import { logAudit } from '@/lib/audit';
import { systemDb, withTenant } from '@/lib/db/tenant';
import { requireCurrentOrgAdminActor, workspaceAdminRequired } from '@/lib/org-admin';
import {
  MAX_FACT_PUSH_ITEMS,
  normalizeFactSlug,
  parseIsoTimestamp,
  pushDerivedFacts,
} from '@/lib/facts';
import { withAuthOrToken } from '@/lib/withAuthOrToken';

const pushFactItemSchema = z
  .object({
    slug: z.string().trim().min(1).max(80),
    title: z.string().trim().min(1).max(200),
    body_md: z.string().max(16_000).nullable().optional(),
    frontmatter: z.record(z.string(), z.unknown()).nullable().optional(),
    stale_after: z.string().trim().optional().nullable(),
    source_commit_sha: z.string().trim().max(128).nullable().optional(),
  })
  .strict();

const pushFactsBodySchema = z
  .object({
    source_commit_sha: z.string().trim().max(128).nullable().optional(),
    facts: z.array(pushFactItemSchema).min(1).max(MAX_FACT_PUSH_ITEMS),
  })
  .strict();

export function createPushFactsHandler(
  deps: {
    db?: typeof systemDb;
    verifySiteAccess?: (req: any, res: any, siteId: number) => Promise<string | undefined>;
    logAuditFn?: typeof logAudit;
    requireAdmin?: typeof requireCurrentOrgAdminActor;
  } = {},
) {
  const db = deps.db ?? systemDb;
  const auditFn = deps.logAuditFn ?? logAudit;
  const requireAdmin = deps.requireAdmin ?? requireCurrentOrgAdminActor;
  const verifySite =
    deps.verifySiteAccess ??
    (async (req: any, res: any, siteId: number) => {
      let orgId: string | undefined;
      await withTenant(req, res, async (tdb) => {
        await tdb.assertSiteInOrg(siteId);
        orgId = tdb.orgId;
      });
      return orgId;
    });

  return async function handler(req: any, res: any) {
    if (req.method !== 'POST') return methodNotAllowed(res, ['POST']);

    const siteId = Number(req.query?.id ?? req.params?.id);
    if (!Number.isSafeInteger(siteId) || siteId <= 0) {
      return badRequest(res, { code: 'invalid_site_id', message: 'Invalid site id.' });
    }

    const parsed = pushFactsBodySchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      return jsonError(res, {
        code: 'invalid_facts_payload',
        message: parsed.error.issues[0]?.message ?? 'Invalid facts payload.',
        httpStatus: 400,
      });
    }

    const seenSlugs = new Set<string>();
    for (const item of parsed.data.facts) {
      const slug = normalizeFactSlug(item.slug);
      if (!slug) {
        return jsonError(res, {
          code: 'invalid_fact_slug',
          message: `Invalid or reserved fact slug: ${item.slug}`,
          httpStatus: 400,
        });
      }
      if (seenSlugs.has(slug)) {
        return jsonError(res, {
          code: 'duplicate_fact_slug',
          message: `Duplicate fact slug in batch: ${slug}`,
          httpStatus: 400,
        });
      }
      seenSlugs.add(slug);
      if (item.stale_after != null && !parseIsoTimestamp(item.stale_after)) {
        return jsonError(res, {
          code: 'invalid_stale_after',
          message: `Invalid stale_after ISO date for fact '${slug}'.`,
          httpStatus: 400,
        });
      }
    }

    const orgId = await verifySite(req, res, siteId);
    if (!orgId) return;

    if (!req.apiKey && !(await requireAdmin(req))) {
      return workspaceAdminRequired(res);
    }

    const actorRef = req.user?.email ?? (req.apiKey?.id ? `api-key:${req.apiKey.id}` : 'ci_sync');
    const result = await pushDerivedFacts(db, {
      siteId,
      sourceCommitSha: parsed.data.source_commit_sha ?? null,
      facts: parsed.data.facts,
      actorRef,
    });

    void auditFn({
      user: req.user ?? null,
      req,
      siteId,
      action: 'facts.auto_derived_pushed',
      targetType: 'site',
      targetId: siteId,
      metadata: {
        pushed: result.pushed,
        created: result.created,
        updated: result.updated,
        unchanged: result.unchanged,
        source_commit_sha: parsed.data.source_commit_sha ?? null,
      },
    });

    return res.status(200).json(result);
  };
}

export const handler = createPushFactsHandler();

export const routeHandler = withAuthOrToken(handler, {
  requiredScope: { POST: 'write' },
});

export const Route = createFileRoute('/api/sites/$id/facts/push')({
  server: { handlers: allMethods(routeHandler) },
});
