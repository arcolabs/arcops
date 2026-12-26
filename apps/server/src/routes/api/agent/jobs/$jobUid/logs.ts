import { createFileRoute } from '@tanstack/react-router';
import { z } from 'zod';
import { allMethods } from '@/server/next-shim';
import { badRequest, methodNotAllowed, withApiErrorBoundary } from '@/lib/api-error';
import { MAX_LEASE_SECONDS, MIN_LEASE_SECONDS, reportAgentJobLog } from '@/lib/agent-jobs';
import { systemDb, withTenant } from '@/lib/db/tenant';
import { withAuthOrToken } from '@/lib/withAuthOrToken';

const logsBodySchema = z
  .object({
    runtime_uid: z.string().trim().min(2).max(128),
    lease_token: z.string().trim().min(1).max(256),
    log_tail: z.string().max(32_000),
    extend_lease_seconds: z.number().int().min(MIN_LEASE_SECONDS).max(MAX_LEASE_SECONDS).optional(),
  })
  .strict();

export function createAgentJobLogsHandler(
  deps: {
    db?: typeof systemDb;
    resolveOrg?: (req: any, res: any) => Promise<string | undefined>;
  } = {},
) {
  const db = deps.db ?? systemDb;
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

    const parsed = logsBodySchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      return badRequest(res, {
        code: 'invalid_logs_payload',
        message: parsed.error.issues[0]?.message ?? 'Invalid log payload.',
      });
    }

    const job = await reportAgentJobLog(db, {
      orgId,
      jobUid,
      runtimeUid: parsed.data.runtime_uid,
      leaseToken: parsed.data.lease_token,
      logTail: parsed.data.log_tail,
      siteConstraint: req.org?.siteConstraint ?? null,
      siteConstraints: req.org?.siteConstraints ?? null,
      apiKeyCreatedByUserId: req.apiKey?.createdByUserId ?? null,
      extendLeaseSeconds: parsed.data.extend_lease_seconds,
    });

    return res.status(200).json({ job });
  });
}

export const handler = createAgentJobLogsHandler();

export const routeHandler = withAuthOrToken(handler, {
  requiredScope: 'agent_runtime',
  allowSiteConstrainedWithoutSiteParam: true,
});

export const Route = createFileRoute('/api/agent/jobs/$jobUid/logs')({
  server: { handlers: allMethods(routeHandler) },
});
