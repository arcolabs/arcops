import { createFileRoute } from '@tanstack/react-router';
import { z } from 'zod';
import { AGENT_RUNTIME_DRIVERS } from '@/db/schema';
import { allMethods } from '@/server/next-shim';
import { badRequest, methodNotAllowed, withApiErrorBoundary } from '@/lib/api-error';
import { heartbeatAgentRuntime } from '@/lib/agent-jobs';
import { systemDb, withTenant } from '@/lib/db/tenant';
import { withAuthOrToken } from '@/lib/withAuthOrToken';

const heartbeatBodySchema = z
  .object({
    runtime_uid: z.string().trim().min(2).max(128),
    machine_name: z.string().trim().min(1).max(128),
    capabilities: z.array(z.string().trim().min(1).max(64)).max(32).optional(),
    bound_domains: z.array(z.string().max(253)).max(64).optional(),
    driver: z.enum(AGENT_RUNTIME_DRIVERS).nullable().optional(),
    status: z.enum(['online', 'offline']).optional(),
  })
  .strict();

export function createRuntimeHeartbeatHandler(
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

    const parsed = heartbeatBodySchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      return badRequest(res, {
        code: 'invalid_heartbeat_payload',
        message: parsed.error.issues[0]?.message ?? 'Invalid runtime heartbeat payload.',
      });
    }

    const runtime = await heartbeatAgentRuntime(db, {
      orgId: orgInfo.orgId,
      siteConstraint: orgInfo.siteConstraint,
      siteConstraints: orgInfo.siteConstraints ?? req.org?.siteConstraints ?? null,
      apiKeyCreatedByUserId: orgInfo.apiKeyCreatedByUserId ?? req.apiKey?.createdByUserId ?? null,
      runtimeUid: parsed.data.runtime_uid,
      machineName: parsed.data.machine_name,
      capabilities: parsed.data.capabilities,
      boundDomains: parsed.data.bound_domains,
      driver: parsed.data.driver ?? null,
      status: parsed.data.status,
    });

    return res.status(200).json({ runtime });
  });
}

export const handler = createRuntimeHeartbeatHandler();

export const routeHandler = withAuthOrToken(handler, {
  requiredScope: 'agent_runtime',
  allowSiteConstrainedWithoutSiteParam: true,
});

export const Route = createFileRoute('/api/agent/runtimes/heartbeat')({
  server: { handlers: allMethods(routeHandler) },
});
