import { createFileRoute } from '@tanstack/react-router';
import { z } from 'zod';
import { AGENT_JOB_KINDS } from '@/db/schema';
import { allMethods } from '@/server/next-shim';
import { badRequest, methodNotAllowed, withApiErrorBoundary } from '@/lib/api-error';
import { claimNextAgentJob, MAX_LEASE_SECONDS, MIN_LEASE_SECONDS } from '@/lib/agent-jobs';
import { systemDb, withTenant } from '@/lib/db/tenant';
import { withAuthOrToken } from '@/lib/withAuthOrToken';

const claimBodySchema = z
  .object({
    runtime_uid: z.string().trim().min(2).max(128),
    lease_seconds: z.number().int().min(MIN_LEASE_SECONDS).max(MAX_LEASE_SECONDS).optional(),
    kinds: z.array(z.enum(AGENT_JOB_KINDS)).min(1).max(2).optional(),
  })
  .strict();

export function createClaimAgentJobHandler(
  deps: {
    db?: typeof systemDb;
    resolveOrg?: (
      req: any,
      res: any,
    ) => Promise<
      | {
          orgId: string;
          siteConstraint: number | null;
          siteConstraints?: number[] | null;
          apiKeyCreatedByUserId?: string | null;
        }
      | undefined
    >;
  } = {},
) {
  const db = deps.db ?? systemDb;
  const resolveOrg =
    deps.resolveOrg ??
    (async (req: any, res: any) => {
      let info:
        | {
            orgId: string;
            siteConstraint: number | null;
            siteConstraints?: number[] | null;
            apiKeyCreatedByUserId?: string | null;
          }
        | undefined;
      await withTenant(req, res, async (tdb) => {
        info = {
          orgId: tdb.orgId,
          siteConstraint: req.org?.siteConstraint ?? null,
          siteConstraints: req.org?.siteConstraints ?? null,
          apiKeyCreatedByUserId: req.apiKey?.createdByUserId ?? null,
        };
      });
      return info;
    });

  return withApiErrorBoundary(async function handler(req: any, res: any) {
    if (req.method !== 'POST') return methodNotAllowed(res, ['POST']);

    const orgInfo = await resolveOrg(req, res);
    if (!orgInfo) return;

    const parsed = claimBodySchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      return badRequest(res, {
        code: 'invalid_claim_payload',
        message: parsed.error.issues[0]?.message ?? 'Invalid claim payload.',
      });
    }

    const claimed = await claimNextAgentJob(db, {
      orgId: orgInfo.orgId,
      runtimeUid: parsed.data.runtime_uid,
      leaseSeconds: parsed.data.lease_seconds,
      siteConstraint: orgInfo.siteConstraint,
      siteConstraints: orgInfo.siteConstraints ?? req.org?.siteConstraints ?? null,
      apiKeyCreatedByUserId: orgInfo.apiKeyCreatedByUserId ?? req.apiKey?.createdByUserId ?? null,
      kinds: parsed.data.kinds,
    });

    if (!claimed) {
      return res.status(200).json({ claimed: null });
    }
    return res.status(200).json({ claimed });
  });
}

export const handler = createClaimAgentJobHandler();

export const routeHandler = withAuthOrToken(handler, {
  requiredScope: 'agent_runtime',
  allowSiteConstrainedWithoutSiteParam: true,
});

export const Route = createFileRoute('/api/agent/jobs/claim')({
  server: { handlers: allMethods(routeHandler) },
});
