import { sql } from 'drizzle-orm';
import { check, foreignKey, integer, jsonb, pgTable, text, timestamp } from 'drizzle-orm/pg-core';

import { sites } from './sites';

// Page-mapping provenance (issue #136 / survey S2): records who attested the
// page→source ownership. Rows without the marker predate the field and are
// treated as 'probe' (human-confirmed setup/probe). 'derived' rows are
// server-derived at propose/start-Work time from the homepage convention for
// new_page targets; they are exactly-one-file and no agent-reachable path may
// widen them (agentMappingPersistViolation).
export type SiteGitPageMappingProvenance = 'probe' | 'derived' | 'user';

export type SiteGitPageMappingRecord = {
  pageUrl: string;
  sourcePaths: string[];
  provenance?: SiteGitPageMappingProvenance;
};

export type SiteGitReleaseContract = {
  schemaVersion: 1;
  mode: 'github_merge';
  productionUrl: string;
  commitHeader: string;
};

export type SiteGitBuildProbe = {
  status: 'ready' | 'needs_action' | 'unsupported';
  reason: string;
  failedCommand: string | null;
  outputTail: string | null;
};

// V1 deliberately supports one Git-owned source per Site. Page mappings remain
// an explicit versioned snapshot so execution never trusts repository details
// supplied ad hoc by a work-card approval request.
export const siteGitSources = pgTable(
  'site_git_sources',
  {
    siteId: integer('site_id').primaryKey(),
    orgId: text('org_id').notNull(),
    repositoryUrl: text('repository_url').notNull(),
    defaultRef: text('default_ref').notNull(),
    refType: text('ref_type').$type<'branch' | 'commit'>().notNull().default('branch'),
    verificationCommands: jsonb('verification_commands').notNull().$type<string[]>(),
    buildProbe: jsonb('build_probe').$type<SiteGitBuildProbe>(),
    pageMappings: jsonb('page_mappings').notNull().$type<SiteGitPageMappingRecord[]>(),
    releaseContract: jsonb('release_contract').$type<SiteGitReleaseContract>(),
    runtimeApprovalActor: text('runtime_approval_actor'),
    runtimeApprovedAt: timestamp('runtime_approved_at', { withTimezone: true, mode: 'date' }),
    archivedAt: timestamp('archived_at', { withTimezone: true, mode: 'date' }),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'date' }).defaultNow().notNull(),
  },
  (t) => [
    foreignKey({
      columns: [t.orgId, t.siteId],
      foreignColumns: [sites.orgId, sites.id],
      name: 'site_git_sources_org_site_fk',
    }).onDelete('cascade'),
    check('site_git_sources_repository_len_ck', sql`length(${t.repositoryUrl}) BETWEEN 1 AND 500`),
    check('site_git_sources_ref_len_ck', sql`length(${t.defaultRef}) BETWEEN 1 AND 200`),
    check('site_git_sources_ref_type_ck', sql`${t.refType} IN ('branch', 'commit')`),
    check(
      'site_git_sources_commands_array_ck',
      sql`jsonb_typeof(${t.verificationCommands}) = 'array'`,
    ),
    check('site_git_sources_pages_array_ck', sql`jsonb_typeof(${t.pageMappings}) = 'array'`),
    check(
      'site_git_sources_release_contract_object_ck',
      sql`${t.releaseContract} IS NULL OR jsonb_typeof(${t.releaseContract}) = 'object'`,
    ),
  ],
);
