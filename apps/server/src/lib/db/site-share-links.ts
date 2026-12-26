import crypto from 'node:crypto';
import { and, eq, isNull, sql } from 'drizzle-orm';
import { siteProfiles, sites } from '@/db/schema';
import {
  DEFAULT_SHARE_LINK_SECTIONS,
  SHAREABLE_ANALYTICS_SECTIONS,
  SHARE_LINK_RANGES,
  isShareLinkExpired,
  maskCustomerEmail,
  parseShareTokenSiteId,
  shareLinkAllowsSection,
  shouldMaskShareEmails,
  type ResolvedShareLink,
  type ResolvedShareSite,
  type ShareableAnalyticsSection,
  type SiteShareLink,
  type SiteShareLinkRange,
} from '@/lib/share-links-shared';
import { TenantError, type RawDb, type TenantScope } from './internal';

export {
  DEFAULT_SHARE_LINK_SECTIONS,
  SHAREABLE_ANALYTICS_SECTIONS,
  SHARE_LINK_RANGES,
  isShareLinkExpired,
  maskCustomerEmail,
  parseShareTokenSiteId,
  shareLinkAllowsSection,
  shouldMaskShareEmails,
  type ResolvedShareLink,
  type ResolvedShareSite,
  type ShareableAnalyticsSection,
  type SiteShareLink,
  type SiteShareLinkRange,
};

const MAX_SHARE_LINKS_PER_SITE = 25;
const BASE62 = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz';

function randomBase62(length: number): string {
  const bytes = crypto.randomBytes(length);
  let out = '';
  for (let i = 0; i < length; i++) {
    out += BASE62[bytes[i]! % BASE62.length];
  }
  return out;
}

function mintShareToken(siteId: number): string {
  return `s_${siteId.toString(36)}_${randomBase62(24)}`;
}

function timingSafeTokenEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function normalizeExpiresAtInput(raw: string | null | undefined): string | null | undefined {
  if (raw === undefined) return undefined;
  if (raw === null) return null;
  if (typeof raw !== 'string') {
    throw new TenantError(422, 'share_link_invalid', 'Invalid expiration date.');
  }
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const ms = Date.parse(trimmed);
  if (!Number.isFinite(ms)) {
    throw new TenantError(422, 'share_link_invalid', 'Invalid expiration date.');
  }
  if (ms <= Date.now()) {
    throw new TenantError(422, 'share_link_invalid', 'Expiration date must be in the future.');
  }
  return new Date(ms).toISOString();
}

function normalizeSections(raw: unknown): ShareableAnalyticsSection[] {
  if (!Array.isArray(raw)) return [];
  const allowed = new Set<string>(SHAREABLE_ANALYTICS_SECTIONS);
  const seen = new Set<ShareableAnalyticsSection>();
  const out: ShareableAnalyticsSection[] = [];
  for (const item of raw) {
    if (typeof item === 'string' && allowed.has(item)) {
      const section = item as ShareableAnalyticsSection;
      if (!seen.has(section)) {
        seen.add(section);
        out.push(section);
      }
    }
  }
  return out;
}

function normalizeRange(raw: unknown): SiteShareLinkRange {
  if (raw === '7d' || raw === '30d' || raw === '90d') return raw;
  return '30d';
}

export function parseStoredShareLinks(rawSocial: unknown): {
  rawMap: Record<string, unknown>;
  links: SiteShareLink[];
} {
  const rawMap =
    rawSocial && typeof rawSocial === 'object' && !Array.isArray(rawSocial)
      ? { ...(rawSocial as Record<string, unknown>) }
      : {};
  const rawList = Array.isArray(rawMap._arcops_share_links) ? rawMap._arcops_share_links : [];
  const links: SiteShareLink[] = [];
  for (const item of rawList) {
    if (!item || typeof item !== 'object') continue;
    const rec = item as Record<string, unknown>;
    const uid = typeof rec.uid === 'string' ? rec.uid.trim() : '';
    const token = typeof rec.token === 'string' ? rec.token.trim() : '';
    const label = typeof rec.label === 'string' ? rec.label.trim() : '';
    const sections = normalizeSections(rec.sections);
    if (!uid || !token || sections.length === 0) continue;
    const rawSiteIds = Array.isArray(rec.siteIds)
      ? rec.siteIds.filter(
          (id): id is number => typeof id === 'number' && Number.isSafeInteger(id) && id > 0,
        )
      : [];
    const siteIds = [...new Set(rawSiteIds)].slice(0, 26);
    const viewCount =
      typeof rec.viewCount === 'number' && Number.isInteger(rec.viewCount) && rec.viewCount >= 0
        ? rec.viewCount
        : undefined;
    const lastViewedAt =
      typeof rec.lastViewedAt === 'string' && rec.lastViewedAt.trim()
        ? rec.lastViewedAt.trim()
        : rec.lastViewedAt === null
          ? null
          : undefined;
    const expiresAt =
      rec.expiresAt === undefined || rec.expiresAt === null
        ? rec.expiresAt
        : typeof rec.expiresAt === 'string'
          ? rec.expiresAt.trim() || null
          : '__invalid_expires_at__';
    links.push({
      uid,
      token,
      label: label || 'Shared report',
      sections,
      ...(siteIds.length > 0 ? { siteIds } : {}),
      maskEmails: rec.maskEmails !== false,
      defaultRange: normalizeRange(rec.defaultRange),
      ...(expiresAt !== undefined ? { expiresAt } : {}),
      createdAt: typeof rec.createdAt === 'string' ? rec.createdAt : new Date().toISOString(),
      updatedAt: typeof rec.updatedAt === 'string' ? rec.updatedAt : new Date().toISOString(),
      ...(viewCount !== undefined ? { viewCount } : {}),
      ...(lastViewedAt !== undefined ? { lastViewedAt } : {}),
    });
  }
  return { rawMap, links };
}

async function mutateSiteShareLinks<T>(
  scope: TenantScope,
  siteId: number,
  mutator: (links: SiteShareLink[]) => { nextLinks: SiteShareLink[]; result: T },
): Promise<T> {
  await scope.assertSiteInOrg(siteId);
  return scope.db.transaction(async (tx) => {
    await scope.lockSiteInOrg(tx, siteId);
    const rows = (await tx.execute(
      sql`SELECT social FROM site_profiles WHERE site_id = ${siteId} FOR UPDATE`,
    )) as Array<{ social: unknown }>;
    const { rawMap, links } = parseStoredShareLinks(rows[0]?.social);
    const { nextLinks, result } = mutator(links);
    const nextSocial: Record<string, unknown> = {
      ...rawMap,
      _arcops_share_links: nextLinks,
    };

    await tx
      .insert(siteProfiles)
      .values({
        siteId,
        social: nextSocial,
        updatedAt: new Date(),
      })
      .onConflictDoUpdate({
        target: siteProfiles.siteId,
        set: {
          social: nextSocial,
          updatedAt: new Date(),
        },
      });

    return result;
  });
}

export async function listSiteShareLinks(
  scope: TenantScope,
  siteId: number,
): Promise<{ links: SiteShareLink[] }> {
  await scope.assertSiteInOrg(siteId);
  const [row] = await scope.db
    .select({ social: siteProfiles.social })
    .from(siteProfiles)
    .where(eq(siteProfiles.siteId, siteId));
  const { links } = parseStoredShareLinks(row?.social);
  return { links };
}

async function validateSameOrgSiteIds(
  scope: TenantScope,
  primarySiteId: number,
  rawSiteIds: number[] | undefined,
): Promise<number[] | undefined> {
  if (!rawSiteIds || rawSiteIds.length === 0) return undefined;
  const deduped = [
    ...new Set([primarySiteId, ...rawSiteIds].filter((id) => Number.isSafeInteger(id) && id > 0)),
  ];
  if (deduped.length > 25) {
    throw new TenantError(
      422,
      'share_link_site_limit_reached',
      'A share link can include at most 25 products.',
    );
  }
  await Promise.all(deduped.map((id) => scope.assertSiteInOrg(id)));
  return deduped.length > 1 ? deduped : undefined;
}

export async function createSiteShareLink(
  scope: TenantScope,
  siteId: number,
  input: {
    label?: string | undefined;
    sections?: ShareableAnalyticsSection[] | undefined;
    siteIds?: number[] | undefined;
    maskEmails?: boolean | undefined;
    defaultRange?: SiteShareLinkRange | undefined;
    expiresAt?: string | null | undefined;
  },
): Promise<{ link: SiteShareLink; links: SiteShareLink[] }> {
  const sections =
    input.sections === undefined
      ? [...DEFAULT_SHARE_LINK_SECTIONS]
      : normalizeSections(input.sections);
  if (sections.length === 0) {
    throw new TenantError(
      422,
      'share_link_sections_required',
      'Select at least one analytics section to share.',
    );
  }
  const expiresAt = normalizeExpiresAtInput(input.expiresAt);
  const siteIds = await validateSameOrgSiteIds(scope, siteId, input.siteIds);
  const nowIso = new Date().toISOString();
  return mutateSiteShareLinks(scope, siteId, (links) => {
    if (links.length >= MAX_SHARE_LINKS_PER_SITE) {
      throw new TenantError(
        422,
        'share_link_limit_reached',
        `Each product can have at most ${MAX_SHARE_LINKS_PER_SITE} active share links.`,
      );
    }
    const cleanLabel = (input.label ?? '').trim().slice(0, 80);
    const newLink: SiteShareLink = {
      uid: `sl_${randomBase62(12)}`,
      token: mintShareToken(siteId),
      label: cleanLabel || `Shared report #${links.length + 1}`,
      sections,
      ...(siteIds ? { siteIds } : {}),
      maskEmails: input.maskEmails !== false,
      defaultRange: normalizeRange(input.defaultRange),
      ...(expiresAt ? { expiresAt } : {}),
      createdAt: nowIso,
      updatedAt: nowIso,
    };
    const nextLinks = [newLink, ...links];
    return {
      nextLinks,
      result: { link: newLink, links: nextLinks },
    };
  });
}

export async function updateSiteShareLink(
  scope: TenantScope,
  siteId: number,
  input: {
    uid: string;
    label?: string | undefined;
    sections?: ShareableAnalyticsSection[] | undefined;
    siteIds?: number[] | undefined;
    maskEmails?: boolean | undefined;
    defaultRange?: SiteShareLinkRange | undefined;
    expiresAt?: string | null | undefined;
  },
): Promise<{ link: SiteShareLink; links: SiteShareLink[] }> {
  const targetUid = input.uid.trim();
  if (!targetUid) {
    throw new TenantError(422, 'share_link_invalid', 'Share link uid is required.');
  }
  const normalizedExpiresAt = normalizeExpiresAtInput(input.expiresAt);
  const validatedSiteIds =
    input.siteIds !== undefined
      ? await validateSameOrgSiteIds(scope, siteId, input.siteIds)
      : undefined;
  return mutateSiteShareLinks(scope, siteId, (links) => {
    const idx = links.findIndex((item) => item.uid === targetUid);
    if (idx === -1) {
      throw new TenantError(404, 'share_link_not_found', 'Share link not found.');
    }
    const current = links[idx]!;
    const nextSections =
      input.sections !== undefined ? normalizeSections(input.sections) : current.sections;
    if (nextSections.length === 0) {
      throw new TenantError(
        422,
        'share_link_sections_required',
        'Select at least one analytics section to share.',
      );
    }
    const nextLabel =
      input.label !== undefined ? input.label.trim().slice(0, 80) || current.label : current.label;
    const nextSiteIds = input.siteIds !== undefined ? validatedSiteIds : current.siteIds;
    const nextExpiresAt =
      normalizedExpiresAt === undefined ? current.expiresAt : normalizedExpiresAt;
    const { siteIds: _omitSiteIds, expiresAt: _omitExpiresAt, ...restCurrent } = current;
    const updated: SiteShareLink = {
      ...restCurrent,
      label: nextLabel,
      sections: nextSections,
      ...(nextSiteIds ? { siteIds: nextSiteIds } : {}),
      maskEmails: typeof input.maskEmails === 'boolean' ? input.maskEmails : current.maskEmails,
      defaultRange:
        input.defaultRange !== undefined
          ? normalizeRange(input.defaultRange)
          : current.defaultRange,
      ...(nextExpiresAt ? { expiresAt: nextExpiresAt } : {}),
      updatedAt: new Date().toISOString(),
    };
    const nextLinks = [...links];
    nextLinks[idx] = updated;
    return {
      nextLinks,
      result: { link: updated, links: nextLinks },
    };
  });
}

export async function revokeSiteShareLink(
  scope: TenantScope,
  siteId: number,
  uid: string,
): Promise<{ links: SiteShareLink[] }> {
  const targetUid = uid.trim();
  if (!targetUid) {
    throw new TenantError(422, 'share_link_invalid', 'Share link uid is required.');
  }
  return mutateSiteShareLinks(scope, siteId, (links) => {
    const nextLinks = links.filter((item) => item.uid !== targetUid);
    if (nextLinks.length === links.length) {
      throw new TenantError(404, 'share_link_not_found', 'Share link not found.');
    }
    return {
      nextLinks,
      result: { links: nextLinks },
    };
  });
}

export async function resolvePublicSiteShareLink(
  db: RawDb,
  rawToken: string,
): Promise<ResolvedShareLink | null> {
  if (!rawToken || typeof rawToken !== 'string') return null;
  const token = rawToken.trim();
  const siteId = parseShareTokenSiteId(token);
  if (!siteId) return null;

  const [row] = await db
    .select({
      siteId: sites.id,
      orgId: sites.orgId,
      siteName: sites.name,
      siteDomain: sites.domain,
      stripeSecretKey: sites.stripeSecretKey,
      social: siteProfiles.social,
      logoUrl: siteProfiles.logoUrl,
    })
    .from(sites)
    .leftJoin(siteProfiles, eq(siteProfiles.siteId, sites.id))
    .where(and(eq(sites.id, siteId), isNull(sites.archivedAt)));

  if (!row || !row.orgId) return null;
  const { links } = parseStoredShareLinks(row.social);
  const matched = links.find((candidate) => timingSafeTokenEqual(candidate.token, token));
  if (!matched || isShareLinkExpired(matched)) return null;

  const [metaRow] = (await db.execute(sql`
    SELECT
      EXISTS (
        SELECT 1 FROM gsc_site_links gsl WHERE gsl.site_id = ${siteId}
      ) OR EXISTS (
        SELECT 1 FROM gsc_site_connections gsc WHERE gsc.site_id = ${siteId}
      ) AS has_gsc,
      EXISTS (
        SELECT 1 FROM stripe_charges sc WHERE sc.site_id = ${siteId} AND sc.status = 'succeeded'
      ) AS has_charges,
      (
        SELECT MAX(s.started_at) FROM sessions s WHERE s.site_id = ${siteId}
      ) AS last_event_at
  `)) as Array<{
    has_gsc?: boolean;
    has_charges?: boolean;
    last_event_at?: Date | string | null;
  }>;

  const lastEventAtRaw = metaRow?.last_event_at;
  const lastEventAt =
    lastEventAtRaw instanceof Date
      ? lastEventAtRaw.toISOString()
      : typeof lastEventAtRaw === 'string'
        ? lastEventAtRaw
        : null;

  let resolvedSites: ResolvedShareSite[] | undefined;
  const candidateSiteIds = [
    ...new Set([row.siteId, ...(matched.siteIds ?? [])].filter((id) => id > 0)),
  ];
  if (candidateSiteIds.length > 1) {
    const siblingRows = (await db.execute(sql`
      SELECT
        s.id AS site_id,
        s.name AS site_name,
        s.domain AS site_domain,
        (s.stripe_secret_key IS NOT NULL) AS has_stripe_key,
        sp.logo_url AS logo_url,
        (
          EXISTS (SELECT 1 FROM gsc_site_links gsl WHERE gsl.site_id = s.id)
          OR EXISTS (SELECT 1 FROM gsc_site_connections gsc WHERE gsc.site_id = s.id)
        ) AS has_gsc,
        EXISTS (
          SELECT 1 FROM stripe_charges sc WHERE sc.site_id = s.id AND sc.status = 'succeeded'
        ) AS has_charges,
        (
          SELECT MAX(sess.started_at) FROM sessions sess WHERE sess.site_id = s.id
        ) AS last_event_at
      FROM sites s
      LEFT JOIN site_profiles sp ON sp.site_id = s.id
      WHERE s.org_id = ${row.orgId}
        AND s.archived_at IS NULL
        AND s.id IN (${sql.join(
          candidateSiteIds.map((id) => sql`${id}`),
          sql`, `,
        )})
    `)) as Array<{
      site_id: number;
      site_name: string | null;
      site_domain: string;
      has_stripe_key?: boolean;
      logo_url?: string | null;
      has_gsc?: boolean;
      has_charges?: boolean;
      last_event_at?: Date | string | null;
    }>;

    const byId = new Map<number, ResolvedShareSite>();
    for (const item of siblingRows) {
      const id = Number(item.site_id);
      const itemLastEventRaw = item.last_event_at;
      const itemLastEvent =
        itemLastEventRaw instanceof Date
          ? itemLastEventRaw.toISOString()
          : typeof itemLastEventRaw === 'string'
            ? itemLastEventRaw
            : null;
      byId.set(id, {
        id,
        name: item.site_name ?? item.site_domain,
        domain: item.site_domain,
        logoUrl: item.logo_url ?? null,
        hasGsc: Boolean(item.has_gsc),
        hasStripe: Boolean(item.has_stripe_key) || Boolean(item.has_charges),
        lastEventAt: itemLastEvent,
      });
    }
    const ordered = candidateSiteIds
      .map((id) => byId.get(id))
      .filter((item): item is ResolvedShareSite => Boolean(item));
    if (ordered.length > 1) {
      resolvedSites = ordered;
    }
  }

  return {
    siteId: row.siteId,
    orgId: row.orgId,
    siteName: row.siteName,
    siteDomain: row.siteDomain,
    siteLogoUrl: row.logoUrl ?? null,
    hasGsc: Boolean(metaRow?.has_gsc),
    hasStripe: Boolean(row.stripeSecretKey) || Boolean(metaRow?.has_charges),
    lastEventAt,
    ...(resolvedSites ? { sites: resolvedSites } : {}),
    link: matched,
  };
}

export async function listPublicShareLinkShippedCards(
  db: RawDb,
  siteId: number,
): Promise<
  Array<{
    uid: string;
    title: string;
    stage: 'observing' | 'done';
    completed_at: string | null;
    observation_started_at: string | null;
    updated_at: string;
  }>
> {
  const rows = (await db.execute(sql`
    SELECT
      work_card_uid AS uid,
      title,
      status AS stage,
      completed_at,
      observation_started_at,
      updated_at
    FROM growth_work_cards
    WHERE site_id = ${siteId}
      AND status IN ('observing', 'done')
    ORDER BY COALESCE(completed_at, observation_started_at, updated_at) DESC
    LIMIT 10
  `)) as Array<{
    uid: string;
    title: string;
    stage: 'observing' | 'done';
    completed_at: Date | string | null;
    observation_started_at: Date | string | null;
    updated_at: Date | string;
  }>;

  const toIso = (val: Date | string | null | undefined): string | null => {
    if (!val) return null;
    return val instanceof Date ? val.toISOString() : String(val);
  };

  return rows.map((row) => ({
    uid: row.uid,
    title: row.title,
    stage: row.stage,
    completed_at: toIso(row.completed_at),
    observation_started_at: toIso(row.observation_started_at),
    updated_at: toIso(row.updated_at) ?? new Date().toISOString(),
  }));
}

/**
 * Best-effort telemetry for public share-link visits. Swallows non-fatal errors
 * so public report reads never fail if view recording cannot commit.
 */
export async function recordPublicSiteShareLinkView(db: RawDb, rawToken: string): Promise<void> {
  if (!rawToken || typeof rawToken !== 'string') return;
  const token = rawToken.trim();
  const siteId = parseShareTokenSiteId(token);
  if (!siteId) return;

  try {
    await db.transaction(async (tx) => {
      const siteRows = (await tx.execute(sql`
        SELECT id FROM sites WHERE id = ${siteId} AND archived_at IS NULL LIMIT 1
      `)) as Array<{ id: number }>;
      if (siteRows.length !== 1) return;

      const rows = (await tx.execute(sql`
        SELECT social FROM site_profiles WHERE site_id = ${siteId} FOR UPDATE
      `)) as Array<{ social: unknown }>;
      if (rows.length === 0) return;

      const { rawMap, links } = parseStoredShareLinks(rows[0]?.social);
      const idx = links.findIndex((candidate) => timingSafeTokenEqual(candidate.token, token));
      if (idx === -1) return;

      const current = links[idx]!;
      if (isShareLinkExpired(current)) return;
      const nextViewCount =
        typeof current.viewCount === 'number' &&
        Number.isInteger(current.viewCount) &&
        current.viewCount >= 0
          ? current.viewCount + 1
          : 1;
      const nextLinks = [...links];
      nextLinks[idx] = {
        ...current,
        viewCount: nextViewCount,
        lastViewedAt: new Date().toISOString(),
      };
      const nextSocial: Record<string, unknown> = {
        ...rawMap,
        _arcops_share_links: nextLinks,
      };

      await tx
        .update(siteProfiles)
        .set({
          social: nextSocial,
          updatedAt: new Date(),
        })
        .where(eq(siteProfiles.siteId, siteId));
    });
  } catch {
    // Best-effort telemetry: public reads must never fail on view tracking errors.
  }
}
