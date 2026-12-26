import { createFileRoute } from '@tanstack/react-router';
import { allMethods } from '@/server/next-shim';

import { withAuthOrToken } from '@/lib/withAuthOrToken';
import { logAudit, logAuditRequired } from '@/lib/audit';
import { requireCurrentOrgAdminActor, workspaceAdminRequired } from '@/lib/org-admin';
import {
  assertV2Enabled,
  emailDirectionSchema,
  emailProvisionInputSchema,
  EmailIntegrationError,
} from '@/lib/email-integrations/contracts';
import { emailWebhookBaseUrl, provisionEmailChannel } from '@/lib/email-integrations/channels';
import { emailIntegrationErrorResponse, parseSiteId } from '@/lib/email-integrations/http';

const routeHandler = withAuthOrToken(
  async function handler(req, res) {
    if (req.method !== 'POST') {
      res.setHeader('Allow', 'POST');
      return res.status(405).json({ error: 'Method not allowed' });
    }
    const actor = await requireCurrentOrgAdminActor(req);
    if (!actor) return workspaceAdminRequired(res);
    const siteId = parseSiteId(req.query.id);
    if (!siteId) return res.status(400).json({ error: 'Invalid site id' });
    try {
      assertV2Enabled();
      const direction = emailDirectionSchema.safeParse(req.query.direction);
      const body = emailProvisionInputSchema.safeParse(req.body);
      if (!direction.success || !body.success) {
        throw new EmailIntegrationError(
          'email_provision_invalid',
          'A confirmed plan hash is required.',
          422,
        );
      }
      const result = await provisionEmailChannel({
        orgId: actor.orgId,
        siteId,
        direction: direction.data,
        baseUrl: emailWebhookBaseUrl(req),
        planHash: body.data.plan_hash,
        planExpiresAt: body.data.plan_expires_at,
        replaceExistingRoute: body.data.replace_existing_route,
        connectionUid: body.data.connection_uid,
        onRouteReplacementEvent: async (event) => {
          const auditInput = {
            req,
            siteId,
            action: `email.cloudflare_route_replacement_${event.outcome}`,
            targetType: 'cloudflare_email_routing_rule',
            targetId: event.ruleId,
            metadata: {
              previous_rule: event.previousRule,
              target_destination: event.targetDestination,
              ...(event.rollback ? { rollback: event.rollback } : {}),
            },
          };
          if (event.outcome === 'attempted') {
            await logAuditRequired(auditInput);
          } else {
            await logAudit(auditInput);
          }
        },
      });
      void logAudit({
        req,
        siteId,
        action: 'email.channel_provisioned',
        targetType: 'email_site_channel',
        targetId: result.channel.channel_uid,
        metadata: {
          direction: direction.data,
          provider: result.channel.provider,
          plan_hash: result.applied_plan_hash,
          replaced_existing_route: result.route_replacement !== null,
          ...(result.route_replacement ? { route_replacement: result.route_replacement } : {}),
        },
      });
      return res.status(200).json(result);
    } catch (error) {
      return emailIntegrationErrorResponse(res, error);
    }
  },
  { requiredScope: 'write' },
);

export const Route = createFileRoute('/api/sites/$id/email/channels/$direction/provision')({
  server: { handlers: allMethods(routeHandler) },
});
