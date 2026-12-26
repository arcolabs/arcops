import { createFileRoute } from '@tanstack/react-router';
import { allMethods } from '@/server/next-shim';

import { withAuthOrToken } from '@/lib/withAuthOrToken';
import { platformAdminRequired, requirePlatformAdminActor } from '@/lib/org-admin';
import { db } from '@/lib/db';
import { directories } from '@/db/schema';
import { eq } from 'drizzle-orm';

type DirectoriesCollectionDeps = {
  requirePlatformAdminActorFn?: typeof requirePlatformAdminActor;
  dbClient?: typeof db;
};

export function createDirectoriesCollectionHandler(deps: DirectoriesCollectionDeps = {}) {
  const requireAdmin = deps.requirePlatformAdminActorFn ?? requirePlatformAdminActor;
  const dbClient = deps.dbClient ?? db;

  return async function handler(req: any, res: any) {
    if (req.method === 'GET') {
      const rows = await dbClient
        .select()
        .from(directories)
        .where(eq(directories.isActive, true))
        .orderBy(directories.name);
      return res.status(200).json({ directories: rows });
    }

    if (req.method === 'POST') {
      // Global shared catalog: ordinary tenant write tokens cannot add entries.
      if (!(await requireAdmin(req))) {
        return platformAdminRequired(res);
      }

      const { slug, name, homepage_url, submission_url, category, notes } = req.body || {};
      if (!slug || !name || !homepage_url) {
        return res.status(400).json({ error: 'slug, name, homepage_url required' });
      }
      if (!/^[a-z0-9-]+$/.test(String(slug))) {
        return res.status(400).json({ error: 'slug must match ^[a-z0-9-]+$' });
      }
      try {
        const [created] = await dbClient
          .insert(directories)
          .values({
            slug: String(slug),
            name: String(name),
            homepageUrl: String(homepage_url),
            submissionUrl: submission_url ? String(submission_url) : null,
            category: category ? String(category) : null,
            source: 'manual',
            notes: notes ? String(notes) : null,
          })
          .returning();
        return res.status(201).json({ directory: created });
      } catch (e: any) {
        if (String(e?.message || '').includes('unique')) {
          return res.status(409).json({ error: 'slug already exists' });
        }
        throw e;
      }
    }

    return res.status(405).json({ error: 'Method not allowed' });
  };
}

export const directoriesCollectionHandler = createDirectoriesCollectionHandler();

const routeHandler = withAuthOrToken(directoriesCollectionHandler, {
  requiredScope: { GET: 'read', POST: 'write' },
});

export const Route = createFileRoute('/api/directories/')({
  server: { handlers: allMethods(routeHandler) },
});
