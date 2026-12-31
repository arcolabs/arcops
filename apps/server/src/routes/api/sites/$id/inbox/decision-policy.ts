import { createFileRoute } from '@tanstack/react-router';
import { z } from 'zod';

import { jsonError } from '@/lib/api-error';
import { logAudit } from '@/lib/audit';
import {
  getSiteInboxDecisionPolicy,
  isApiKeyRequest,
  updateSiteInboxDecisionPolicy,
} from '@/lib/inbox-decision-policy';
import { defineSiteRoute } from '@/lib/site-route';
import { allMethods } from '@/server/next-shim';

// Tolerant schema so bodyless cross-tenant probes hit the 404 tenant bind first.
export const decisionPolicyPatchSchema = z
  .object({
    profile: z.enum(['off', 'lead_gen', 'saas_support']).optional(),
    autoSuppressNoise: z.boolean().optional(),
    suppressNoiseThreshold: z.number().min(0.8).max(0.99).optional(),
    urgentSeverityThreshold: z.number().min(1.5).max(2.9).optional(),
    allowApiKeyDirectSend: z.boolean().optional(),
  })
  .strict();

export type DecisionPolicyPatchBody = z.infer<typeof decisionPolicyPatchSchema>;

export function createDecisionPolicyPatchHandler(
  deps: {
    updatePolicyFn?: typeof updateSiteInboxDecisionPolicy;
    logAuditFn?: typeof logAudit;
  } = {},
) {
  return async ({
    req,
    res,
    siteId,
    tdb,
    body,
    actor,
  }: {
    req: any;
    res: any;
    siteId: number;
    tdb: { assertSiteInOrg: (siteId: number) => Promise<void> };
    body: DecisionPolicyPatchBody;
    actor: { source?: string } | null;
  }) => {
    const updatePolicy = deps.updatePolicyFn ?? updateSiteInboxDecisionPolicy;
    const auditFn = deps.logAuditFn ?? logAudit;
    await tdb.assertSiteInOrg(siteId);
    if (
      body.allowApiKeyDirectSend !== undefined &&
      (isApiKeyRequest(req) || actor?.source !== 'browser')
    ) {
      return jsonError(res, {
        code: 'human_approval_required',
        message:
          'Changing allowApiKeyDirectSend requires an authenticated human workspace admin browser session.',
        httpStatus: 403,
      });
    }
    const policy = await updatePolicy(siteId, body);
    await auditFn({
      user: req.user,
      req,
      siteId,
      action: 'inbox.decision_policy_updated',
      targetType: 'site',
      targetId: String(siteId),
      metadata: { ...policy },
    });
    return res.status(200).json({ policy });
  };
}

export const routeHandler = defineSiteRoute(
  {
    GET: {
      scope: 'read',
      handler: async ({ res, siteId, tdb }) => {
        await tdb.assertSiteInOrg(siteId);
        const policy = await getSiteInboxDecisionPolicy(siteId);
        return res.status(200).json({ policy });
      },
    },
    PATCH: {
      scope: 'write',
      admin: true,
      body: decisionPolicyPatchSchema,
      invalidBodyCode: 'invalid_decision_policy',
      handler: createDecisionPolicyPatchHandler(),
    },
  },
  { wrapper: 'authOrToken' },
);

export const Route = createFileRoute('/api/sites/$id/inbox/decision-policy')({
  server: { handlers: allMethods(routeHandler) },
});
