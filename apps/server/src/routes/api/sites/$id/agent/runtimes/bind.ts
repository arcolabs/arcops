import { createFileRoute } from '@tanstack/react-router';
import { z } from 'zod';
import { allMethods } from '@/server/next-shim';
import { badRequest, methodNotAllowed, withApiErrorBoundary } from '@/lib/api-error';
import { bindAgentRuntimeScope } from '@/lib/agent-jobs';
import { systemDb, withTenant } from '@/lib/db/tenant';
import { withAuthOrToken } from '@/lib/withAuthOrToken';

const bindRuntimeBodySchema = z
  .object({
    runtime_uid: z.string().trim().min(2).max(128),
    scope: z.enum(['site', 'org']).optional(),
  })
  .strict();

export function createBindSiteRuntimeHandler(
  deps: {
    db?: typeof systemDb;
    verifySiteAccess?: (req: any, res: any, siteId: number) => Promise<string | undefined>;
  } = {},
) {
  const db = deps.db ?? systemDb;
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

  return withApiErrorBoundary(async function handler(req: any, res: any) {
    if (req.method !== 'POST') return methodNotAllowed(res, ['POST']);

    const siteId = Number(req.query?.id ?? req.params?.id);
    if (!Number.isSafeInteger(siteId) || siteId <= 0) {
      return badRequest(res, { code: 'invalid_site_id', message: 'Invalid site id.' });
    }

    const orgId = await verifySite(req, res, siteId);
    if (!orgId) return;

    const parsed = bindRuntimeBodySchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      return badRequest(res, {
        code: 'invalid_runtime_bind_payload',
        message: parsed.error.issues[0]?.message ?? 'Invalid runtime bind payload.',
      });
    }

    if (req.shareLink) {
      return res.status(403).json({
        error: {
          code: 'share_link_forbidden',
          message: 'Share links cannot bind agent runtimes.',
        },
      });
    }

    const runtime = await bindAgentRuntimeScope(db, {
      orgId,
      siteId,
      runtimeUid: parsed.data.runtime_uid,
      scope: parsed.data.scope,
      siteConstraint: req.org?.siteConstraint ?? null,
      siteConstraints: req.org?.siteConstraints ?? null,
      actorBaUserId: req.user?.baUserId ?? null,
      isApiKey: Boolean(req.apiKey),
    });
    return res.status(200).json({ runtime });
  });
}

export const handler = createBindSiteRuntimeHandler();

export const routeHandler = withAuthOrToken(handler, {
  requiredScope: 'write',
  requireFeature: 'unified_inbox',
});

export const Route = createFileRoute('/api/sites/$id/agent/runtimes/bind')({
  server: { handlers: allMethods(routeHandler) },
});
