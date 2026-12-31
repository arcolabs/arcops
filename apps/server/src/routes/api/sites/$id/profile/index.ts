import { createFileRoute } from '@tanstack/react-router';
import { allMethods } from '@/server/next-shim';

import { db } from '@/lib/db';
import { sites, siteProfiles } from '@/db/schema';
import { and, eq, sql } from 'drizzle-orm';
import { withAuthOrToken } from '@/lib/withAuthOrToken';
import { logAudit } from '@/lib/audit';
import { ensureSiteContext } from '@/lib/site-context';
import { clampInspectedText, inspectProductWebsite } from '@/lib/site-inspector';
import { siteProfileSchema } from '@/lib/site-profile';
import { requireCurrentOrgAdminActor, workspaceAdminRequired } from '@/lib/org-admin';

// Per-site marketing profile. Read on the Settings → Profile tab; written
// from the same form. Currently consumed by the UI only — agent-facing
// rendering (context endpoint, autofill) is intentionally out of scope
// for this iteration.

function publicSocialLinks(raw: unknown): Record<string, string> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const {
    _arcops_social: _omit,
    _arcops_share_links: _omitShareLinks,
    _arcops_seo_audit: _omitSeoAudit,
    ...rest
  } = raw as Record<string, unknown>;
  return Object.fromEntries(
    Object.entries(rest).filter(
      (entry): entry is [string, string] => typeof entry[1] === 'string' && entry[1].length > 0,
    ),
  );
}

function presentProfile(row) {
  if (!row) return null;
  return {
    site_id: row.siteId,
    product_name: row.productName,
    tagline: row.tagline,
    one_liner: row.oneLiner,
    description_short: row.descriptionShort,
    description_long: row.descriptionLong,
    category: row.category,
    primary_url: row.primaryUrl,
    logo_url: row.logoUrl,
    pricing_model: row.pricingModel,
    starting_price_usd: row.startingPriceUsd != null ? Number(row.startingPriceUsd) : null,
    target_audience: row.targetAudience,
    key_features: Array.isArray(row.keyFeatures) ? row.keyFeatures : [],
    social: publicSocialLinks(row.social),
    founded_year: row.foundedYear,
    notes_md: row.notesMd,
    updated_at: row.updatedAt,
  };
}

const routeHandler = withAuthOrToken(
  async function handler(req, res) {
    const { id } = req.query;
    const siteId = Number(id);
    if (!Number.isInteger(siteId) || siteId <= 0) {
      return res.status(400).json({ error: 'Invalid site id' });
    }

    const orgId = req.org?.orgId;
    if (!orgId) {
      return res.status(401).json({ error: 'Workspace is not resolved' });
    }

    const [site] = await db
      .select({ id: sites.id, domain: sites.domain, name: sites.name })
      .from(sites)
      .where(and(eq(sites.id, siteId), eq(sites.orgId, orgId)));
    if (!site) return res.status(404).json({ error: 'Site not found' });

    if (req.method === 'GET') {
      let [row] = await db.select().from(siteProfiles).where(eq(siteProfiles.siteId, siteId));
      if (
        req.query?.auto_inspect === '1' &&
        site.domain &&
        (!row || (!row.tagline && !row.descriptionShort))
      ) {
        try {
          const inspection = await inspectProductWebsite(site.domain, site.name);
          const finalName = clampInspectedText(site.name || inspection.detected_name, 120);
          const keyFeaturesJson =
            inspection.key_features.length > 0 ? JSON.stringify(inspection.key_features) : null;
          const [upserted] = await db
            .insert(siteProfiles)
            .values({
              siteId,
              productName: finalName,
              tagline: inspection.tagline,
              oneLiner: inspection.one_liner,
              descriptionShort: inspection.description_short,
              primaryUrl: inspection.primary_url,
              logoUrl: inspection.logo_url,
              pricingModel: inspection.pricing_model,
              keyFeatures: inspection.key_features.length > 0 ? inspection.key_features : null,
              updatedAt: new Date(),
            })
            .onConflictDoUpdate({
              target: siteProfiles.siteId,
              set: {
                productName: sql`COALESCE(${siteProfiles.productName}, ${finalName})`,
                tagline: sql`COALESCE(${siteProfiles.tagline}, ${inspection.tagline})`,
                oneLiner: sql`COALESCE(${siteProfiles.oneLiner}, ${inspection.one_liner})`,
                descriptionShort: sql`COALESCE(${siteProfiles.descriptionShort}, ${inspection.description_short})`,
                primaryUrl: sql`COALESCE(${siteProfiles.primaryUrl}, ${inspection.primary_url})`,
                logoUrl: sql`COALESCE(${siteProfiles.logoUrl}, ${inspection.logo_url})`,
                pricingModel: sql`COALESCE(${siteProfiles.pricingModel}, ${inspection.pricing_model})`,
                keyFeatures: keyFeaturesJson
                  ? sql`COALESCE(${siteProfiles.keyFeatures}, ${keyFeaturesJson}::jsonb)`
                  : siteProfiles.keyFeatures,
                updatedAt: new Date(),
              },
            })
            .returning();
          if (upserted) row = upserted;
          await ensureSiteContext(siteId).catch(() => {});
        } catch {
          // Best-effort auto inspection
        }
      }
      return res.status(200).json({ profile: presentProfile(row) });
    }

    if (req.method === 'PUT') {
      if (!(await requireCurrentOrgAdminActor(req))) {
        return workspaceAdminRequired(res);
      }
      const parsed = siteProfileSchema.safeParse(req.body);
      if (!parsed.success) {
        const first = parsed.error.issues[0];
        return res.status(422).json({
          error: 'Invalid profile',
          field: first?.path?.join('.') ?? null,
          detail: first?.message ?? 'validation failed',
        });
      }
      const v = parsed.data;

      // Strip empty social entries so the jsonb column doesn't accumulate
      // "linkedin": "" rows over time, while atomically preserving the
      // internal `_arcops_social` operational envelope under a row lock.
      const cleanedSocial = v.social
        ? Object.fromEntries(
            Object.entries(v.social).filter(
              ([k, val]) =>
                k !== '_arcops_social' &&
                k !== '_arcops_share_links' &&
                k !== '_arcops_seo_audit' &&
                Boolean(val),
            ),
          )
        : {};

      const row = await db.transaction(async (tx) => {
        await tx.execute(
          sql`SELECT id FROM sites WHERE id = ${siteId} AND org_id = ${orgId} FOR UPDATE`,
        );
        const [existingProfile] = (await tx.execute(
          sql`SELECT social FROM site_profiles WHERE site_id = ${siteId} FOR UPDATE`,
        )) as Array<{ social: unknown }>;
        const existingRaw =
          existingProfile?.social &&
          typeof existingProfile.social === 'object' &&
          !Array.isArray(existingProfile.social)
            ? (existingProfile.social as Record<string, unknown>)
            : {};
        const preservedArcopsSocial =
          existingRaw._arcops_social &&
          typeof existingRaw._arcops_social === 'object' &&
          !Array.isArray(existingRaw._arcops_social)
            ? { _arcops_social: existingRaw._arcops_social }
            : {};
        const preservedArcopsShareLinks = Array.isArray(existingRaw._arcops_share_links)
          ? { _arcops_share_links: existingRaw._arcops_share_links }
          : {};
        const preservedArcopsSeoAudit =
          existingRaw._arcops_seo_audit &&
          typeof existingRaw._arcops_seo_audit === 'object' &&
          !Array.isArray(existingRaw._arcops_seo_audit)
            ? { _arcops_seo_audit: existingRaw._arcops_seo_audit }
            : {};
        const mergedSocial = {
          ...cleanedSocial,
          ...preservedArcopsSocial,
          ...preservedArcopsShareLinks,
          ...preservedArcopsSeoAudit,
        };

        const values = {
          siteId,
          productName: v.product_name ?? null,
          tagline: v.tagline ?? null,
          oneLiner: v.one_liner ?? null,
          descriptionShort: v.description_short ?? null,
          descriptionLong: v.description_long ?? null,
          category: v.category ?? null,
          primaryUrl: v.primary_url ?? null,
          logoUrl: v.logo_url ?? null,
          pricingModel: v.pricing_model ?? null,
          startingPriceUsd: v.starting_price_usd != null ? String(v.starting_price_usd) : null,
          targetAudience: v.target_audience ?? null,
          keyFeatures: v.key_features && v.key_features.length ? v.key_features : null,
          social: Object.keys(mergedSocial).length ? mergedSocial : null,
          foundedYear: v.founded_year ?? null,
          notesMd: v.notes_md ?? null,
          updatedAt: new Date(),
        };

        const { siteId: _omit, ...updateSet } = values;
        await tx
          .insert(siteProfiles)
          .values(values)
          .onConflictDoUpdate({ target: siteProfiles.siteId, set: updateSet });

        const [updatedRow] = await tx
          .select()
          .from(siteProfiles)
          .where(eq(siteProfiles.siteId, siteId));
        return updatedRow;
      });
      void logAudit({
        user: req.user,
        req,
        siteId,
        action: 'site.profile_updated',
        targetType: 'site',
        targetId: siteId,
        metadata: { fields: Object.keys(req.body || {}) },
      });
      return res.status(200).json({ profile: presentProfile(row) });
    }

    res.setHeader('Allow', 'GET, PUT');
    return res.status(405).json({ error: 'Method not allowed' });
  },
  { requiredScope: { GET: 'read', PUT: 'write' } },
);

export const Route = createFileRoute('/api/sites/$id/profile/')({
  server: { handlers: allMethods(routeHandler) },
});
