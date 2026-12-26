import { createFileRoute } from '@tanstack/react-router';
import { allMethods } from '@/server/next-shim';

import { withAuthOrToken } from '@/lib/withAuthOrToken';
import { logAudit } from '@/lib/audit';
import { requireCurrentOrgAdminActor, workspaceAdminRequired } from '@/lib/org-admin';
import {
  assertV2Enabled,
  EmailIntegrationError,
  emailReceiveAddressInputSchema,
} from '@/lib/email-integrations/contracts';
import {
  addReceiveAddress,
  listReceiveAddressesForChannel,
  publicReceiveAddress,
  resolveReceiveChannelForSite,
} from '@/lib/email-integrations/addresses';
import { emailIntegrationErrorResponse, parseSiteId } from '@/lib/email-integrations/http';

const routeHandler = withAuthOrToken(
  async function handler(req, res) {
    const siteId = parseSiteId(req.query.id);
    if (!siteId) return res.status(400).json({ error: 'Invalid site id' });
    try {
      assertV2Enabled();
      const channel = await resolveReceiveChannelForSite(req.org.orgId, siteId);
      if (req.method === 'GET') {
        const rows = await listReceiveAddressesForChannel(req.org.orgId, channel.channelId);
        return res.status(200).json({ addresses: rows.map(publicReceiveAddress) });
      }
      if (req.method === 'POST') {
        const actor = await requireCurrentOrgAdminActor(req);
        if (!actor) return workspaceAdminRequired(res);
        const parsed = emailReceiveAddressInputSchema.safeParse(req.body);
        if (!parsed.success) {
          throw new EmailIntegrationError(
            'receive_address_invalid',
            parsed.error.issues[0]?.message || 'Enter a valid address prefix.',
            422,
          );
        }
        const address = await addReceiveAddress({
          orgId: actor.orgId,
          siteId,
          channelId: channel.channelId,
          connectionId: channel.connectionId,
          localPart: parsed.data.local_part,
          auditActor: { userId: req.user.userId, email: req.user.email },
        });
        void logAudit({
          req,
          siteId,
          action: 'email.receive_address_added',
          targetType: 'email_receive_address',
          targetId: address.address_uid,
          metadata: { address: address.address },
        });
        return res.status(201).json({ address });
      }
      res.setHeader('Allow', 'GET, POST');
      return res.status(405).json({ error: 'Method not allowed' });
    } catch (error) {
      return emailIntegrationErrorResponse(res, error);
    }
  },
  { requiredScope: 'write' },
);

export const Route = createFileRoute('/api/sites/$id/email/channels/receive/addresses/')({
  server: { handlers: allMethods(routeHandler) },
});
