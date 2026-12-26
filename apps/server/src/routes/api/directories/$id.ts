import { createFileRoute } from '@tanstack/react-router';
import { allMethods } from '@/server/next-shim';

import { withAuthOrToken } from '@/lib/withAuthOrToken';
import { platformAdminRequired, requirePlatformAdminActor } from '@/lib/org-admin';
import { db } from '@/lib/db';
import { directories } from '@/db/schema';
import { eq } from 'drizzle-orm';

type DirectoryItemDeps = {
  requirePlatformAdminActorFn?: typeof requirePlatformAdminActor;
  dbClient?: typeof db;
};

export function createDirectoryItemHandler(deps: DirectoryItemDeps = {}) {
  const requireAdmin = deps.requirePlatformAdminActorFn ?? requirePlatformAdminActor;
  const dbClient = deps.dbClient ?? db;

  return async function handler(req: any, res: any) {
    if (req.method !== 'PUT' && req.method !== 'DELETE') {
      return res.status(405).json({ error: 'Method not allowed' });
    }

    // Global shared catalog: ordinary tenant write tokens cannot edit or soft-delete entries.
    if (!(await requireAdmin(req))) {
      return platformAdminRequired(res);
    }

    const id = Number(req.query.id);
    if (!Number.isInteger(id) || id <= 0) {
      return res.status(400).json({ error: 'Invalid directory id' });
    }

    if (req.method === 'PUT') {
      const { name, homepage_url, submission_url, category, notes, is_active } = req.body || {};
      const patch: any = { updatedAt: new Date() };
      if (name !== undefined) patch.name = String(name);
      if (homepage_url !== undefined) patch.homepageUrl = String(homepage_url);
      if (submission_url !== undefined)
        patch.submissionUrl = submission_url ? String(submission_url) : null;
      if (category !== undefined) patch.category = category ? String(category) : null;
      if (notes !== undefined) patch.notes = notes ? String(notes) : null;
      if (is_active !== undefined) patch.isActive = Boolean(is_active);
      const [updated] = await dbClient
        .update(directories)
        .set(patch)
        .where(eq(directories.id, id))
        .returning();
      if (!updated) return res.status(404).json({ error: 'Directory not found' });
      return res.status(200).json({ directory: updated });
    }

    // Soft-delete (preserve history in submissions).
    const [updated] = await dbClient
      .update(directories)
      .set({ isActive: false, updatedAt: new Date() })
      .where(eq(directories.id, id))
      .returning();
    if (!updated) return res.status(404).json({ error: 'Directory not found' });
    return res.status(200).json({ directory: updated });
  };
}

export const directoryItemHandler = createDirectoryItemHandler();

const routeHandler = withAuthOrToken(directoryItemHandler, {
  requiredScope: { PUT: 'write', DELETE: 'write' },
});

export const Route = createFileRoute('/api/directories/$id')({
  server: { handlers: allMethods(routeHandler) },
});
