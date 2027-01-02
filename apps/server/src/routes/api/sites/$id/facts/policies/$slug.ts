import { createFileRoute } from '@tanstack/react-router';
import { z } from 'zod';
import { allMethods } from '@/server/next-shim';
import { badRequest, jsonError, methodNotAllowed } from '@/lib/api-error';
import { logAudit } from '@/lib/audit';
import { systemDb, withTenant } from '@/lib/db/tenant';
import { requireCurrentOrgAdminActor, workspaceAdminRequired } from '@/lib/org-admin';
import {
  normalizeFactSlug,
  parseIsoTimestamp,
  POLICY_BODY_MAX_CHARS,
  upsertPolicyCard,
} from '@/lib/facts';
import { withAuthOrToken } from '@/lib/withAuthOrToken';

const upsertPolicyBodySchema = z
  .object({
    title: z.string().trim().min(1).max(200),
    body_md: z.string(),
    stale_after: z.string().trim().min(1),
    frontmatter: z.record(z.string(), z.unknown()).nullable().optional(),
  })
  .strict();

export function createPutPolicyHandler(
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
    if (req.method !== 'PUT') return methodNotAllowed(res, ['PUT']);

    const siteId = Number(req.query?.id ?? req.params?.id);
    if (!Number.isSafeInteger(siteId) || siteId <= 0) {
      return badRequest(res, { code: 'invalid_site_id', message: 'Invalid site id.' });
    }

    const rawSlug = req.query?.slug ?? req.params?.slug;
    const slug = normalizeFactSlug(rawSlug);
    if (!slug) {
      return jsonError(res, {
        code: 'invalid_policy_slug',
        message: 'Invalid or reserved policy slug.',
        httpStatus: 400,
      });
    }

    const parsed = upsertPolicyBodySchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      return jsonError(res, {
        code: 'invalid_policy_payload',
        message: parsed.error.issues[0]?.message ?? 'Invalid policy card payload.',
        httpStatus: 400,
      });
    }

    const bodyMd = parsed.data.body_md;
    if (bodyMd.trim().length === 0) {
      return jsonError(res, {
        code: 'empty_policy_body',
        message: 'body_md cannot be empty.',
        httpStatus: 400,
      });
    }
    if (bodyMd.length > POLICY_BODY_MAX_CHARS) {
      return jsonError(res, {
        code: 'policy_body_too_long',
        message: `Policy body_md must be at most ${POLICY_BODY_MAX_CHARS} characters (got ${bodyMd.length}).`,
        httpStatus: 400,
        detail: { max_chars: POLICY_BODY_MAX_CHARS, actual_chars: bodyMd.length },
      });
    }

    const staleAfter = parseIsoTimestamp(parsed.data.stale_after);
    if (!staleAfter) {
      return jsonError(res, {
        code: 'invalid_stale_after',
        message: 'stale_after must be a valid ISO 8601 timestamp.',
        httpStatus: 400,
      });
    }

    const orgId = await verifySite(req, res, siteId);
    if (!orgId) return;

    if (!req.apiKey && !(await requireAdmin(req))) {
      return workspaceAdminRequired(res);
    }

    const actorEmail = req.user?.email ?? null;
    const actorRef = actorEmail ?? (req.apiKey?.id ? `api-key:${req.apiKey.id}` : 'human');

    const policy = await upsertPolicyCard(db, {
      siteId,
      slug,
      title: parsed.data.title,
      bodyMd,
      staleAfter,
      frontmatter: parsed.data.frontmatter ?? null,
      actorEmail,
      actorRef,
    });

    void auditFn({
      user: req.user ?? null,
      req,
      siteId,
      action: 'facts.policy_upserted',
      targetType: 'site_context_node',
      targetId: policy.id,
      metadata: {
        slug: policy.slug,
        version: policy.version,
        stale_after: policy.stale_after,
      },
    });

    return res.status(200).json({ policy });
  };
}

export const handler = createPutPolicyHandler();

export const routeHandler = withAuthOrToken(handler, {
  requiredScope: { PUT: 'write' },
});

export const Route = createFileRoute('/api/sites/$id/facts/policies/$slug')({
  server: { handlers: allMethods(routeHandler) },
});
