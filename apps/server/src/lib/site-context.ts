import { and, asc, eq, inArray, isNull } from 'drizzle-orm';
import { db } from '@/lib/db';
import { siteContextNodes, siteContextNodeVersions, siteProfiles } from '@/db/schema';

// The Context Tree is a site's living, versioned knowledge base (see
// src/db/schema/site-context.ts). This module owns all reads/writes: tree
// assembly, markdown rendering for LLM prompts, versioned mutation, and the
// idempotent seed that lifts an existing site_profiles row into a 'product' node.

export type ContextNodeKind = 'root' | 'domain' | 'subdomain' | 'leaf';
export type ContextNodeStatus = 'active' | 'stale' | 'unavailable' | 'archived';
export type ContextNodeSource = 'human' | 'agent';
export type ContextWritePolicy = 'human_review' | 'system_sync' | 'ci_sync';

export interface ContextNode {
  id: number;
  siteId: number;
  parentId: number | null;
  kind: ContextNodeKind;
  slug: string;
  path: string;
  title: string;
  owners: string[] | null;
  domains: string[] | null;
  relatedNodeIds: number[] | null;
  bodyMd: string | null;
  frontmatter: Record<string, unknown> | null;
  status: ContextNodeStatus;
  writePolicy: ContextWritePolicy;
  version: number;
  source: ContextNodeSource;
  updatedByEmail: string | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface ContextActor {
  type: ContextNodeSource;
  email?: string | null;
  ref?: string | null; // free-form actor ref (falls back to email)
  agentRunId?: number | null;
}

function rowToNode(r: any): ContextNode {
  return {
    id: r.id,
    siteId: r.siteId,
    parentId: r.parentId ?? null,
    kind: r.kind,
    slug: r.slug,
    path: r.path,
    title: r.title,
    owners: (r.owners as string[] | null) ?? null,
    domains: (r.domains as string[] | null) ?? null,
    relatedNodeIds: (r.relatedNodeIds as number[] | null) ?? null,
    bodyMd: r.bodyMd ?? null,
    frontmatter: (r.frontmatter as Record<string, unknown> | null) ?? null,
    status: r.status,
    writePolicy: r.writePolicy,
    version: r.version,
    source: r.source,
    updatedByEmail: r.updatedByEmail ?? null,
    createdAt: r.createdAt,
    updatedAt: r.updatedAt,
  };
}

export function slugify(input: string): string {
  const s = input
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return s || 'node';
}

function childPath(parentPath: string, slug: string): string {
  return parentPath ? `${parentPath}/${slug}` : slug;
}

// ───── Reads ─────

export async function getNodes(siteId: number): Promise<ContextNode[]> {
  const rows = await db
    .select()
    .from(siteContextNodes)
    .where(eq(siteContextNodes.siteId, siteId))
    .orderBy(asc(siteContextNodes.path));
  return rows.map(rowToNode);
}

export async function getNode(siteId: number, nodeId: number): Promise<ContextNode | null> {
  const [row] = await db
    .select()
    .from(siteContextNodes)
    .where(and(eq(siteContextNodes.id, nodeId), eq(siteContextNodes.siteId, siteId)));
  return row ? rowToNode(row) : null;
}

export interface ContextTreeNode extends ContextNode {
  children: ContextTreeNode[];
}

/** Assemble the flat node list into a tree rooted at the site's root node. */
export function buildTree(nodes: ContextNode[]): ContextTreeNode | null {
  const byId = new Map<number, ContextTreeNode>();
  for (const n of nodes) byId.set(n.id, { ...n, children: [] });
  let root: ContextTreeNode | null = null;
  for (const n of nodes) {
    const tn = byId.get(n.id)!;
    if (n.parentId == null) {
      root = tn;
    } else {
      byId.get(n.parentId)?.children.push(tn);
    }
  }
  return root;
}

// ───── Markdown rendering (what the agent reads before acting) ─────

function renderFrontmatter(fm: Record<string, unknown> | null): string {
  if (!fm) return '';
  const entries = Object.entries(fm).filter(([, v]) => v != null && v !== '');
  if (!entries.length) return '';
  const lines = entries.map(([k, v]) => {
    const val = Array.isArray(v)
      ? v.join(', ')
      : typeof v === 'object'
        ? JSON.stringify(v)
        : String(v);
    return `- **${k}**: ${val}`;
  });
  return lines.join('\n');
}

function renderNode(node: ContextTreeNode, depth: number, out: string[]): void {
  if (node.status === 'archived') return;
  const heading = '#'.repeat(Math.min(depth + 1, 6));
  const staleTag = node.status !== 'active' ? ` _(${node.status})_` : '';
  out.push(`${heading} ${node.title}${staleTag}`);
  const meta: string[] = [];
  if (node.owners?.length) meta.push(`owners: ${node.owners.join(', ')}`);
  if (node.domains?.length) meta.push(`domains: ${node.domains.join(', ')}`);
  if (meta.length) out.push(`_${meta.join(' · ')}_`);
  const fm = renderFrontmatter(node.frontmatter);
  if (fm) out.push(fm);
  if (node.bodyMd?.trim()) out.push(node.bodyMd.trim());
  out.push('');
  const children = [...node.children].sort((a, b) => a.path.localeCompare(b.path));
  for (const child of children) renderNode(child, depth + 1, out);
}

/**
 * Render the whole tree as markdown for LLM prompts. Seeds the tree first so a
 * never-configured site still returns a useful (profile-derived) blob.
 */
export async function renderContextMarkdown(siteId: number): Promise<string> {
  await ensureSiteContext(siteId);
  const nodes = await getNodes(siteId);
  const root = buildTree(nodes);
  if (!root) return '';
  const out: string[] = [];
  renderNode(root, 0, out);
  return out
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

// ───── Mutations (versioned) ─────

export interface CreateNodeInput {
  siteId: number;
  parentId: number | null;
  kind: ContextNodeKind;
  slug?: string;
  title: string;
  bodyMd?: string | null;
  frontmatter?: Record<string, unknown> | null;
  owners?: string[] | null;
  domains?: string[] | null;
  relatedNodeIds?: number[] | null;
  writePolicy?: ContextWritePolicy;
  source?: ContextNodeSource;
  actor: ContextActor;
}

export async function createNode(input: CreateNodeInput): Promise<ContextNode> {
  const slug = input.kind === 'root' ? 'root' : slugify(input.slug || input.title);
  return db.transaction(async (tx) => {
    let path = '';
    if (input.kind !== 'root') {
      if (input.parentId == null) throw new Error('non-root node requires parentId');
      const [parent] = await tx
        .select({
          path: siteContextNodes.path,
          siteId: siteContextNodes.siteId,
          status: siteContextNodes.status,
        })
        .from(siteContextNodes)
        .where(eq(siteContextNodes.id, input.parentId))
        .for('share');
      if (!parent || parent.siteId !== input.siteId) throw new Error('parent not found for site');
      if (parent.status === 'archived') throw new Error('cannot create beneath an archived node');
      if (parent.path === 'growth-memory')
        throw new Error('Growth Memory cannot contain child documents');
      path = childPath(parent.path, slug);
    }
    const [row] = await tx
      .insert(siteContextNodes)
      .values({
        siteId: input.siteId,
        parentId: input.kind === 'root' ? null : input.parentId,
        kind: input.kind,
        slug,
        path,
        title: input.title,
        bodyMd: input.bodyMd ?? null,
        frontmatter: input.frontmatter ?? null,
        owners: input.owners ?? null,
        domains: input.domains ?? null,
        relatedNodeIds: input.relatedNodeIds ?? null,
        writePolicy: input.writePolicy ?? 'human_review',
        source: input.source ?? input.actor.type,
        version: 1,
        updatedByEmail: input.actor.email ?? null,
      })
      .returning();
    await tx.insert(siteContextNodeVersions).values({
      nodeId: row.id,
      version: 1,
      title: row.title,
      bodyMd: row.bodyMd,
      frontmatter: row.frontmatter,
      owners: row.owners,
      domains: row.domains,
      relatedNodeIds: row.relatedNodeIds,
      status: row.status,
      writePolicy: row.writePolicy,
      changeType: 'added',
      changedByType: input.actor.type,
      changedByRef: input.actor.ref ?? input.actor.email ?? null,
      agentRunId: input.actor.agentRunId ?? null,
    });
    return rowToNode(row);
  });
}

export interface UpdateNodePatch {
  title?: string;
  bodyMd?: string | null;
  frontmatter?: Record<string, unknown> | null;
  owners?: string[] | null;
  domains?: string[] | null;
  relatedNodeIds?: number[] | null;
  status?: ContextNodeStatus;
  appendMd?: string;
}

export class ContextVersionConflictError extends Error {
  constructor(public readonly currentVersion: number) {
    super('context_version_conflict');
    this.name = 'ContextVersionConflictError';
  }
}

/** Apply a content/meta patch, bump the version, and append a version row. */
export async function updateNode(
  siteId: number,
  nodeId: number,
  patch: UpdateNodePatch,
  actor: ContextActor,
  options: { expectedVersion?: number } = {},
): Promise<ContextNode> {
  return db.transaction(async (tx) => {
    // FOR UPDATE serializes concurrent edits of the same node so two writers
    // can't both read version N and both insert version N+1 (which would violate
    // unique(node_id, version)).
    const [current] = await tx
      .select()
      .from(siteContextNodes)
      .where(and(eq(siteContextNodes.id, nodeId), eq(siteContextNodes.siteId, siteId)))
      .for('update');
    if (!current) throw new Error('node not found');
    if (options.expectedVersion !== undefined && current.version !== options.expectedVersion) {
      throw new ContextVersionConflictError(current.version);
    }
    if (patch.relatedNodeIds !== undefined && patch.relatedNodeIds !== null) {
      const relatedIds = [...new Set(patch.relatedNodeIds)];
      if (relatedIds.some((id) => !Number.isInteger(id) || id <= 0)) {
        throw new Error('related nodes not found for site');
      }
      if (relatedIds.length > 0) {
        const relatedRows = await tx
          .select({ id: siteContextNodes.id })
          .from(siteContextNodes)
          .where(
            and(eq(siteContextNodes.siteId, siteId), inArray(siteContextNodes.id, relatedIds)),
          );
        if (relatedRows.length !== relatedIds.length) {
          throw new Error('related nodes not found for site');
        }
      }
    }
    const nextVersion = current.version + 1;
    const nextBodyMd =
      patch.appendMd !== undefined
        ? [current.bodyMd?.trim(), patch.appendMd.trim()].filter(Boolean).join('\n\n') || null
        : patch.bodyMd !== undefined
          ? patch.bodyMd
          : current.bodyMd;
    const [row] = await tx
      .update(siteContextNodes)
      .set({
        title: patch.title ?? current.title,
        bodyMd: nextBodyMd,
        frontmatter: patch.frontmatter !== undefined ? patch.frontmatter : current.frontmatter,
        owners: patch.owners !== undefined ? patch.owners : current.owners,
        domains: patch.domains !== undefined ? patch.domains : current.domains,
        relatedNodeIds:
          patch.relatedNodeIds !== undefined ? patch.relatedNodeIds : current.relatedNodeIds,
        status: patch.status ?? current.status,
        version: nextVersion,
        source: actor.type,
        updatedByEmail: actor.email ?? null,
        updatedAt: new Date(),
      })
      .where(and(eq(siteContextNodes.id, nodeId), eq(siteContextNodes.siteId, siteId)))
      .returning();
    await tx.insert(siteContextNodeVersions).values({
      nodeId,
      version: nextVersion,
      title: row.title,
      bodyMd: row.bodyMd,
      frontmatter: row.frontmatter,
      owners: row.owners,
      domains: row.domains,
      relatedNodeIds: row.relatedNodeIds,
      status: row.status,
      writePolicy: row.writePolicy,
      changeType: 'edited',
      changedByType: actor.type,
      changedByRef: actor.ref ?? actor.email ?? null,
      agentRunId: actor.agentRunId ?? null,
    });
    return rowToNode(row);
  });
}

/** Archive a leaf document while preserving every attributed version. */
export async function archiveNode(
  siteId: number,
  nodeId: number,
  actor: ContextActor,
  expectedVersion: number,
): Promise<ContextNode> {
  return db.transaction(async (tx) => {
    const [current] = await tx
      .select()
      .from(siteContextNodes)
      .where(and(eq(siteContextNodes.id, nodeId), eq(siteContextNodes.siteId, siteId)))
      .for('update');
    if (!current) throw new Error('node not found');
    if (current.version !== expectedVersion) throw new ContextVersionConflictError(current.version);
    if (current.kind === 'root') throw new Error('cannot archive the root node');
    if (current.path === 'growth-memory') throw new Error('cannot archive Growth Memory');
    if (current.status === 'archived') throw new Error('context node is already archived');
    const [activeChild] = await tx
      .select({ id: siteContextNodes.id })
      .from(siteContextNodes)
      .where(
        and(
          eq(siteContextNodes.siteId, siteId),
          eq(siteContextNodes.parentId, nodeId),
          inArray(siteContextNodes.status, ['active', 'stale', 'unavailable']),
        ),
      )
      .limit(1);
    if (activeChild) throw new Error('archive child documents first');
    const nextVersion = current.version + 1;
    const [row] = await tx
      .update(siteContextNodes)
      .set({
        status: 'archived',
        version: nextVersion,
        source: actor.type,
        updatedByEmail: actor.email ?? null,
        updatedAt: new Date(),
      })
      .where(and(eq(siteContextNodes.id, nodeId), eq(siteContextNodes.siteId, siteId)))
      .returning();
    await tx.insert(siteContextNodeVersions).values({
      nodeId,
      version: nextVersion,
      title: row.title,
      bodyMd: row.bodyMd,
      frontmatter: row.frontmatter,
      owners: row.owners,
      domains: row.domains,
      relatedNodeIds: row.relatedNodeIds,
      status: row.status,
      writePolicy: row.writePolicy,
      changeType: 'removed',
      changedByType: actor.type,
      changedByRef: actor.ref ?? actor.email ?? null,
      agentRunId: actor.agentRunId ?? null,
    });
    return rowToNode(row);
  });
}

export async function getNodeVersions(nodeId: number) {
  return db
    .select()
    .from(siteContextNodeVersions)
    .where(eq(siteContextNodeVersions.nodeId, nodeId))
    .orderBy(asc(siteContextNodeVersions.version));
}

export async function restoreNodeVersion(
  siteId: number,
  nodeId: number,
  version: number,
  actor: ContextActor,
  expectedVersion: number,
): Promise<ContextNode> {
  const [snapshot] = await db
    .select()
    .from(siteContextNodeVersions)
    .where(
      and(eq(siteContextNodeVersions.nodeId, nodeId), eq(siteContextNodeVersions.version, version)),
    );
  if (!snapshot) throw new Error('context version not found');
  const node = await getNode(siteId, nodeId);
  if (!node) throw new Error('node not found');
  if (snapshot.status === 'archived')
    throw new Error('archived context snapshots cannot be restored');
  return updateNode(
    siteId,
    nodeId,
    {
      title: snapshot.title ?? node.title,
      bodyMd: snapshot.bodyMd,
      frontmatter: (snapshot.frontmatter as Record<string, unknown> | null) ?? null,
      owners: snapshot.owners as string[] | null,
      domains: snapshot.domains as string[] | null,
      relatedNodeIds: snapshot.relatedNodeIds as number[] | null,
      status: snapshot.status as ContextNodeStatus,
    },
    actor,
    { expectedVersion },
  );
}

// ───── Idempotent seed from site_profiles ─────

function profileToBody(p: typeof siteProfiles.$inferSelect): {
  body: string;
  fm: Record<string, unknown>;
} {
  const parts: string[] = [];
  if (p.tagline) parts.push(`**${p.tagline}**`);
  if (p.oneLiner) parts.push(p.oneLiner);
  if (p.descriptionShort) parts.push(p.descriptionShort);
  if (p.descriptionLong) parts.push(p.descriptionLong);
  if (p.notesMd) parts.push(p.notesMd);
  const fm: Record<string, unknown> = {};
  if (p.category) fm.category = p.category;
  if (p.pricingModel) fm.pricingModel = p.pricingModel;
  if (p.startingPriceUsd != null) fm.startingPriceUsd = p.startingPriceUsd;
  if (p.targetAudience) fm.targetAudience = p.targetAudience;
  if (p.primaryUrl) fm.primaryUrl = p.primaryUrl;
  if (Array.isArray(p.keyFeatures) && p.keyFeatures.length) fm.keyFeatures = p.keyFeatures;
  if (p.social && typeof p.social === 'object' && !Array.isArray(p.social)) {
    const {
      _arcops_social: _omit,
      _arcops_share_links: _omitShareLinks,
      _arcops_seo_audit: _omitSeoAudit,
      ...publicSocial
    } = p.social as Record<string, unknown>;
    if (Object.keys(publicSocial).length > 0) fm.social = publicSocial;
  }
  if (p.foundedYear) fm.foundedYear = p.foundedYear;
  return { body: parts.join('\n\n'), fm };
}

/**
 * Ensure the site has a root node; seed a 'product' node from the existing
 * site_profiles row if present (and not yet seeded), then ensure the system
 * Growth Memory lane exists. Idempotent across both current and previously
 * seeded sites — including the case where the root was created before a
 * site_profiles row existed, in which case the product seed recovers on a
 * later call once the profile is present.
 *
 * NOTE: deliberately lazy-seed-on-read — a read-scope GET /context can trigger
 * this first-time write. Accepted consciously: it's idempotent, one-time, and
 * scoped to a site the caller can already read; no data is exposed or destroyed.
 */
export async function ensureSiteContext(siteId: number): Promise<void> {
  let [root] = await db
    .select({ id: siteContextNodes.id })
    .from(siteContextNodes)
    .where(and(eq(siteContextNodes.siteId, siteId), isNull(siteContextNodes.parentId)));
  const actor: ContextActor = { type: 'human', ref: 'seed' };
  if (!root) {
    const [profile] = await db.select().from(siteProfiles).where(eq(siteProfiles.siteId, siteId));
    try {
      const createdRoot = await createNode({
        siteId,
        parentId: null,
        kind: 'root',
        title: profile?.productName || 'Site Context',
        bodyMd: null,
        source: 'human',
        actor,
      });
      root = { id: createdRoot.id };

      if (profile) {
        const { body, fm } = profileToBody(profile);
        await createNode({
          siteId,
          parentId: createdRoot.id,
          kind: 'domain',
          slug: 'product',
          title: 'Product',
          bodyMd: body || null,
          frontmatter: Object.keys(fm).length ? fm : null,
          source: 'human',
          actor,
        });
      }
    } catch (err) {
      if (!isUniqueViolation(err)) throw err;
      [root] = await db
        .select({ id: siteContextNodes.id })
        .from(siteContextNodes)
        .where(and(eq(siteContextNodes.siteId, siteId), isNull(siteContextNodes.parentId)));
    }
  }
  if (!root) throw new Error('context root unavailable');

  // Product node — idempotent ensure, mirroring the growth-memory lane below.
  // The product seed above is fenced inside `if (!root)`, so if the root was
  // created before any site_profiles row existed (a reachable ordering: a
  // read-scope GET /context or an Employee run can hit a fresh site before the
  // owner saves a profile), the bootstrap window would otherwise be closed
  // forever and the product node would never exist. Check-or-create here on
  // every call so a profile saved later still lifts once. This only bootstraps
  // when the node is missing; it never re-syncs subsequent profile edits, which
  // stay owner-maintained via the Context tab by design.
  const [productNode] = await db
    .select({ id: siteContextNodes.id })
    .from(siteContextNodes)
    .where(and(eq(siteContextNodes.siteId, siteId), eq(siteContextNodes.path, 'product')));
  if (!productNode) {
    const [profile] = await db.select().from(siteProfiles).where(eq(siteProfiles.siteId, siteId));
    if (profile) {
      try {
        const { body, fm } = profileToBody(profile);
        await createNode({
          siteId,
          parentId: root.id,
          kind: 'domain',
          slug: 'product',
          title: 'Product',
          bodyMd: body || null,
          frontmatter: Object.keys(fm).length ? fm : null,
          source: 'human',
          actor,
        });
      } catch (err) {
        if (!isUniqueViolation(err)) throw err;
      }
    }
  }

  const [growthMemory] = await db
    .select({ id: siteContextNodes.id })
    .from(siteContextNodes)
    .where(and(eq(siteContextNodes.siteId, siteId), eq(siteContextNodes.path, 'growth-memory')));
  if (growthMemory) return;
  try {
    await createNode({
      siteId,
      parentId: root.id,
      kind: 'domain',
      slug: 'growth-memory',
      title: 'Growth Memory',
      bodyMd: null,
      writePolicy: 'system_sync',
      source: 'human',
      actor,
    });
  } catch (err) {
    if (!isUniqueViolation(err)) throw err;
  }
}

function isUniqueViolation(err: unknown): boolean {
  // drizzle's `db.transaction` wraps the underlying postgres.js error under
  // `.cause`, so a top-level `code` check misses it and a concurrent-insert
  // race would re-throw instead of tolerating the unique violation. Walk the
  // cause chain (mirroring `postgresUniqueViolation` in db/seo-onboarding.ts
  // and `isAddressConflict` in email-integrations/addresses.ts).
  let current: unknown = err;
  for (let depth = 0; depth < 4 && current && typeof current === 'object'; depth += 1) {
    const candidate = current as { code?: unknown; cause?: unknown };
    if (candidate.code === '23505') return true;
    current = candidate.cause;
  }
  return false;
}
