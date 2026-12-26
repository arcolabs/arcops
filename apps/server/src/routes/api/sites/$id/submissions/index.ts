import { createFileRoute } from '@tanstack/react-router';
import { allMethods } from '@/server/next-shim';

import { withAuthOrToken } from '@/lib/withAuthOrToken';
import { db } from '@/lib/db';
import { directories } from '@/db/schema';
import { siteInRequestOrg } from '@/lib/db/tenant';
import { normalizeSourceDomain } from '@/lib/db/site-authority';
import {
  ensureDirectoryCampaign,
  normalizeSubmissionInput,
  DIRECTORY_UTM_MEDIUM,
} from '@/lib/directories';
import { buildCampaignUrl } from '@/lib/campaigns';
import { eq, sql } from 'drizzle-orm';

const routeHandler = withAuthOrToken(
  async function handler(req, res) {
    const siteId = Number(req.query.id);
    if (!Number.isInteger(siteId) || siteId <= 0) {
      return res.status(400).json({ error: 'Invalid site id' });
    }
    if (!(await siteInRequestOrg(req, siteId))) {
      return res.status(404).json({ error: 'Site not found' });
    }
    // Also pull primary_url + domain so GET can pre-compute a tracked URL
    // per directory. The UTM convention is deterministic, so the client
    // can copy a ready-to-paste URL before ever marking "submitted".
    const [site] = await db.execute(sql`
    SELECT s.id, s.org_id, s.domain, sp.primary_url
    FROM sites s
    LEFT JOIN site_profiles sp ON sp.site_id = s.id
    WHERE s.id = ${siteId}
  `);
    if (!site) return res.status(404).json({ error: 'Site not found' });

    if (req.method === 'GET') {
      const destination =
        (site as any).primary_url ??
        ((site as any).domain ? `https://${(site as any).domain}` : null);

      // Join directories ⟕ submissions(this site). Left join so directories
      // without a submission for this site still appear (status='planned'
      // implied).
      const rows = await db.execute(sql`
      SELECT
        d.id AS directory_id, d.slug, d.name, d.homepage_url, d.submission_url,
        d.category, d.curated_slug, d.source, d.notes AS directory_notes,
        s.id AS submission_id, s.status, s.submitted_at, s.listing_url,
        s.utm_campaign_id, s.notes AS submission_notes,
        s.created_at AS submission_created_at, s.updated_at AS submission_updated_at
      FROM directories d
      LEFT JOIN site_directory_submissions s
        ON s.directory_id = d.id AND s.site_id = ${siteId}
      WHERE d.is_active = true
      ORDER BY d.name
    `);

      const enriched = rows.map((r: any) => {
        const tracked_url = destination
          ? buildCampaignUrl({
              label: '',
              destination,
              utm_source: r.slug,
              utm_medium: DIRECTORY_UTM_MEDIUM,
            })
          : null;
        return {
          directory: {
            id: r.directory_id,
            slug: r.slug,
            name: r.name,
            homepage_url: r.homepage_url,
            submission_url: r.submission_url,
            category: r.category,
            curated_slug: r.curated_slug,
            source: r.source,
            notes: r.directory_notes,
          },
          submission: r.submission_id
            ? {
                id: r.submission_id,
                status: r.status,
                submitted_at: r.submitted_at,
                listing_url: r.listing_url,
                utm_campaign_id: r.utm_campaign_id,
                notes: r.submission_notes,
                created_at: r.submission_created_at,
                updated_at: r.submission_updated_at,
              }
            : null,
          tracked_url,
        };
      });
      return res.status(200).json({ submissions: enriched, period: req.query.period || '30d' });
    }

    if (req.method === 'POST') {
      const input = normalizeSubmissionInput(req.body);
      if (!input) return res.status(400).json({ error: 'directory_id + valid status required' });

      const [dir] = await db
        .select()
        .from(directories)
        .where(eq(directories.id, input.directory_id));
      if (!dir || !dir.isActive)
        return res.status(404).json({ error: 'Directory not found or inactive' });

      let utmCampaignId: number | null = null;
      if (input.status === 'submitted' || input.status === 'live') {
        try {
          utmCampaignId = await ensureDirectoryCampaign(siteId, dir);
        } catch (e: any) {
          return res.status(422).json({ error: e?.message || 'Failed to create campaign' });
        }
      }

      // Upsert on (site_id, directory_id).
      const submittedAt =
        input.status === 'submitted' || input.status === 'live' ? new Date() : null;
      const [row] = await db.execute(sql`
      INSERT INTO site_directory_submissions
        (site_id, directory_id, status, submitted_at, listing_url, utm_campaign_id, notes, updated_at)
      VALUES
        (${siteId}, ${input.directory_id}, ${input.status},
         ${submittedAt ? submittedAt.toISOString() : null}, ${input.listing_url}, ${utmCampaignId}, ${input.notes}, now())
      ON CONFLICT (site_id, directory_id) DO UPDATE SET
        status = EXCLUDED.status,
        submitted_at = COALESCE(site_directory_submissions.submitted_at, EXCLUDED.submitted_at),
        listing_url = EXCLUDED.listing_url,
        utm_campaign_id = COALESCE(site_directory_submissions.utm_campaign_id, EXCLUDED.utm_campaign_id),
        notes = EXCLUDED.notes,
        updated_at = now()
      RETURNING *
    `);

      // Dual-write into canonical site_authority_placements without lossily
      // collapsing verified 'lost' or 'needs_verification' back to 'submitted'.
      const siteOrgId = (site as { org_id?: string | null }).org_id ?? null;
      const siteDomain = (site as { domain?: string | null }).domain ?? '';
      const sourceDomain = normalizeSourceDomain(dir.homepageUrl);
      if (siteOrgId && sourceDomain) {
        const placementKey = `directory:${sourceDomain}`;
        const placementKind =
          dir.kind === 'registry' || dir.kind === 'article' || dir.kind === 'directory'
            ? dir.kind
            : 'directory';
        const targetUrlsJson = JSON.stringify(siteDomain ? [`https://${siteDomain}`] : []);
        const effectiveSubmittedIso = (submittedAt ?? new Date()).toISOString();
        const initialLiveIso = input.status === 'live' ? new Date().toISOString() : null;
        await db.execute(sql`
          INSERT INTO site_authority_placements (
            org_id,
            site_id,
            placement_key,
            kind,
            source_domain,
            title,
            listing_url,
            target_urls,
            status,
            link_rel,
            directory_id,
            utm_campaign_id,
            badge_required,
            notes,
            submitted_at,
            live_at,
            updated_at
          )
          VALUES (
            ${siteOrgId}::text,
            ${siteId},
            ${placementKey},
            ${placementKind},
            ${sourceDomain},
            ${dir.name},
            ${input.listing_url},
            ${targetUrlsJson}::jsonb,
            ${input.status},
            'unknown',
            ${dir.id},
            ${utmCampaignId},
            ${Boolean(dir.badgeRequired)},
            ${input.notes},
            ${effectiveSubmittedIso}::timestamptz,
            ${initialLiveIso}::timestamptz,
            now()
          )
          ON CONFLICT (site_id, placement_key) DO UPDATE SET
            directory_id = COALESCE(site_authority_placements.directory_id, EXCLUDED.directory_id),
            utm_campaign_id = COALESCE(site_authority_placements.utm_campaign_id, EXCLUDED.utm_campaign_id),
            listing_url = COALESCE(EXCLUDED.listing_url, site_authority_placements.listing_url),
            notes = COALESCE(EXCLUDED.notes, site_authority_placements.notes),
            status = CASE
              WHEN site_authority_placements.status IN ('lost', 'needs_verification')
               AND EXCLUDED.status = 'submitted'
              THEN site_authority_placements.status
              ELSE EXCLUDED.status
            END,
            live_at = CASE
              WHEN EXCLUDED.status = 'live'
              THEN COALESCE(site_authority_placements.live_at, now())
              WHEN EXCLUDED.status IN ('planned', 'submitted')
               AND site_authority_placements.status NOT IN ('lost', 'needs_verification')
              THEN NULL
              ELSE site_authority_placements.live_at
            END,
            updated_at = GREATEST(site_authority_placements.updated_at, now())
          WHERE site_authority_placements.org_id = ${siteOrgId}::text
        `);
      }

      return res.status(200).json({ submission: row });
    }

    return res.status(405).json({ error: 'Method not allowed' });
  },
  { requiredScope: { GET: 'read', POST: 'write' } },
);

export const Route = createFileRoute('/api/sites/$id/submissions/')({
  server: { handlers: allMethods(routeHandler) },
});
