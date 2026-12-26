import { createFileRoute } from '@tanstack/react-router';
import { z } from 'zod';

import { logAudit } from '@/lib/audit';
import {
  getSiteInboxDecisionPolicy,
  updateSiteInboxDecisionPolicy,
} from '@/lib/inbox-decision-policy';
import { defineSiteRoute } from '@/lib/site-route';
import { allMethods } from '@/server/next-shim';

// Tolerant schema so bodyless cross-tenant probes hit the 404 tenant bind first.
const decisionPolicyPatchSchema = z
  .object({
    profile: z.enum(['off', 'lead_gen', 'saas_support']).optional(),
    autoSuppressNoise: z.boolean().optional(),
    suppressNoiseThreshold: z.number().min(0.8).max(0.99).optional(),
    urgentSeverityThreshold: z.number().min(1.5).max(2.9).optional(),
  })
  .strict();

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
      handler: async ({ req, res, siteId, tdb, body }) => {
        await tdb.assertSiteInOrg(siteId);
        const policy = await updateSiteInboxDecisionPolicy(siteId, body);
        void logAudit({
          user: req.user,
          req,
          siteId,
          action: 'inbox.decision_policy_updated',
          targetType: 'site',
          targetId: String(siteId),
          metadata: { ...policy },
        });
        return res.status(200).json({ policy });
      },
    },
  },
  { wrapper: 'authOrToken' },
);

export const Route = createFileRoute('/api/sites/$id/inbox/decision-policy')({
  server: { handlers: allMethods(routeHandler) },
});
