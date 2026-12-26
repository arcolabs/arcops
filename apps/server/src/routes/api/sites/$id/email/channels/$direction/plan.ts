import { createFileRoute } from '@tanstack/react-router';
import { allMethods } from '@/server/next-shim';

import { withAuthOrToken } from '@/lib/withAuthOrToken';
import {
  assertV2Enabled,
  emailChannelPlanInputSchema,
  emailDirectionSchema,
  EmailIntegrationError,
} from '@/lib/email-integrations/contracts';
import { emailWebhookBaseUrl, getEmailProvisionPlan } from '@/lib/email-integrations/channels';
import { emailIntegrationErrorResponse, parseSiteId } from '@/lib/email-integrations/http';

const routeHandler = withAuthOrToken(
  async function handler(req, res) {
    if (req.method !== 'POST') {
      res.setHeader('Allow', 'POST');
      return res.status(405).json({ error: 'Method not allowed' });
    }
    const siteId = parseSiteId(req.query.id);
    if (!siteId) return res.status(400).json({ error: 'Invalid site id' });
    try {
      assertV2Enabled();
      const parsedDirection = emailDirectionSchema.safeParse(req.query.direction);
      if (!parsedDirection.success) {
        throw new EmailIntegrationError(
          'email_direction_invalid',
          'Email direction is invalid.',
          400,
        );
      }
      const rawBody =
        req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : {};
      const parsedBody = emailChannelPlanInputSchema.safeParse(rawBody);
      if (!parsedBody.success) {
        throw new EmailIntegrationError(
          'email_plan_invalid',
          parsedBody.error.issues[0]?.message || 'Invalid plan request.',
          422,
        );
      }
      const result = await getEmailProvisionPlan({
        orgId: req.org.orgId,
        siteId,
        direction: parsedDirection.data,
        baseUrl: emailWebhookBaseUrl(req),
        connectionUid: parsedBody.data.connection_uid,
      });
      return res.status(200).json(result);
    } catch (error) {
      return emailIntegrationErrorResponse(res, error);
    }
  },
  { requiredScope: 'read' },
);

export const Route = createFileRoute('/api/sites/$id/email/channels/$direction/plan')({
  server: { handlers: allMethods(routeHandler) },
});
