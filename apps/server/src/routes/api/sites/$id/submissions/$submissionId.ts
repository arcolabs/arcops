import { createFileRoute } from '@tanstack/react-router';
import { allMethods } from '@/server/next-shim';

import { withAuthOrToken } from '@/lib/withAuthOrToken';
import { db } from '@/lib/db';
import { siteInRequestOrg } from '@/lib/db/tenant';
import { directories, siteDirectorySubmissions } from '@/db/schema';
import { ensureDirectoryCampaign, normalizeSubmissionInput } from '@/lib/directories';
import { and, eq, sql } from 'drizzle-orm';

const routeHandler = withAuthOrToken(
  async function handler(req, res) {
    const siteId = Number(req.query.id);
    const submissionId = Number(req.query.submissionId);
    if (!Number.isInteger(siteId) || !Number.isInteger(submissionId)) {
      return res.status(400).json({ error: 'Invalid ids' });
    }
    if (!(await siteInRequestOrg(req, siteId))) {
      return res.status(404).json({ error: 'Site not found' });
    }

    const [existing] = await db
      .select()
      .from(siteDirectorySubmissions)
      .where(
        and(
          eq(siteDirectorySubmissions.id, submissionId),
          eq(siteDirectorySubmissions.siteId, siteId),
        ),
      );
    if (!existing) return res.status(404).json({ error: 'Submission not found' });

    if (req.method === 'PUT') {
      // directory_id on an existing submission is immutable — spread req.body
      // FIRST so directoryId from the row always wins over any client-sent
      // value.
      const input = normalizeSubmissionInput({
        ...req.body,
        directory_id: existing.directoryId,
      });
      if (!input) return res.status(400).json({ error: 'Invalid payload' });

      let utmCampaignId = existing.utmCampaignId;
      if (!utmCampaignId && (input.status === 'submitted' || input.status === 'live')) {
        const [dir] = await db
          .select()
          .from(directories)
          .where(eq(directories.id, existing.directoryId));
        if (dir) utmCampaignId = await ensureDirectoryCampaign(siteId, dir);
      }

      const submittedAt =
        existing.submittedAt ??
        (input.status === 'submitted' || input.status === 'live' ? new Date() : null);

      const [updated] = await db
        .update(siteDirectorySubmissions)
        .set({
          status: input.status,
          submittedAt,
          listingUrl: input.listing_url,
          utmCampaignId,
          notes: input.notes,
          updatedAt: new Date(),
        })
        .where(
          and(
            eq(siteDirectorySubmissions.id, submissionId),
            eq(siteDirectorySubmissions.siteId, siteId),
          ),
        )
        .returning();
      return res.status(200).json({ submission: updated });
    }

    if (req.method === 'DELETE') {
      await db
        .delete(siteDirectorySubmissions)
        .where(
          and(
            eq(siteDirectorySubmissions.id, submissionId),
            eq(siteDirectorySubmissions.siteId, siteId),
          ),
        );
      return res.status(204).end();
    }

    return res.status(405).json({ error: 'Method not allowed' });
  },
  { requiredScope: { PUT: 'write', DELETE: 'write' } },
);

export const Route = createFileRoute('/api/sites/$id/submissions/$submissionId')({
  server: { handlers: allMethods(routeHandler) },
});
