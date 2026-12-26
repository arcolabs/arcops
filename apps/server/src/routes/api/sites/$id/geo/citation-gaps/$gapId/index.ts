import { createFileRoute } from '@tanstack/react-router';
import { z } from 'zod';
import { badRequest, methodNotAllowed } from '@/lib/api-error';
import { withTenant } from '@/lib/db/tenant';
import { updateCitationGapStatus } from '@/lib/geo/service';
import { withAuthOrToken } from '@/lib/withAuthOrToken';
import { allMethods } from '@/server/next-shim';

const patchSchema = z.object({
  status: z.enum(['open', 'promoted', 'dismissed', 'resolved']),
});

const routeHandler = withAuthOrToken(
  async function handler(req: any, res: any) {
    if (req.method !== 'PATCH') return methodNotAllowed(res, ['PATCH']);
    if (req.shareLink) {
      return res.status(403).json({ error: 'Shared report links are read-only.' });
    }
    const siteId = Number(req.query.id);
    const gapId = Number(req.query.gapId);
    if (!Number.isFinite(siteId) || siteId <= 0 || !Number.isFinite(gapId) || gapId <= 0) {
      return res.status(400).json({ error: 'Invalid site or gap id' });
    }
    const parsed = patchSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      return badRequest(res, {
        code: 'invalid_gap_status',
        message: parsed.error.issues[0]?.message ?? 'Invalid gap status.',
      });
    }

    return withTenant(req, res, async (tdb) => {
      const updated = await updateCitationGapStatus(tdb, siteId, gapId, parsed.data.status);
      if (!updated) return res.status(404).json({ error: 'Citation gap not found' });
      return res.status(200).json({ gap: updated });
    });
  },
  { requiredScope: { PATCH: 'write' } },
);

export const Route = createFileRoute('/api/sites/$id/geo/citation-gaps/$gapId/')({
  server: { handlers: allMethods(routeHandler) },
});
