import { createFileRoute } from '@tanstack/react-router';
import { allMethods } from '@/server/next-shim';

import { withAuthOrToken } from '@/lib/withAuthOrToken';
import { logAudit } from '@/lib/audit';
import { requireCurrentOrgAdminActor, workspaceAdminRequired } from '@/lib/org-admin';
import {
  assertV2Enabled,
  EmailIntegrationError,
  emailReceiveAddressDesiredSchema,
} from '@/lib/email-integrations/contracts';
import {
  resolveReceiveChannelForSite,
  setReceiveAddressDesired,
} from '@/lib/email-integrations/addresses';
import { emailIntegrationErrorResponse, parseSiteId } from '@/lib/email-integrations/http';

const routeHandler = withAuthOrToken(
  async function handler(req, res) {
    if (req.method !== 'PATCH') {
      res.setHeader('Allow', 'PATCH');
      return res.status(405).json({ error: 'Method not allowed' });
    }
    const actor = await requireCurrentOrgAdminActor(req);
    if (!actor) return workspaceAdminRequired(res);
    const siteId = parseSiteId(req.query.id);
    if (!siteId) return res.status(400).json({ error: 'Invalid site id' });
    const addressUid = String(req.query.addressUid ?? '');
    if (!/^ear_[A-Za-z0-9_-]{1,200}$/.test(addressUid)) {
      return res.status(400).json({ error: 'Invalid address' });
    }
    try {
      assertV2Enabled();
      const channel = await resolveReceiveChannelForSite(actor.orgId, siteId);
      const parsed = emailReceiveAddressDesiredSchema.safeParse(req.body);
      if (!parsed.success) {
        throw new EmailIntegrationError(
          'receive_address_invalid',
          'A desired_enabled boolean is required.',
          422,
        );
      }
      const address = await setReceiveAddressDesired({
        orgId: actor.orgId,
        siteId,
        channelId: channel.channelId,
        connectionId: channel.connectionId,
        addressUid,
        desiredEnabled: parsed.data.desired_enabled,
        auditActor: { userId: req.user.userId, email: req.user.email },
      });
      void logAudit({
        req,
        siteId,
        action: 'email.receive_address_desired_changed',
        targetType: 'email_receive_address',
        targetId: addressUid,
        metadata: { desired_enabled: parsed.data.desired_enabled },
      });
      return res.status(200).json({ address });
    } catch (error) {
      return emailIntegrationErrorResponse(res, error);
    }
  },
  { requiredScope: 'write' },
);

export const Route = createFileRoute('/api/sites/$id/email/channels/receive/addresses/$addressUid')(
  {
    server: { handlers: allMethods(routeHandler) },
  },
);
