import { createFileRoute } from '@tanstack/react-router';
import { allMethods } from '@/server/next-shim';

import { withAuthOrToken } from '@/lib/withAuthOrToken';
import { siteInRequestOrg } from '@/lib/db/tenant';
import { getGscSiteDoctor } from '@/lib/gsc';

const routeHandler = withAuthOrToken(async function handler(req, res) {
  if (req.method !== 'GET') {
    res.setHeader('Allow', 'GET');
    return res.status(405).json({ error: 'Method not allowed' });
  }
  const siteId = Number(req.query.id);
  if (!Number.isInteger(siteId) || siteId <= 0)
    return res.status(400).json({ error: 'Invalid site id' });
  if (!(await siteInRequestOrg(req, siteId))) {
    return res.status(404).json({ error: 'Site not found' });
  }
  const doctor = await getGscSiteDoctor(siteId);
  if (!doctor) return res.status(404).json({ error: 'Site not found' });
  return res.status(200).json(doctor);
});

export const Route = createFileRoute('/api/sites/$id/gsc/doctor')({
  server: { handlers: allMethods(routeHandler) },
});
