import { db } from './db';
import { campaigns, siteProfiles, sites } from '@/db/schema';
import { and, eq, isNull, sql } from 'drizzle-orm';

export type SubmissionStatus = 'planned' | 'submitted' | 'live' | 'rejected';

export const DIRECTORY_UTM_MEDIUM = 'directory';

// Find an existing campaign matching the directory UTM convention for
// this site, or create a new one. Returns campaign.id. Idempotent.
//
// Convention: utm_source = directory.slug, utm_medium = 'directory'.
// utm_campaign is intentionally NULL — it would be redundant with
// utm_source (one directory = one source = one campaign), and dropping
// it makes the tracked URL ~20 chars shorter when pasted into directory
// submission forms.
export async function ensureDirectoryCampaign(
  siteId: number,
  directory: { slug: string; name: string },
): Promise<number> {
  const utmSource = directory.slug;
  const utmMedium = DIRECTORY_UTM_MEDIUM;

  const existing = await db
    .select({ id: campaigns.id })
    .from(campaigns)
    .where(
      and(
        eq(campaigns.siteId, siteId),
        eq(campaigns.utmSource, utmSource),
        eq(campaigns.utmMedium, utmMedium),
        isNull(campaigns.utmCampaign),
        isNull(campaigns.archivedAt),
      ),
    )
    .limit(1);
  if (existing.length > 0) return existing[0].id;

  // Destination: prefer site_profile.primary_url, fall back to
  // https://{sites.domain}. If we can't determine one, error — caller
  // should surface this.
  const [profileRow] = await db
    .select({ primaryUrl: siteProfiles.primaryUrl, domain: sites.domain })
    .from(sites)
    .leftJoin(siteProfiles, eq(siteProfiles.siteId, sites.id))
    .where(eq(sites.id, siteId));
  if (!profileRow) throw new Error(`Site ${siteId} not found`);
  const destination =
    profileRow.primaryUrl ?? (profileRow.domain ? `https://${profileRow.domain}` : null);
  if (!destination) {
    throw new Error(
      `Site ${siteId} has no domain or primary_url — set one before auto-creating a directory campaign`,
    );
  }

  const [created] = await db
    .insert(campaigns)
    .values({
      siteId,
      label: `Submit to ${directory.name}`,
      destination,
      utmSource,
      utmMedium,
      // utmCampaign intentionally omitted — see header comment.
    })
    .returning({ id: campaigns.id });
  return created.id;
}

// Normalize a user-provided submission payload. Empty strings → null.
export function normalizeSubmissionInput(input: any): {
  directory_id: number;
  status: SubmissionStatus;
  listing_url: string | null;
  notes: string | null;
} | null {
  if (!input || typeof input !== 'object') return null;
  const dirId = Number(input.directory_id);
  if (!Number.isInteger(dirId) || dirId <= 0) return null;
  const status = String(input.status || 'planned') as SubmissionStatus;
  if (!['planned', 'submitted', 'live', 'rejected'].includes(status)) return null;
  const opt = (v: any) => {
    const s = String(v ?? '').trim();
    return s === '' ? null : s;
  };
  return {
    directory_id: dirId,
    status,
    listing_url: opt(input.listing_url),
    notes: opt(input.notes),
  };
}
