import { createFileRoute } from '@tanstack/react-router';
import { allMethods } from '@/server/next-shim';

import { withAuth } from '@/lib/withAuth';
import { logAudit } from '@/lib/audit';
import { requireCurrentOrgAdminActor, workspaceAdminRequired } from '@/lib/org-admin';
import {
  assertV2Enabled,
  emailProviderSchema,
  legacyEmailAdoptionSchema,
  EmailIntegrationError,
} from '@/lib/email-integrations/contracts';
import { adoptLegacyEmailCredentials } from '@/lib/email-integrations/legacy-adoption';
import { emailIntegrationErrorResponse } from '@/lib/email-integrations/http';

const routeHandler = withAuth(async function handler(req, res) {
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    return res.status(405).json({ error: 'Method not allowed' });
  }
  const actor = await requireCurrentOrgAdminActor(req);
  if (!actor) return workspaceAdminRequired(res);
  try {
    assertV2Enabled();
    const provider = emailProviderSchema.safeParse(req.query.provider);
    const body = legacyEmailAdoptionSchema.safeParse(req.body);
    if (!provider.success || !body.success) {
      throw new EmailIntegrationError(
        'legacy_adoption_invalid',
        'A source site, confirmed shared site list, and confirm=true are required.',
        422,
      );
    }
    const result = await adoptLegacyEmailCredentials({
      orgId: actor.orgId,
      userId: actor.baUserId,
      provider: provider.data,
      sourceSiteId: body.data.source_site_id,
      sharedSiteIds: body.data.shared_site_ids,
    });
    void logAudit({
      req,
      action: 'email.connection_legacy_adopted',
      targetType: 'email_provider_connection',
      targetId: result.connection.connection_uid,
      metadata: {
        provider: provider.data,
        source_site_id: body.data.source_site_id,
        shared_site_ids: body.data.shared_site_ids,
        adopted_sites: result.adopted_sites.map((site) => ({
          id: site.id,
          directions: site.directions,
        })),
      },
    });
    return res.status(200).json(result);
  } catch (error) {
    return emailIntegrationErrorResponse(res, error);
  }
});

export const Route = createFileRoute('/api/email/connections/$provider/adopt-legacy')({
  server: { handlers: allMethods(routeHandler) },
});
