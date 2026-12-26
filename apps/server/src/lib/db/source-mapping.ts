import { and, eq, inArray, notInArray, sql } from 'drizzle-orm';

import {
  codingHandoffs,
  githubSiteBindings,
  growthWorkCards,
  siteGitSources,
  sites,
  type SiteGitPageMappingRecord,
} from '@/db/schema';
import {
  pageUrlBelongsToDomain,
  type ReleaseContractInput,
  type SiteGitSourceInput,
} from '@/lib/source-mapping';
import { TenantError, translateSchemaDrift, type TenantScope } from './internal';

const LIVE_HANDOFF_STATUSES = [
  'created',
  'dispatched',
  'accepted',
  'running',
  'receipt_submitted',
  'manual_handoff_required',
] as const;

export class SourceMappingArchiveError extends TenantError {
  constructor(
    code:
      | 'site_git_source_not_found'
      | 'site_git_source_already_archived'
      | 'site_git_source_not_orphaned',
    message: string,
    public readonly references: string[] = [],
  ) {
    super(code === 'site_git_source_not_found' ? 404 : 409, code, message);
    this.name = 'SourceMappingArchiveError';
  }
}

export async function archiveOrphanedSiteGitSource(
  ctx: TenantScope,
  siteId: number,
  reason: string,
) {
  await ctx.assertSiteInOrg(siteId);

  return ctx.db.transaction(async (tx) => {
    const [source] = await tx
      .select({
        siteId: siteGitSources.siteId,
        repositoryUrl: siteGitSources.repositoryUrl,
        archivedAt: siteGitSources.archivedAt,
      })
      .from(siteGitSources)
      .where(and(eq(siteGitSources.orgId, ctx.orgId), eq(siteGitSources.siteId, siteId)))
      .for('update');

    if (!source) {
      throw new SourceMappingArchiveError(
        'site_git_source_not_found',
        'No source mapping exists for this Site.',
      );
    }
    if (source.archivedAt) {
      throw new SourceMappingArchiveError(
        'site_git_source_already_archived',
        'This source mapping is already archived.',
      );
    }

    const [binding] = await tx
      .select({ siteId: githubSiteBindings.siteId })
      .from(githubSiteBindings)
      .where(
        and(
          eq(githubSiteBindings.orgId, ctx.orgId),
          eq(githubSiteBindings.siteId, siteId),
          eq(githubSiteBindings.status, 'active'),
        ),
      )
      .limit(1);

    const [workCard] = await tx
      .select({ id: growthWorkCards.id, status: growthWorkCards.status })
      .from(growthWorkCards)
      .where(
        and(
          eq(growthWorkCards.siteId, siteId),
          notInArray(growthWorkCards.status, ['done', 'canceled']),
        ),
      )
      .limit(1);

    const [handoff] = await tx
      .select({ id: codingHandoffs.id, status: codingHandoffs.status })
      .from(codingHandoffs)
      .where(
        and(
          eq(codingHandoffs.siteId, siteId),
          inArray(codingHandoffs.status, LIVE_HANDOFF_STATUSES),
        ),
      )
      .limit(1);

    const references = [
      ...(binding ? ['active_github_binding'] : []),
      ...(workCard ? [`work_card:${workCard.id}:${workCard.status}`] : []),
      ...(handoff ? [`coding_handoff:${handoff.id}:${handoff.status}`] : []),
    ];
    if (references.length > 0) {
      throw new SourceMappingArchiveError(
        'site_git_source_not_orphaned',
        'The source mapping still has live execution references and cannot be archived.',
        references,
      );
    }

    const archivedAt = new Date();
    const [archived] = await tx
      .update(siteGitSources)
      .set({ archivedAt, updatedAt: archivedAt })
      .where(and(eq(siteGitSources.orgId, ctx.orgId), eq(siteGitSources.siteId, siteId)))
      .returning({
        siteId: siteGitSources.siteId,
        repositoryUrl: siteGitSources.repositoryUrl,
        archivedAt: siteGitSources.archivedAt,
      });

    return { ...archived, reason };
  });
}

export async function getSiteGitSource(ctx: TenantScope, siteId: number) {
  await ctx.assertSiteInOrg(siteId);
  const rows = await ctx.exec<{
    site_id: number;
    repository_url: string;
    default_ref: string;
    ref_type: 'branch' | 'commit';
    verification_commands: string[];
    build_probe: import('@/db/schema/site-git-sources').SiteGitBuildProbe | null;
    page_mappings: SiteGitPageMappingRecord[];
    release_contract: {
      schemaVersion: 1;
      mode: 'github_merge';
      productionUrl: string;
      commitHeader: string;
    } | null;
    runtime_approval_actor: string | null;
    runtime_approved_at: Date | string | null;
    archived_at: Date | string | null;
    created_at: Date | string;
    updated_at: Date | string;
  }>(sql`
    SELECT
      site_id,
      repository_url,
      default_ref,
      ref_type,
      verification_commands,
      build_probe,
      page_mappings,
      release_contract,
      runtime_approval_actor,
      runtime_approved_at,
      archived_at,
      created_at,
      updated_at
    FROM site_git_sources
    WHERE org_id = ${ctx.orgId}
      AND site_id = ${siteId}
    LIMIT 1
  `);
  return rows[0] ?? null;
}

function toPageMappingRecord(
  mapping: SiteGitSourceInput['page_mappings'][number],
): SiteGitPageMappingRecord {
  return mapping.provenance
    ? {
        pageUrl: mapping.page_url,
        sourcePaths: mapping.source_paths,
        provenance: mapping.provenance,
      }
    : { pageUrl: mapping.page_url, sourcePaths: mapping.source_paths };
}

export async function replaceSiteGitSource(
  ctx: TenantScope,
  siteId: number,
  input: SiteGitSourceInput,
) {
  try {
    await ctx.db.transaction(async (tx) => {
      await ctx.lockSiteInOrg(tx, siteId);
      const [site] = await tx
        .select({ domain: sites.domain })
        .from(sites)
        .where(and(eq(sites.id, siteId), eq(sites.orgId, ctx.orgId)))
        .limit(1);
      if (!site) throw new TenantError(404, 'not_found', 'Site not found.');
      const invalidPage = input.page_mappings.find(
        (mapping) => !pageUrlBelongsToDomain(mapping.page_url, site.domain),
      );
      if (invalidPage) {
        throw new TenantError(
          422,
          'source_mapping_domain_mismatch',
          'Every mapped page must belong to the Site domain.',
        );
      }
      if (
        input.release_contract &&
        !pageUrlBelongsToDomain(input.release_contract.production_url, site.domain)
      ) {
        throw new TenantError(
          422,
          'release_contract_domain_mismatch',
          'The production readback URL must belong to the Site domain.',
        );
      }

      const now = new Date();
      await tx
        .insert(siteGitSources)
        .values({
          siteId,
          orgId: ctx.orgId,
          repositoryUrl: input.repository_url,
          defaultRef: input.ref,
          refType: input.ref_type,
          verificationCommands: input.verification_commands,
          buildProbe: null,
          pageMappings: input.page_mappings.map(toPageMappingRecord),
          releaseContract: input.release_contract
            ? {
                schemaVersion: input.release_contract.schema_version,
                mode: input.release_contract.mode,
                productionUrl: input.release_contract.production_url,
                commitHeader: input.release_contract.commit_header,
              }
            : null,
          createdAt: now,
          updatedAt: now,
        })
        .onConflictDoUpdate({
          target: siteGitSources.siteId,
          set: {
            orgId: ctx.orgId,
            repositoryUrl: input.repository_url,
            defaultRef: input.ref,
            refType: input.ref_type,
            verificationCommands: input.verification_commands,
            buildProbe: null,
            pageMappings: input.page_mappings.map(toPageMappingRecord),
            releaseContract: input.release_contract
              ? {
                  schemaVersion: input.release_contract.schema_version,
                  mode: input.release_contract.mode,
                  productionUrl: input.release_contract.production_url,
                  commitHeader: input.release_contract.commit_header,
                }
              : null,
            archivedAt: null,
            updatedAt: now,
          },
        });
    });
    return await getSiteGitSource(ctx, siteId);
  } catch (error: any) {
    translateSchemaDrift(error);
  }
}

export async function setSiteGitReleaseContract(
  ctx: TenantScope,
  siteId: number,
  input: ReleaseContractInput,
) {
  try {
    await ctx.db.transaction(async (tx) => {
      await ctx.lockSiteInOrg(tx, siteId);
      const [site] = await tx
        .select({ domain: sites.domain })
        .from(sites)
        .where(and(eq(sites.id, siteId), eq(sites.orgId, ctx.orgId)))
        .limit(1);
      if (!site) throw new TenantError(404, 'not_found', 'Site not found.');
      if (!pageUrlBelongsToDomain(input.production_url, site.domain)) {
        throw new TenantError(
          422,
          'release_contract_domain_mismatch',
          'The production readback URL must belong to the Site domain.',
        );
      }
      const now = new Date();
      const updated = await tx
        .update(siteGitSources)
        .set({
          releaseContract: {
            schemaVersion: input.schema_version,
            mode: input.mode,
            productionUrl: input.production_url,
            commitHeader: input.commit_header,
          },
          updatedAt: now,
        })
        .where(and(eq(siteGitSources.siteId, siteId), eq(siteGitSources.orgId, ctx.orgId)))
        .returning({ siteId: siteGitSources.siteId });
      if (updated.length !== 1) {
        throw new TenantError(
          404,
          'source_mapping_required',
          'Configure a Site source mapping first.',
        );
      }
    });
    return await getSiteGitSource(ctx, siteId);
  } catch (error: any) {
    translateSchemaDrift(error);
  }
}
