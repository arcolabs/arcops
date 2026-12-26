import { createFileRoute } from '@tanstack/react-router';
import { allMethods } from '@/server/next-shim';

import { withAuthOrToken } from '@/lib/withAuthOrToken';
import { assertV2Enabled } from '@/lib/email-integrations/contracts';
import { listEmailChannels } from '@/lib/email-integrations/channels';
import { getEffectiveEmailRouting } from '@/lib/email-integrations/effective-routing';
import { emailIntegrationErrorResponse, parseSiteId } from '@/lib/email-integrations/http';

const routeHandler = withAuthOrToken(
  async function handler(req, res) {
    if (req.method !== 'GET') {
      res.setHeader('Allow', 'GET');
      return res.status(405).json({ error: 'Method not allowed' });
    }
    const siteId = parseSiteId(req.query.id);
    if (!siteId) return res.status(400).json({ error: 'Invalid site id' });
    try {
      assertV2Enabled();
      const [channels, effectiveRouting] = await Promise.all([
        listEmailChannels(req.org.orgId, siteId),
        getEffectiveEmailRouting(req.org.orgId, siteId),
      ]);
      return res.status(200).json({ channels, effective_routing: effectiveRouting });
    } catch (error) {
      return emailIntegrationErrorResponse(res, error);
    }
  },
  { requiredScope: 'read' },
);

export const Route = createFileRoute('/api/sites/$id/email/channels/')({
  server: { handlers: allMethods(routeHandler) },
});
