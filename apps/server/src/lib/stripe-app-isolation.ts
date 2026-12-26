import { and, eq, isNotNull, isNull } from 'drizzle-orm';

import {
  sites,
  stripeAccountClaimGenerations,
  stripeAccountMappings,
  stripeAccountOwnership,
  stripeProviderConnections,
  stripeSiteBindings,
} from '@/db/schema';
import type { DBOrTx } from '@/db/types';
import { decrypt } from '@/lib/crypto';

export interface SiteStripeContext {
  siteId: number;
  orgId: string;
  siteDomain: string;
  appSlug: string;
  appAliases?: string[];
  isPrimarySiteForAccount: boolean;
  sharedSiteIds: number[];
}

/**
 * Derive the canonical app slug for a site domain by stripping scheme,
 * port/path, and leading `www.`, then taking the lowercased first DNS label.
 */
export function deriveSiteAppSlug(domain: string): string {
  const trimmed = domain.trim().toLowerCase();
  if (!trimmed) return '';
  const withoutScheme = trimmed.replace(/^[a-z][a-z0-9+.-]*:\/\//, '');
  const hostAndPort = withoutScheme.split('/')[0]?.split('?')[0]?.split('#')[0] ?? '';
  const host = hostAndPort
    .replace(/:\d+$/, '')
    .replace(/^www\./, '')
    .replace(/\.+$/, '');
  if (!host) return '';
  return host.split('.')[0] ?? '';
}

/**
 * Normalize a raw `metadata.app` value for comparison against site slugs.
 */
export function normalizeAppAliases(rawAliases: unknown): string[] {
  if (!Array.isArray(rawAliases)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const entry of rawAliases) {
    if (typeof entry !== 'string') continue;
    const normalized = entry.trim().toLowerCase();
    if (!normalized || seen.has(normalized)) continue;
    seen.add(normalized);
    out.push(normalized);
  }
  return out;
}

/**
 * Optional env fallback (`ARCOPS_STRIPE_APP_ALIASES`) JSON map keyed by
 * siteId, normalized domain, or derived app slug -> list of metadata.app aliases.
 */
export function parseStripeAppAliasesEnv(
  rawEnv: string | null | undefined = process.env.ARCOPS_STRIPE_APP_ALIASES,
): Map<string, string[]> {
  const result = new Map<string, string[]>();
  const trimmed = rawEnv?.trim();
  if (!trimmed) return result;
  try {
    const parsed = JSON.parse(trimmed) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return result;
    }
    for (const [key, val] of Object.entries(parsed as Record<string, unknown>)) {
      const normalizedKey = key.trim().toLowerCase();
      if (!normalizedKey) continue;
      const aliases = normalizeAppAliases(Array.isArray(val) ? val : [val]);
      if (aliases.length > 0) {
        result.set(normalizedKey, aliases);
      }
    }
  } catch {
    return result;
  }
  return result;
}

export function resolveConfiguredAppAliases(input: {
  siteId: number;
  siteDomain: string;
  appSlug: string;
  dbAliases?: unknown;
  envRaw?: string | null;
}): string[] {
  const merged = new Set<string>(normalizeAppAliases(input.dbAliases));
  const envMap = parseStripeAppAliasesEnv(input.envRaw);
  const lookupKeys = [
    String(input.siteId),
    input.siteDomain.trim().toLowerCase(),
    input.appSlug.trim().toLowerCase(),
  ];
  for (const key of lookupKeys) {
    for (const alias of envMap.get(key) ?? []) {
      merged.add(alias);
    }
  }
  return [...merged];
}

export function normalizeAppTag(
  raw: unknown,
  options?: { appAliases?: readonly string[] | null; targetSlug?: string | null },
): string | null {
  if (typeof raw !== 'string') return null;
  const normalized = raw.trim().toLowerCase();
  if (!normalized) return null;
  const targetSlug = options?.targetSlug?.trim().toLowerCase();
  if (targetSlug && options?.appAliases?.length) {
    const aliases = normalizeAppAliases(options.appAliases);
    if (aliases.includes(normalized)) {
      return targetSlug;
    }
  }
  return normalized;
}

function extractAppTagInternal(obj: unknown, depth: number): string | null {
  if (!obj || typeof obj !== 'object') return null;
  const rec = obj as Record<string, any>;

  const direct = normalizeAppTag(rec.metadata?.app);
  if (direct) return direct;

  if (rec.payment_intent && typeof rec.payment_intent === 'object') {
    const piTag = normalizeAppTag(rec.payment_intent.metadata?.app);
    if (piTag) return piTag;
  }

  const subDetailsTag = normalizeAppTag(rec.subscription_details?.metadata?.app);
  if (subDetailsTag) return subDetailsTag;

  const parentSubDetailsTag = normalizeAppTag(rec.parent?.subscription_details?.metadata?.app);
  if (parentSubDetailsTag) return parentSubDetailsTag;

  if (rec.subscription && typeof rec.subscription === 'object') {
    const subTag = normalizeAppTag(rec.subscription.metadata?.app);
    if (subTag) return subTag;
  }

  const parentSub = rec.parent?.subscription_details?.subscription;
  if (parentSub && typeof parentSub === 'object') {
    const parentSubTag = normalizeAppTag(parentSub.metadata?.app);
    if (parentSubTag) return parentSubTag;
  }

  const paymentsData = rec.payments?.data;
  if (Array.isArray(paymentsData)) {
    const entries = paymentsData as Array<Record<string, any>>;
    const ordered = [
      ...entries.filter((p) => p?.status === 'paid'),
      ...entries.filter((p) => p?.status !== 'paid'),
    ];
    for (const entry of ordered) {
      const pi = entry?.payment?.payment_intent ?? entry?.payment_intent;
      if (pi && typeof pi === 'object') {
        const piTag = normalizeAppTag(pi.metadata?.app);
        if (piTag) return piTag;
      }
      const ch = entry?.payment?.charge;
      if (ch && typeof ch === 'object') {
        const chTag = normalizeAppTag(ch.metadata?.app);
        if (chTag) return chTag;
      }
    }
  }

  if (Array.isArray(rec.lines?.data)) {
    for (const line of rec.lines.data as Array<Record<string, any>>) {
      const lineTag = normalizeAppTag(line?.metadata?.app);
      if (lineTag) return lineTag;
    }
  }

  if (depth < 1) {
    if (rec.invoice && typeof rec.invoice === 'object') {
      const invTag = extractAppTagInternal(rec.invoice, depth + 1);
      if (invTag) return invTag;
    }
    if (rec.charge && typeof rec.charge === 'object') {
      const chTag = extractAppTagInternal(rec.charge, depth + 1);
      if (chTag) return chTag;
    }
    if (rec.latest_charge && typeof rec.latest_charge === 'object') {
      const chTag = extractAppTagInternal(rec.latest_charge, depth + 1);
      if (chTag) return chTag;
    }
  }

  return null;
}

/**
 * Extract normalized `metadata.app` from a Stripe object, checking direct
 * metadata, expanded `payment_intent`, invoice `subscription_details` /
 * `parent.subscription_details`, and nested `payments.data` payment intents.
 */
export function extractStripeObjectAppTag(obj: unknown): string | null {
  return extractAppTagInternal(obj, 0);
}

/**
 * Determine whether a Stripe object with `objectAppTag` belongs to `siteDomain`.
 * Tagged objects must match the site slug; untagged objects (`null`) fall back
 * to the primary site sharing the Stripe account.
 */
export function stripeObjectMatchesSite(input: {
  siteDomain: string;
  isPrimarySiteForAccount: boolean;
  objectAppTag: string | null;
  appAliases?: readonly string[] | null;
}): boolean {
  const siteSlug = deriveSiteAppSlug(input.siteDomain);
  const normalizedTag = normalizeAppTag(input.objectAppTag, {
    appAliases: input.appAliases,
    targetSlug: siteSlug,
  });
  if (normalizedTag !== null) {
    return normalizedTag === siteSlug;
  }
  return input.isPrimarySiteForAccount;
}

/**
 * Resolve whether `siteId` shares its decrypted Stripe API key with other active
 * sites in the same organization. Lowest active `siteId` sharing a plaintext key
 * is designated `isPrimarySiteForAccount = true`.
 */
export async function resolveSiteStripeContext(
  db: DBOrTx,
  siteId: number,
  options?: { targetApiKey?: string | null },
): Promise<SiteStripeContext | null> {
  const [target] = await db
    .select({
      id: sites.id,
      orgId: sites.orgId,
      domain: sites.domain,
      archivedAt: sites.archivedAt,
      stripeSecretKey: sites.stripeSecretKey,
      stripeSecretKeyCiphertextKeyId: sites.stripeSecretKeyCiphertextKeyId,
      stripeAppAliasesJson: sites.stripeAppAliasesJson,
    })
    .from(sites)
    .where(eq(sites.id, siteId))
    .limit(1);

  if (!target) return null;

  const orgLegacySites = await db
    .select({
      id: sites.id,
      stripeSecretKey: sites.stripeSecretKey,
      stripeSecretKeyCiphertextKeyId: sites.stripeSecretKeyCiphertextKeyId,
    })
    .from(sites)
    .where(
      and(
        eq(sites.orgId, target.orgId),
        isNull(sites.archivedAt),
        isNotNull(sites.stripeSecretKey),
      ),
    );

  const v2Bindings = await db
    .select({
      siteId: stripeSiteBindings.siteId,
      encryptedApiToken: stripeProviderConnections.encryptedApiToken,
      ciphertextKeyId: stripeProviderConnections.ciphertextKeyId,
    })
    .from(stripeSiteBindings)
    .innerJoin(
      stripeProviderConnections,
      and(
        eq(stripeProviderConnections.id, stripeSiteBindings.connectionId),
        eq(stripeProviderConnections.orgId, stripeSiteBindings.orgId),
        eq(stripeProviderConnections.status, 'active'),
      ),
    )
    .innerJoin(
      sites,
      and(
        eq(sites.id, stripeSiteBindings.siteId),
        eq(sites.orgId, stripeSiteBindings.orgId),
        isNull(sites.archivedAt),
      ),
    )
    .where(
      and(eq(stripeSiteBindings.orgId, target.orgId), eq(stripeSiteBindings.status, 'active')),
    );

  const v2Enabled = process.env.STRIPE_INTEGRATION_V2_ENABLED === '1';

  const activeLegacyMappings = v2Enabled
    ? await db
        .select({ siteId: stripeAccountMappings.siteId })
        .from(stripeAccountMappings)
        .innerJoin(
          stripeAccountOwnership,
          and(
            eq(stripeAccountOwnership.id, stripeAccountMappings.ownershipId),
            eq(stripeAccountOwnership.status, 'claimed'),
            eq(stripeAccountOwnership.currentClaimVersion, stripeAccountMappings.claimVersion),
          ),
        )
        .innerJoin(
          stripeAccountClaimGenerations,
          and(
            eq(stripeAccountClaimGenerations.ownershipId, stripeAccountMappings.ownershipId),
            eq(stripeAccountClaimGenerations.claimVersion, stripeAccountMappings.claimVersion),
            eq(stripeAccountClaimGenerations.orgId, stripeAccountMappings.orgId),
            eq(stripeAccountClaimGenerations.activeSiteId, stripeAccountMappings.siteId),
            eq(stripeAccountClaimGenerations.status, 'active'),
          ),
        )
        .where(
          and(
            eq(stripeAccountMappings.orgId, target.orgId),
            eq(stripeAccountMappings.sourceKind, 'legacy'),
            eq(stripeAccountMappings.status, 'active'),
          ),
        )
    : [];
  const claimedLegacySiteIds = new Set(activeLegacyMappings.map((m) => m.siteId));

  const legacyKeyBySite = new Map<number, string>();
  for (const row of orgLegacySites) {
    const plain = decrypt(row.stripeSecretKey, row.stripeSecretKeyCiphertextKeyId)?.trim();
    if (plain) legacyKeyBySite.set(row.id, plain);
  }

  const v2KeyBySite = new Map<number, string>();
  const v2KeysBySite = new Map<number, Set<string>>();
  for (const row of v2Bindings) {
    const plain = decrypt(row.encryptedApiToken, row.ciphertextKeyId)?.trim();
    if (plain) {
      if (!v2KeyBySite.has(row.siteId)) v2KeyBySite.set(row.siteId, plain);
      let set = v2KeysBySite.get(row.siteId);
      if (!set) {
        set = new Set<string>();
        v2KeysBySite.set(row.siteId, set);
      }
      set.add(plain);
    }
  }

  const effectiveKeysBySite = new Map<number, Set<string>>();
  const addSiteKey = (id: number, key: string) => {
    let set = effectiveKeysBySite.get(id);
    if (!set) {
      set = new Set<string>();
      effectiveKeysBySite.set(id, set);
    }
    set.add(key);
  };
  for (const id of new Set([...legacyKeyBySite.keys(), ...v2KeysBySite.keys()])) {
    if (v2Enabled) {
      const v2Keys = v2KeysBySite.get(id);
      if (v2Keys && v2Keys.size > 0) {
        for (const k of v2Keys) addSiteKey(id, k);
      }
      const legacy = legacyKeyBySite.get(id);
      if (legacy && (claimedLegacySiteIds.has(id) || !v2Keys || v2Keys.size === 0)) {
        addSiteKey(id, legacy);
      }
    } else {
      const legacy = legacyKeyBySite.get(id);
      if (legacy) {
        addSiteKey(id, legacy);
      } else {
        const v2Keys = v2KeysBySite.get(id);
        if (v2Keys) {
          for (const k of v2Keys) addSiteKey(id, k);
        }
      }
    }
  }

  const targetLegacyPlain =
    legacyKeyBySite.get(target.id) ??
    decrypt(target.stripeSecretKey, target.stripeSecretKeyCiphertextKeyId)?.trim() ??
    null;
  const targetV2Plain = v2KeyBySite.get(target.id) ?? null;
  const explicitTargetKey = options?.targetApiKey?.trim() || null;
  const targetPlainKey =
    explicitTargetKey ??
    (v2Enabled ? (targetV2Plain ?? targetLegacyPlain) : (targetLegacyPlain ?? targetV2Plain));

  const appSlug = deriveSiteAppSlug(target.domain);
  const appAliases = resolveConfiguredAppAliases({
    siteId: target.id,
    siteDomain: target.domain,
    appSlug,
    dbAliases: target.stripeAppAliasesJson,
  });
  if (!targetPlainKey) {
    return {
      siteId: target.id,
      orgId: target.orgId,
      siteDomain: target.domain,
      appSlug,
      appAliases,
      isPrimarySiteForAccount: true,
      sharedSiteIds: [target.id],
    };
  }

  const sharedSiteIds = [...effectiveKeysBySite.entries()]
    .filter(([, keys]) => keys.has(targetPlainKey))
    .map(([id]) => id)
    .sort((a, b) => a - b);

  const isPrimarySiteForAccount = sharedSiteIds.length > 0 && sharedSiteIds[0] === target.id;
  return {
    siteId: target.id,
    orgId: target.orgId,
    siteDomain: target.domain,
    appSlug,
    appAliases,
    isPrimarySiteForAccount,
    sharedSiteIds: sharedSiteIds.length > 0 ? sharedSiteIds : [target.id],
  };
}
