import {
  pgTable,
  serial,
  integer,
  text,
  timestamp,
  jsonb,
  index,
  uniqueIndex,
  check,
  foreignKey,
} from 'drizzle-orm/pg-core';
import { sql } from 'drizzle-orm';
import { sites } from './sites';

// Per-site Context Tree — the living, versioned knowledge base that replaces the
// flat site_profiles blob. Modeled on first-tree's Context Tree: one node per
// domain/decision/design, each a markdown body + structured frontmatter, arranged
// as a tree (parentId) with soft cross-links (relatedNodeIds). The tree is the
// agent's long-term memory: it reads it before acting and proposes updates (as
// approvable agent_actions) so the context compounds with operation.
//
// site_profiles stays for now (ProfileTab still edits it); a site's profile is
// seeded into a 'product' node on first Context access. Profile removal happens
// once the Context tab reaches parity.

export const siteContextNodes = pgTable(
  'site_context_nodes',
  {
    id: serial('id').primaryKey(),
    siteId: integer('site_id')
      .notNull()
      .references(() => sites.id, { onDelete: 'cascade' }),
    // NULL parent = the site's root node. Self-FK cascades so deleting a subtree is atomic.
    parentId: integer('parent_id'),
    kind: text('kind').notNull(), // root | domain | subdomain | leaf
    slug: text('slug').notNull(), // url-safe id, unique among siblings
    // Materialized path from root (root = ''), e.g. 'product', 'product/pricing'.
    // Lets the renderer/agent fetch a subtree and build stable references cheaply.
    path: text('path').notNull(),
    title: text('title').notNull(),
    owners: jsonb('owners'), // string[] of owner refs (email / 'agent')
    domains: jsonb('domains'), // string[] domain tags
    relatedNodeIds: jsonb('related_node_ids'), // number[] soft links (DAG cross-refs)
    bodyMd: text('body_md'),
    frontmatter: jsonb('frontmatter'), // kind-specific structured fields
    status: text('status').notNull().default('active'), // active | stale | unavailable | archived
    // Human-owned Brief nodes always require review for Employee writes. The
    // only auto lane in V1 is the system-created Growth Memory node.
    writePolicy: text('write_policy').notNull().default('human_review'),
    factKind: text('fact_kind').notNull().default('general'), // general | auto_derived | policy
    staleAfter: timestamp('stale_after', { withTimezone: true, mode: 'date' }),
    sourceCommitSha: text('source_commit_sha'),
    version: integer('version').notNull().default(1),
    source: text('source').notNull().default('human'), // human | agent
    updatedByEmail: text('updated_by_email'),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'date' }).defaultNow().notNull(),
  },
  (t) => [
    foreignKey({
      columns: [t.parentId],
      foreignColumns: [t.id],
      name: 'site_context_nodes_parent_fk',
    }).onDelete('cascade'),
    uniqueIndex('site_context_nodes_site_path_uq').on(t.siteId, t.path),
    index('idx_site_context_nodes_site_parent').on(t.siteId, t.parentId),
    index('idx_site_context_nodes_site_fact_kind').on(t.siteId, t.factKind),
    check('site_context_nodes_kind', sql`${t.kind} IN ('root','domain','subdomain','leaf')`),
    check(
      'site_context_nodes_status',
      sql`${t.status} IN ('active','stale','unavailable','archived')`,
    ),
    check(
      'site_context_nodes_write_policy',
      sql`${t.writePolicy} IN ('human_review','system_sync','ci_sync','employee_auto')`,
    ),
    check(
      'site_context_nodes_fact_kind',
      sql`${t.factKind} IN ('general','auto_derived','policy')`,
    ),
    check('site_context_nodes_source', sql`${t.source} IN ('human','agent')`),
  ],
);

// Append-only version history — first-tree's per-commit change tracking. Every
// node mutation (human edit or approved agent proposal) writes one row so we can
// diff, attribute, and reason about freshness/decay over time.
export const siteContextNodeVersions = pgTable(
  'site_context_node_versions',
  {
    id: serial('id').primaryKey(),
    nodeId: integer('node_id')
      .notNull()
      .references(() => siteContextNodes.id, { onDelete: 'cascade' }),
    version: integer('version').notNull(),
    title: text('title'),
    bodyMd: text('body_md'),
    frontmatter: jsonb('frontmatter'),
    owners: jsonb('owners'),
    domains: jsonb('domains'),
    relatedNodeIds: jsonb('related_node_ids'),
    status: text('status').notNull(),
    writePolicy: text('write_policy').notNull(),
    factKind: text('fact_kind').notNull().default('general'),
    staleAfter: timestamp('stale_after', { withTimezone: true, mode: 'date' }),
    sourceCommitSha: text('source_commit_sha'),
    changeType: text('change_type').notNull(), // added | edited | removed
    changedByType: text('changed_by_type').notNull(), // human | agent
    changedByRef: text('changed_by_ref'), // email or run id
    agentRunId: integer('agent_run_id'),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).defaultNow().notNull(),
  },
  (t) => [
    // Unique (node_id, version) also serves node_id-prefix lookups — no separate index needed.
    uniqueIndex('site_context_node_versions_node_version_uq').on(t.nodeId, t.version),
    check(
      'site_context_node_versions_change_type',
      sql`${t.changeType} IN ('added','edited','removed')`,
    ),
    check('site_context_node_versions_changed_by', sql`${t.changedByType} IN ('human','agent')`),
    check(
      'site_context_node_versions_status',
      sql`${t.status} IN ('active','stale','unavailable','archived')`,
    ),
    check(
      'site_context_node_versions_write_policy',
      sql`${t.writePolicy} IN ('human_review','system_sync','ci_sync','employee_auto')`,
    ),
    check(
      'site_context_node_versions_fact_kind',
      sql`${t.factKind} IN ('general','auto_derived','policy')`,
    ),
  ],
);
