import { createFileRoute } from '@tanstack/react-router';
import { allMethods } from '@/server/next-shim';
import { withAuthOrToken } from '@/lib/withAuthOrToken';
import { siteInRequestOrg } from '@/lib/db/tenant';
import { getBingDoctor } from '@/lib/bing';
import { parsePositiveSiteId, bingIntegrationErrorResponse } from '@/lib/bing-http';

const routeHandler = withAuthOrToken(async function handler(req, res) {
  if (req.method !== 'GET') return res.status(405).json({ error: 'Method not allowed' });
  const siteId = parsePositiveSiteId(req.query.id);
  if (!siteId) return res.status(400).json({ error: 'Invalid site id' });
  if (!(await siteInRequestOrg(req, siteId)))
    return res.status(404).json({ error: 'Site not found' });
  try {
    const doctor = await getBingDoctor(siteId);
    if (!doctor) return res.status(404).json({ error: 'Site not found' });
    if ((req as any).shareLink) {
      return res.status(200).json({
        ...doctor,
        grant_uid: null,
        grant: {
          ...doctor.grant,
          authorization_version: null,
        },
        binding: {
          ...doctor.binding,
          binding_version: null,
        },
        health: {
          ...doctor.health,
          error: null,
        },
      });
    }
    return res.status(200).json(doctor);
  } catch (error) {
    return bingIntegrationErrorResponse(res, error);
  }
});

export const Route = createFileRoute('/api/sites/$id/bing/doctor')({
  server: { handlers: allMethods(routeHandler) },
});
