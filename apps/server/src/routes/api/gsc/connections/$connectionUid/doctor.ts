import { createFileRoute } from '@tanstack/react-router';
import { allMethods } from '@/server/next-shim';

import { withAuthOrToken } from '@/lib/withAuthOrToken';
import { getGscWorkspaceDoctor } from '@/lib/gsc';

const routeHandler = withAuthOrToken(async function handler(req, res) {
  if (req.method !== 'GET') {
    res.setHeader('Allow', 'GET');
    return res.status(405).json({ error: 'Method not allowed' });
  }
  const orgId = req.org?.orgId;
  if (!orgId) return res.status(401).json({ error: 'Tenant context required' });
  const doctor = await getGscWorkspaceDoctor(orgId, String(req.query.connectionUid));
  if (!doctor) return res.status(404).json({ error: 'Google workspace connection not found' });
  return res.status(200).json(doctor);
});

export const Route = createFileRoute('/api/gsc/connections/$connectionUid/doctor')({
  server: { handlers: allMethods(routeHandler) },
});
