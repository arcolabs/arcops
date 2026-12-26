import { createFileRoute } from '@tanstack/react-router';
import { allMethods } from '@/server/next-shim';

import { withAuthOrToken } from '@/lib/withAuthOrToken';
import { logAudit } from '@/lib/audit';
import { requireCurrentOrgAdminActor, workspaceAdminRequired } from '@/lib/org-admin';
import {
  assertV2Enabled,
  emailChannelInputSchema,
  emailDirectionSchema,
  EmailIntegrationError,
} from '@/lib/email-integrations/contracts';
import { saveEmailChannelDraft } from '@/lib/email-integrations/channels';
import { emailIntegrationErrorResponse, parseSiteId } from '@/lib/email-integrations/http';

const routeHandler = withAuthOrToken(
  async function handler(req, res) {
    if (req.method !== 'PUT') {
      res.setHeader('Allow', 'PUT');
      return res.status(405).json({ error: 'Method not allowed' });
    }
    const actor = await requireCurrentOrgAdminActor(req);
    if (!actor) return workspaceAdminRequired(res);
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
      const direction = parsedDirection.data;
      const parsed = emailChannelInputSchema.safeParse(req.body);
      if (!parsed.success) {
        throw new EmailIntegrationError(
          'email_channel_invalid',
          parsed.error.issues[0]?.message || 'Invalid email channel.',
          422,
        );
      }
      const channel = await saveEmailChannelDraft({
        orgId: actor.orgId,
        siteId,
        direction,
        value: parsed.data,
        auditActor: {
          userId: req.user.userId,
          email: req.user.email,
        },
      });
      void logAudit({
        req,
        siteId,
        action: 'email.channel_saved',
        targetType: 'email_site_channel',
        targetId: channel.channel_uid,
        metadata: { direction, provider: channel.provider, address: channel.address },
      });
      return res.status(200).json({ channel });
    } catch (error) {
      return emailIntegrationErrorResponse(res, error);
    }
  },
  { requiredScope: 'write' },
);

export const Route = createFileRoute('/api/sites/$id/email/channels/$direction/')({
  server: { handlers: allMethods(routeHandler) },
});
