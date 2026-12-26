import { createFileRoute } from '@tanstack/react-router';
import { methodNotAllowed } from '@/lib/api-error';
import { withTenant } from '@/lib/db/tenant';
import { promoteCitationGapToPlacement } from '@/lib/geo/service';
import { withAuthOrToken } from '@/lib/withAuthOrToken';
import { allMethods } from '@/server/next-shim';

const routeHandler = withAuthOrToken(
  async function handler(req: any, res: any) {
    if (req.method !== 'POST') return methodNotAllowed(res, ['POST']);
    if (req.shareLink) {
      return res.status(403).json({ error: 'Shared report links are read-only.' });
    }
    const siteId = Number(req.query.id);
    const gapId = Number(req.query.gapId);
    if (!Number.isFinite(siteId) || siteId <= 0 || !Number.isFinite(gapId) || gapId <= 0) {
      return res.status(400).json({ error: 'Invalid site or gap id' });
    }

    return withTenant(req, res, async (tdb) => {
      try {
        const result = await promoteCitationGapToPlacement(tdb, siteId, gapId);
        return res.status(200).json(result);
      } catch (err) {
        if (err instanceof Error && err.message === 'gap_not_found') {
          return res.status(404).json({ error: 'Citation gap not found' });
        }
        throw err;
      }
    });
  },
  { requiredScope: { POST: 'write' } },
);

export const Route = createFileRoute('/api/sites/$id/geo/citation-gaps/$gapId/promote')({
  server: { handlers: allMethods(routeHandler) },
});
