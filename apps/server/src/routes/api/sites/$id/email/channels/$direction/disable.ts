import { createFileRoute } from '@tanstack/react-router';
import { allMethods } from '@/server/next-shim';

import { withAuthOrToken } from '@/lib/withAuthOrToken';
import { logAudit } from '@/lib/audit';
import { requireCurrentOrgAdminActor, workspaceAdminRequired } from '@/lib/org-admin';
import {
  assertV2Enabled,
  emailDirectionSchema,
  EmailIntegrationError,
} from '@/lib/email-integrations/contracts';
import { disableEmailChannel } from '@/lib/email-integrations/channels';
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
      if (!direction.success) {
        throw new EmailIntegrationError(
          'email_direction_invalid',
          'Email direction is invalid.',
          400,
        );
      }
      const channel = await disableEmailChannel(actor.orgId, siteId, direction.data);
      void logAudit({
        req,
        siteId,
        action: 'email.channel_disabled',
        targetType: 'email_site_channel',
        targetId: channel.channel_uid,
        metadata: { direction: direction.data, provider: channel.provider },
      });
      return res.status(200).json({ channel });
    } catch (error) {
      return emailIntegrationErrorResponse(res, error);
    }
  },
  { requiredScope: 'write' },
);

export const Route = createFileRoute('/api/sites/$id/email/channels/$direction/disable')({
  server: { handlers: allMethods(routeHandler) },
});
