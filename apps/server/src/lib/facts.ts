import { and, asc, eq, inArray, isNull, ne } from 'drizzle-orm';
import type { DBOrTx } from '@/db/types';
import { siteContextNodes, siteContextNodeVersions, telegramBots } from '@/db/schema';
import { isGuestExternalUserId } from '@/lib/widget/auth';

export const POLICY_BODY_MAX_CHARS = 4096;
export const MAX_FACT_PUSH_ITEMS = 100;
const FACT_SLUG_RE = /^[a-z0-9][a-z0-9_-]{0,79}$/;
const RESERVED_FACT_SLUGS = new Set(['root', 'facts', 'policies']);

export interface FactSheetDerivedItem {
  id: number;
  slug: string;
  path: string;
  title: string;
  body_md: string | null;
  frontmatter: Record<string, unknown> | null;
  source_commit_sha: string | null;
  stale_after: string | null;
  is_stale: boolean;
  version: number;
  updated_at: string;
}

export interface FactSheetPolicyItem {
  id: number;
  slug: string;
  path: string;
  title: string;
  body_md: string;
  frontmatter: Record<string, unknown> | null;
  stale_after: string | null;
  is_stale: boolean;
  version: number;
  updated_by_email: string | null;
  updated_at: string;
}

export interface SiteFactSheet {
  derived: FactSheetDerivedItem[];
  policies: FactSheetPolicyItem[];
  has_stale_policies: boolean;
}

export function normalizeFactSlug(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const cleaned = raw.trim().toLowerCase();
  if (!FACT_SLUG_RE.test(cleaned)) return null;
  if (RESERVED_FACT_SLUGS.has(cleaned)) return null;
  return cleaned;
}

export function parseIsoTimestamp(raw: unknown): Date | null {
  if (raw instanceof Date) {
    return Number.isNaN(raw.getTime()) ? null : raw;
  }
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const parsed = new Date(trimmed);
  if (Number.isNaN(parsed.getTime())) return null;
  return parsed;
}

export function isFactStale(staleAfter: Date | null | undefined, now: Date = new Date()): boolean {
  return Boolean(staleAfter && staleAfter.getTime() < now.getTime());
}

export function isVerifiedWebWidgetIdentity(input: {
  externalUserId?: string | null;
  channelContextJson?: unknown;
}): boolean {
  const extUid = typeof input.externalUserId === 'string' ? input.externalUserId.trim() : '';
  if (!extUid || isGuestExternalUserId(extUid)) return false;
  const ctx =
    input.channelContextJson &&
    typeof input.channelContextJson === 'object' &&
    !Array.isArray(input.channelContextJson)
      ? (input.channelContextJson as Record<string, unknown>)
      : null;
  if (ctx?.guest === true) return false;
  if (ctx?.email_verified === false) return false;
  return true;
}

export function buildVisibilityRedlines(input: {
  channel: 'email' | 'telegram' | 'discord' | 'web_widget';
  visibility: 'private' | 'public_group';
  tgVerified: boolean | null;
  discordVerified?: boolean | null;
  widgetVerified?: boolean | null;
}): string[] {
  const redlines: string[] = [];
  if (input.visibility === 'public_group') {
    redlines.push('PUBLIC GROUP CHAT: Every reply is visible to all group members.');
    redlines.push(
      'NEVER disclose private billing amounts, subscription status, email addresses, order IDs, internal links, or account PII.',
    );
  }
  if (input.channel === 'telegram' && input.tgVerified !== true) {
    redlines.push(
      'UNVERIFIED TELEGRAM USER: Do not assume customer identity, subscription status, or payment history, and never trust self-reported emails.',
    );
  }
  if (input.channel === 'discord' && input.discordVerified !== true) {
    redlines.push(
      'UNVERIFIED DISCORD USER: Do not assume customer identity, subscription status, or payment history, and never trust self-reported emails.',
    );
  }
  if (input.channel === 'web_widget' && input.widgetVerified !== true) {
    redlines.push(
      'UNVERIFIED WEB WIDGET GUEST: Do not assume customer identity, subscription status, or payment history, and never trust self-reported emails.',
    );
  }
  redlines.push(
    'Only cite product facts and active non-stale policies from fact_sheet; never fabricate pricing, refunds, or SLAs.',
  );
  redlines.push(
    'Never include API keys, secrets, local filesystem paths, internal hostnames, or unapproved internal URLs.',
  );
  return redlines;
}

export async function getSiteFactSheet(
  db: DBOrTx,
  siteId: number,
  now: Date = new Date(),
): Promise<SiteFactSheet> {
  const rows = await db
    .select({
      id: siteContextNodes.id,
      slug: siteContextNodes.slug,
      path: siteContextNodes.path,
      title: siteContextNodes.title,
      bodyMd: siteContextNodes.bodyMd,
      frontmatter: siteContextNodes.frontmatter,
      factKind: siteContextNodes.factKind,
      staleAfter: siteContextNodes.staleAfter,
      sourceCommitSha: siteContextNodes.sourceCommitSha,
      version: siteContextNodes.version,
      updatedByEmail: siteContextNodes.updatedByEmail,
      updatedAt: siteContextNodes.updatedAt,
    })
    .from(siteContextNodes)
    .where(
      and(
        eq(siteContextNodes.siteId, siteId),
        inArray(siteContextNodes.factKind, ['auto_derived', 'policy']),
        ne(siteContextNodes.status, 'archived'),
      ),
    )
    .orderBy(asc(siteContextNodes.path));

  const derived: FactSheetDerivedItem[] = [];
  const policies: FactSheetPolicyItem[] = [];

  for (const row of rows) {
    const staleAfterDate = row.staleAfter ?? null;
    const stale = isFactStale(staleAfterDate, now);
    const frontmatter =
      row.frontmatter && typeof row.frontmatter === 'object' && !Array.isArray(row.frontmatter)
        ? (row.frontmatter as Record<string, unknown>)
        : null;

    if (row.factKind === 'auto_derived') {
      derived.push({
        id: row.id,
        slug: row.slug,
        path: row.path,
        title: row.title,
        body_md: row.bodyMd ?? null,
        frontmatter,
        source_commit_sha: row.sourceCommitSha ?? null,
        stale_after: staleAfterDate ? staleAfterDate.toISOString() : null,
        is_stale: stale,
        version: row.version,
        updated_at: (row.updatedAt ?? now).toISOString(),
      });
    } else if (row.factKind === 'policy') {
      policies.push({
        id: row.id,
        slug: row.slug,
        path: row.path,
        title: row.title,
        body_md: row.bodyMd ?? '',
        frontmatter,
        stale_after: staleAfterDate ? staleAfterDate.toISOString() : null,
        is_stale: stale,
        version: row.version,
        updated_by_email: row.updatedByEmail ?? null,
        updated_at: (row.updatedAt ?? now).toISOString(),
      });
    }
  }

  return {
    derived,
    policies,
    has_stale_policies: policies.some((p) => p.is_stale),
  };
}

export function collectForbiddenTermsFromNodes(
  rows: ReadonlyArray<{ frontmatter: unknown }>,
  extraLists: ReadonlyArray<readonly string[] | null | undefined> = [],
): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  const pushTerm = (raw: unknown) => {
    if (typeof raw !== 'string') return;
    const trimmed = raw.trim();
    if (!trimmed) return;
    const key = trimmed.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    out.push(trimmed);
  };
  for (const list of extraLists) {
    if (!Array.isArray(list)) continue;
    for (const term of list) pushTerm(term);
  }
  for (const row of rows) {
    if (!row.frontmatter || typeof row.frontmatter !== 'object' || Array.isArray(row.frontmatter)) {
      continue;
    }
    const fmTerms = (row.frontmatter as { forbidden_terms?: unknown }).forbidden_terms;
    if (!Array.isArray(fmTerms)) continue;
    for (const term of fmTerms) pushTerm(term);
  }
  return out;
}

export async function resolveSiteForbiddenTerms(
  db: DBOrTx,
  siteId: number,
  existingBotTerms?: readonly string[],
): Promise<string[]> {
  const factRows = await db
    .select({ frontmatter: siteContextNodes.frontmatter })
    .from(siteContextNodes)
    .where(
      and(
        eq(siteContextNodes.siteId, siteId),
        inArray(siteContextNodes.factKind, ['auto_derived', 'policy']),
        ne(siteContextNodes.status, 'archived'),
      ),
    );

  if (existingBotTerms !== undefined) {
    return collectForbiddenTermsFromNodes(factRows, [existingBotTerms]);
  }

  const botRows = await db
    .select({ forbiddenTermsJson: telegramBots.forbiddenTermsJson })
    .from(telegramBots)
    .where(eq(telegramBots.siteId, siteId));

  const botTerms = botRows.flatMap((row) =>
    Array.isArray(row.forbiddenTermsJson)
      ? row.forbiddenTermsJson.filter((v): v is string => typeof v === 'string')
      : [],
  );
  return collectForbiddenTermsFromNodes(factRows, [botTerms]);
}

async function ensureNodeWithVersion(
  tx: DBOrTx,
  input: {
    siteId: number;
    parentId: number | null;
    kind: 'root' | 'domain' | 'subdomain';
    slug: string;
    path: string;
    title: string;
    writePolicy: 'human_review' | 'system_sync' | 'ci_sync';
    source: 'human' | 'agent';
    actorRef: string;
    now: Date;
  },
): Promise<{ id: number }> {
  const whereClause =
    input.parentId == null
      ? and(eq(siteContextNodes.siteId, input.siteId), isNull(siteContextNodes.parentId))
      : and(eq(siteContextNodes.siteId, input.siteId), eq(siteContextNodes.path, input.path));

  const [existing] = await tx
    .select({ id: siteContextNodes.id })
    .from(siteContextNodes)
    .where(whereClause)
    .limit(1);

  if (existing) return existing;

  const [created] = await tx
    .insert(siteContextNodes)
    .values({
      siteId: input.siteId,
      parentId: input.parentId,
      kind: input.kind,
      slug: input.slug,
      path: input.path,
      title: input.title,
      bodyMd: null,
      frontmatter: null,
      status: 'active',
      writePolicy: input.writePolicy,
      factKind: 'general',
      staleAfter: null,
      sourceCommitSha: null,
      version: 1,
      source: input.source,
      updatedByEmail: null,
      createdAt: input.now,
      updatedAt: input.now,
    })
    .returning({ id: siteContextNodes.id });

  await tx.insert(siteContextNodeVersions).values({
    nodeId: created.id,
    version: 1,
    title: input.title,
    bodyMd: null,
    frontmatter: null,
    owners: null,
    domains: null,
    relatedNodeIds: null,
    status: 'active',
    writePolicy: input.writePolicy,
    factKind: 'general',
    staleAfter: null,
    sourceCommitSha: null,
    changeType: 'added',
    changedByType: input.source,
    changedByRef: input.actorRef,
    agentRunId: null,
    createdAt: input.now,
  });

  return created;
}

export interface PushFactInputItem {
  slug: string;
  title: string;
  body_md?: string | null;
  frontmatter?: Record<string, unknown> | null;
  stale_after?: string | Date | null;
  source_commit_sha?: string | null;
}

export interface PushDerivedFactsResult {
  pushed: number;
  created: number;
  updated: number;
  unchanged: number;
  fact_sheet: SiteFactSheet;
}

function jsonStableEqual(a: unknown, b: unknown): boolean {
  return JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
}

export async function pushDerivedFacts(
  db: DBOrTx,
  input: {
    siteId: number;
    sourceCommitSha?: string | null;
    facts: PushFactInputItem[];
    actorRef?: string;
    now?: Date;
  },
): Promise<PushDerivedFactsResult> {
  const now = input.now ?? new Date();
  const actorRef = input.actorRef ?? 'ci_sync';
  const batchCommitSha = input.sourceCommitSha?.trim() || null;

  return db.transaction(async (tx) => {
    const root = await ensureNodeWithVersion(tx, {
      siteId: input.siteId,
      parentId: null,
      kind: 'root',
      slug: 'root',
      path: '',
      title: 'Site Context',
      writePolicy: 'human_review',
      source: 'human',
      actorRef,
      now,
    });

    const factsDomain = await ensureNodeWithVersion(tx, {
      siteId: input.siteId,
      parentId: root.id,
      kind: 'domain',
      slug: 'facts',
      path: 'facts',
      title: 'Product Facts',
      writePolicy: 'system_sync',
      source: 'agent',
      actorRef,
      now,
    });

    let created = 0;
    let updated = 0;
    let unchanged = 0;

    for (const item of input.facts) {
      const cleanSlug = normalizeFactSlug(item.slug);
      if (!cleanSlug) {
        throw new Error(`Invalid fact slug: ${item.slug}`);
      }
      const path = `facts/${cleanSlug}`;
      const title = item.title.trim();
      const bodyMd = item.body_md ?? null;
      const frontmatter = item.frontmatter ?? null;
      const itemCommitSha = item.source_commit_sha?.trim() || batchCommitSha;
      const staleAfter = item.stale_after ? parseIsoTimestamp(item.stale_after) : null;
      if (item.stale_after != null && !staleAfter) {
        throw new Error(`Invalid stale_after timestamp for fact ${cleanSlug}`);
      }

      const [existing] = await tx
        .select()
        .from(siteContextNodes)
        .where(and(eq(siteContextNodes.siteId, input.siteId), eq(siteContextNodes.path, path)))
        .limit(1);

      if (!existing) {
        const [inserted] = await tx
          .insert(siteContextNodes)
          .values({
            siteId: input.siteId,
            parentId: factsDomain.id,
            kind: 'leaf',
            slug: cleanSlug,
            path,
            title,
            bodyMd,
            frontmatter,
            status: 'active',
            writePolicy: 'system_sync',
            factKind: 'auto_derived',
            staleAfter,
            sourceCommitSha: itemCommitSha,
            version: 1,
            source: 'agent',
            updatedByEmail: null,
            createdAt: now,
            updatedAt: now,
          })
          .returning();

        await tx.insert(siteContextNodeVersions).values({
          nodeId: inserted.id,
          version: 1,
          title,
          bodyMd,
          frontmatter,
          owners: null,
          domains: null,
          relatedNodeIds: null,
          status: 'active',
          writePolicy: 'system_sync',
          factKind: 'auto_derived',
          staleAfter,
          sourceCommitSha: itemCommitSha,
          changeType: 'added',
          changedByType: 'agent',
          changedByRef: actorRef,
          agentRunId: null,
          createdAt: now,
        });
        created += 1;
        continue;
      }

      const same =
        existing.status === 'active' &&
        existing.factKind === 'auto_derived' &&
        existing.writePolicy === 'system_sync' &&
        existing.title === title &&
        (existing.bodyMd ?? null) === bodyMd &&
        jsonStableEqual(existing.frontmatter, frontmatter) &&
        (existing.sourceCommitSha ?? null) === itemCommitSha &&
        (existing.staleAfter?.getTime() ?? null) === (staleAfter?.getTime() ?? null);

      if (same) {
        unchanged += 1;
        continue;
      }

      const nextVersion = (existing.version ?? 1) + 1;
      await tx
        .update(siteContextNodes)
        .set({
          parentId: factsDomain.id,
          title,
          bodyMd,
          frontmatter,
          status: 'active',
          writePolicy: 'system_sync',
          factKind: 'auto_derived',
          staleAfter,
          sourceCommitSha: itemCommitSha,
          version: nextVersion,
          source: 'agent',
          updatedAt: now,
        })
        .where(eq(siteContextNodes.id, existing.id));

      await tx.insert(siteContextNodeVersions).values({
        nodeId: existing.id,
        version: nextVersion,
        title,
        bodyMd,
        frontmatter,
        owners: existing.owners ?? null,
        domains: existing.domains ?? null,
        relatedNodeIds: existing.relatedNodeIds ?? null,
        status: 'active',
        writePolicy: 'system_sync',
        factKind: 'auto_derived',
        staleAfter,
        sourceCommitSha: itemCommitSha,
        changeType: 'edited',
        changedByType: 'agent',
        changedByRef: actorRef,
        agentRunId: null,
        createdAt: now,
      });
      updated += 1;
    }

    const fact_sheet = await getSiteFactSheet(tx, input.siteId, now);
    return {
      pushed: input.facts.length,
      created,
      updated,
      unchanged,
      fact_sheet,
    };
  });
}

export async function upsertPolicyCard(
  db: DBOrTx,
  input: {
    siteId: number;
    slug: string;
    title: string;
    bodyMd: string;
    staleAfter: Date;
    frontmatter?: Record<string, unknown> | null;
    actorEmail?: string | null;
    actorRef?: string;
    now?: Date;
  },
): Promise<FactSheetPolicyItem> {
  const cleanSlug = normalizeFactSlug(input.slug);
  if (!cleanSlug) {
    throw new Error('Invalid policy slug');
  }
  if (input.bodyMd.length > POLICY_BODY_MAX_CHARS) {
    throw new Error(`Policy body exceeds ${POLICY_BODY_MAX_CHARS} character limit`);
  }
  const now = input.now ?? new Date();
  const actorEmail = input.actorEmail?.trim() || null;
  const actorRef = input.actorRef ?? actorEmail ?? 'human';

  return db.transaction(async (tx) => {
    const root = await ensureNodeWithVersion(tx, {
      siteId: input.siteId,
      parentId: null,
      kind: 'root',
      slug: 'root',
      path: '',
      title: 'Site Context',
      writePolicy: 'human_review',
      source: 'human',
      actorRef,
      now,
    });

    const factsDomain = await ensureNodeWithVersion(tx, {
      siteId: input.siteId,
      parentId: root.id,
      kind: 'domain',
      slug: 'facts',
      path: 'facts',
      title: 'Product Facts',
      writePolicy: 'system_sync',
      source: 'human',
      actorRef,
      now,
    });

    const policiesNode = await ensureNodeWithVersion(tx, {
      siteId: input.siteId,
      parentId: factsDomain.id,
      kind: 'subdomain',
      slug: 'policies',
      path: 'facts/policies',
      title: 'Policies',
      writePolicy: 'human_review',
      source: 'human',
      actorRef,
      now,
    });

    const path = `facts/policies/${cleanSlug}`;
    const title = input.title.trim();
    const frontmatter = input.frontmatter ?? null;

    const [existing] = await tx
      .select()
      .from(siteContextNodes)
      .where(and(eq(siteContextNodes.siteId, input.siteId), eq(siteContextNodes.path, path)))
      .limit(1);

    let rowId: number;
    let version: number;

    if (!existing) {
      const [inserted] = await tx
        .insert(siteContextNodes)
        .values({
          siteId: input.siteId,
          parentId: policiesNode.id,
          kind: 'leaf',
          slug: cleanSlug,
          path,
          title,
          bodyMd: input.bodyMd,
          frontmatter,
          status: 'active',
          writePolicy: 'human_review',
          factKind: 'policy',
          staleAfter: input.staleAfter,
          sourceCommitSha: null,
          version: 1,
          source: 'human',
          updatedByEmail: actorEmail,
          createdAt: now,
          updatedAt: now,
        })
        .returning({ id: siteContextNodes.id });

      rowId = inserted.id;
      version = 1;

      await tx.insert(siteContextNodeVersions).values({
        nodeId: rowId,
        version,
        title,
        bodyMd: input.bodyMd,
        frontmatter,
        owners: null,
        domains: null,
        relatedNodeIds: null,
        status: 'active',
        writePolicy: 'human_review',
        factKind: 'policy',
        staleAfter: input.staleAfter,
        sourceCommitSha: null,
        changeType: 'added',
        changedByType: 'human',
        changedByRef: actorRef,
        agentRunId: null,
        createdAt: now,
      });
    } else {
      rowId = existing.id;
      version = (existing.version ?? 1) + 1;

      await tx
        .update(siteContextNodes)
        .set({
          parentId: policiesNode.id,
          title,
          bodyMd: input.bodyMd,
          frontmatter,
          status: 'active',
          writePolicy: 'human_review',
          factKind: 'policy',
          staleAfter: input.staleAfter,
          sourceCommitSha: null,
          version,
          source: 'human',
          updatedByEmail: actorEmail,
          updatedAt: now,
        })
        .where(eq(siteContextNodes.id, rowId));

      await tx.insert(siteContextNodeVersions).values({
        nodeId: rowId,
        version,
        title,
        bodyMd: input.bodyMd,
        frontmatter,
        owners: existing.owners ?? null,
        domains: existing.domains ?? null,
        relatedNodeIds: existing.relatedNodeIds ?? null,
        status: 'active',
        writePolicy: 'human_review',
        factKind: 'policy',
        staleAfter: input.staleAfter,
        sourceCommitSha: null,
        changeType: 'edited',
        changedByType: 'human',
        changedByRef: actorRef,
        agentRunId: null,
        createdAt: now,
      });
    }

    return {
      id: rowId,
      slug: cleanSlug,
      path,
      title,
      body_md: input.bodyMd,
      frontmatter,
      stale_after: input.staleAfter.toISOString(),
      is_stale: isFactStale(input.staleAfter, now),
      version,
      updated_by_email: actorEmail,
      updated_at: now.toISOString(),
    };
  });
}
