// src/lib/db/site-move.ts
// Domain module split out of lib/db/tenant.ts (TenantDB stays the facade).
// Method bodies moved verbatim; `ctx` carries what they used to read via
// `this`: orgId, the raw db handle, and the org-scoped exec/lock/assert
// helpers (implementations remain in tenant.ts, the sole raw-db module).

import { TenantError, translateSchemaDrift } from './internal';
import type { TenantScope } from './internal';
import { organization, sites } from '@/db/schema';
import { revokeSiteWidgetStreams } from '@/lib/widget/bus';
import { and, or, sql } from 'drizzle-orm';

function hasPostgresConstraint(error: unknown, constraintName: string): boolean {
  let current: unknown = error;
  for (let depth = 0; depth < 4 && current && typeof current === 'object'; depth += 1) {
    const candidate = current as {
      constraint?: unknown;
      constraint_name?: unknown;
      cause?: unknown;
    };
    if ((candidate.constraint ?? candidate.constraint_name) === constraintName) return true;
    current = candidate.cause;
  }
  return false;
}

export const SITE_MOVE_COMPOSITE_CONSTRAINTS = [
  'agent_conversations_org_site_fk',
  'bing_oauth_sessions_org_site_fk',
  'bing_site_bindings_org_site_fk',
  'discord_bots_org_site_fk',
  'discord_moderation_actions_org_site_fk',
  'discord_moderation_overrides_org_site_fk',
  'email_receive_addresses_org_site_fk',
  'email_site_channels_org_site_fk',
  'employee_inbox_states_org_site_fk',
  'github_install_sessions_org_site_fk',
  'github_pull_request_receipts_org_site_fk',
  'github_release_receipts_org_site_fk',
  'github_site_bindings_org_site_fk',
  'gsc_oauth_sessions_org_site_fk',
  'gsc_site_links_org_site_fk',
  'inbox_outbound_deliveries_org_site_fk',
  'indexnow_site_credentials_org_site_fk',
  'indexnow_submissions_org_site_fk',
  'ops_issues_org_site_fk',
  'platform_billing_events_org_site_fk',
  'platform_product_access_grants_org_site_fk',
  'platform_product_entitlements_org_site_fk',
  'seo_calendar_plans_org_site_fk',
  'seo_onboarding_drafts_org_site_fk',
  'site_git_sources_org_site_fk',
  'site_web_widgets_org_site_fk',
  'stripe_account_mapping_org_site_fk',
  'stripe_claim_candidate_org_site_fk',
  'stripe_claim_generation_org_site_fk',
  'stripe_claim_intents_target_site_fk',
  'stripe_site_bindings_org_site_fk',
  'telegram_bots_org_site_fk',
  'telegram_moderation_actions_org_site_fk',
  'telegram_moderation_overrides_org_site_fk',
  'translation_jobs_org_site_fk',
  'yandex_site_bindings_org_site_fk',
] as const;

function hasSiteMoveCompositeConstraint(error: unknown): boolean {
  return SITE_MOVE_COMPOSITE_CONSTRAINTS.some((constraint) =>
    hasPostgresConstraint(error, constraint),
  );
}

// ── site move between orgs (KEH-161 / spec §8.3.3-①) ─────────────────────
// A move is the ONE sanctioned cross-org operation. It originates from this
// org's context (the route asserts site membership first), and crosses into
// the target only through the actor's owner/admin membership there — never
// through a caller-supplied org claim (same rule as §1: the tenant is a
// property of the caller, and so is the move's destination authority).

// Assert the actor holds an owner/admin membership in THIS org (the source
// side of a move). Membership is checked against `member`, never inferred.
export async function assertOrgAdmin(ctx: TenantScope, baUserId: string): Promise<void> {
  const rows = await ctx.exec<{ role: string }>(sql`
    SELECT m.role FROM member m
    WHERE m.organization_id = ${ctx.orgId} AND m.user_id = ${baUserId}
    LIMIT 1
  `);
  if (rows.length === 0 || (rows[0].role !== 'owner' && rows[0].role !== 'admin')) {
    throw new TenantError(
      403,
      'org_admin_required',
      'Moving a site requires owner/admin membership in its current organization.',
    );
  }
}

// Resolve the org an actor may move sites INTO, matched by id OR slug. One
// null covers both "no such org" and "not an owner/admin member", so the
// route cannot leak org existence to non-members.
export async function adminOrgTarget(
  ctx: TenantScope,
  baUserId: string,
  slugOrId: string,
): Promise<{ id: string; slug: string; name: string } | null> {
  const rows = await ctx.exec<{ id: string; slug: string; name: string }>(sql`
    SELECT o.id, o.slug, o.name
    FROM organization o
    INNER JOIN member m ON m.organization_id = o.id
    WHERE (o.id = ${slugOrId} OR o.slug = ${slugOrId})
      AND m.user_id = ${baUserId}
      AND m.role IN ('owner', 'admin')
    LIMIT 1
  `);
  return rows[0] ?? null;
}

// The move itself. One transaction, with explicit provider-bound email
// preconditions plus the delivery re-home enforced by migration 0029's
// parent-side trigger:
//   1. sites.org_id — guarded by `AND org_id = <this org>` so the loser of
//      a race between two concurrent moves matches zero rows and gets a
//      409, never a silent double-move (§3: the constraint, here the WHERE
//      clause, is the guarantee; assertSiteInOrg is the nicer error).
//   2. site_integrations.org_id for the site's SITE-LEVEL rows — these
//      hold the site's live provider credentials; leaving them under the
//      source org would strand the credentials with the old tenant.
//      Org-level rows (site_id NULL) belong to the org, not the site, and
//      stay put.
//   3. Email v2 workspace connections never move with a site. Every channel
//      must already be disabled, and every v2 delivery accepted against the
//      source workspace's authorization must be terminal. Disabled local
//      channel bindings are detached before the parent move; provider
//      resources remain owned by the source workspace connection.
//   4. inbox_outbound_deliveries.org_id follows the site at the database
//      boundary. A currently `sending` delivery blocks the move instead of
//      allowing a lease claimed under one org to finish under another.
// History keyed only by site_id follows the site; outbound_events rows stay
// attributed to the org that emitted them as append-only audit history. The
// same rule covers attention_records and audit_events: they carry the org that
// minted them, every read is org-scoped, and a move therefore leaves them with
// the source org (pinned by tenant.move.pg.test.ts).
export async function moveSiteToOrg(ctx: TenantScope, siteId: number, targetOrgId: string) {
  try {
    const result = await ctx.db.transaction(async (tx) => {
      const lockedSite = (await tx.execute(sql`
        SELECT id FROM sites
        WHERE id = ${siteId} AND org_id = ${ctx.orgId}
        FOR UPDATE
      `)) as unknown as { id: number }[];
      if (lockedSite.length === 0) {
        throw new TenantError(
          409,
          'move_conflict',
          'Site is no longer in the source organization (concurrent move?).',
        );
      }

      // Provider grants are either Site-owned state that follows the Site or
      // Workspace-owned authority that must stay with the source Workspace.
      // Lock the Site-owned rows here; the parent Site lock prevents a new
      // composite-FK child from being inserted while the move is in flight.
      const lockedGscLinks = (await tx.execute(sql`
        SELECT site_id, workspace_connection_id
        FROM gsc_site_links
        WHERE org_id = ${ctx.orgId} AND site_id = ${siteId}
        FOR UPDATE
      `)) as unknown as Array<{ site_id: number; workspace_connection_id: number | null }>;
      if (lockedGscLinks.some((link) => link.workspace_connection_id !== null)) {
        throw new TenantError(
          409,
          'site_move_gsc_binding_attached',
          'Detach the Site from its Workspace GSC connection before moving it.',
        );
      }

      const bingBindings = (await tx.execute(sql`
        SELECT id
        FROM bing_site_bindings
        WHERE org_id = ${ctx.orgId} AND site_id = ${siteId}
        LIMIT 1
      `)) as unknown as Array<{ id: number }>;
      if (bingBindings.length > 0) {
        throw new TenantError(
          409,
          'site_move_bing_binding_attached',
          "Remove the Site's Workspace Bing binding before moving it.",
        );
      }

      const yandexBindings = (await tx.execute(sql`
        SELECT id
        FROM yandex_site_bindings
        WHERE org_id = ${ctx.orgId} AND site_id = ${siteId} AND status <> 'disabled'
        LIMIT 1
      `)) as unknown as Array<{ id: number }>;
      if (yandexBindings.length > 0) {
        throw new TenantError(
          409,
          'site_move_yandex_binding_attached',
          "Disconnect the Site's Workspace Yandex Webmaster binding before moving it.",
        );
      }

      const githubBindings = (await tx.execute(sql`
        SELECT site_id
        FROM github_site_bindings
        WHERE org_id = ${ctx.orgId} AND site_id = ${siteId}
        LIMIT 1
      `)) as unknown as Array<{ site_id: number }>;
      if (githubBindings.length > 0) {
        throw new TenantError(
          409,
          'site_move_github_binding_attached',
          "Remove the Site's Workspace GitHub repository binding before moving it.",
        );
      }

      const stripeOwnershipRows = (await tx.execute(sql`
        SELECT kind
        FROM (
          SELECT 'binding'::text AS kind
          FROM stripe_site_bindings
          WHERE org_id = ${ctx.orgId} AND site_id = ${siteId}

          UNION ALL

          SELECT 'mapping'::text AS kind
          FROM stripe_account_mappings
          WHERE org_id = ${ctx.orgId} AND site_id = ${siteId}

          UNION ALL

          SELECT 'candidate'::text AS kind
          FROM stripe_account_claim_candidates
          WHERE org_id = ${ctx.orgId} AND site_id = ${siteId}

          UNION ALL

          SELECT 'generation'::text AS kind
          FROM stripe_account_claim_generations
          WHERE org_id = ${ctx.orgId} AND active_site_id = ${siteId}

          UNION ALL

          SELECT 'intent'::text AS kind
          FROM stripe_account_claim_intents
          WHERE target_org_id = ${ctx.orgId} AND target_site_id = ${siteId}
        ) provider_rows
        LIMIT 1
      `)) as unknown as Array<{ kind: string }>;
      if (stripeOwnershipRows.length > 0) {
        throw new TenantError(
          409,
          'site_move_stripe_ownership_attached',
          "Finish or retire the Site's Stripe ownership workflow before moving it.",
        );
      }

      // An Arcops subscription is owned by the source Workspace's Stripe
      // Customer and its metadata freezes both org and Site. A Site move
      // cannot silently transfer that financial authority to another org.
      const platformBillingRows = (await tx.execute(sql`
        SELECT kind
        FROM (
          SELECT 'entitlement'::text AS kind
          FROM platform_product_entitlements
          WHERE org_id = ${ctx.orgId} AND site_id = ${siteId}

          UNION ALL

          SELECT 'event'::text AS kind
          FROM platform_billing_events
          WHERE org_id = ${ctx.orgId} AND site_id = ${siteId}
        ) platform_billing_rows
        LIMIT 1
      `)) as unknown as Array<{ kind: string }>;
      if (platformBillingRows.length > 0) {
        throw new TenantError(
          409,
          'site_move_platform_billing_attached',
          'Resolve the Product subscription with Arcops support before moving this Site.',
        );
      }

      const lockedIndexNowCredentials = (await tx.execute(sql`
        SELECT id
        FROM indexnow_site_credentials
        WHERE org_id = ${ctx.orgId} AND site_id = ${siteId}
        FOR UPDATE
      `)) as unknown as Array<{ id: number }>;
      const lockedIndexNowSubmissions = (await tx.execute(sql`
        SELECT id, status
        FROM indexnow_submissions
        WHERE org_id = ${ctx.orgId} AND site_id = ${siteId}
        FOR UPDATE
      `)) as unknown as Array<{ id: number; status: string }>;
      if (lockedIndexNowSubmissions.some((submission) => submission.status === 'dispatching')) {
        throw new TenantError(
          409,
          'site_move_indexnow_submission_in_progress',
          'Wait for the active IndexNow submission to finish before moving this Site.',
        );
      }

      const graphConflicts = (await tx.execute(sql`
        SELECT kind, id
        FROM (
          SELECT 'event'::text AS kind, event.id
          FROM agent_events event
          LEFT JOIN agent_sources source ON source.id = event.source_id
          WHERE (
            event.site_id = ${siteId}
            AND source.id IS NOT NULL
            AND source.site_id IS DISTINCT FROM ${siteId}
          ) OR (
            source.site_id = ${siteId}
            AND event.site_id IS NOT NULL
            AND event.site_id <> ${siteId}
          )

          UNION ALL

          SELECT 'run'::text AS kind, run.id
          FROM agent_runs run
          LEFT JOIN agent_events event ON event.id = run.event_id
          LEFT JOIN agent_sources source ON source.id = event.source_id
          WHERE (
            run.site_id = ${siteId}
            AND event.id IS NOT NULL
            AND COALESCE(event.site_id, source.site_id) IS DISTINCT FROM ${siteId}
          ) OR (
            COALESCE(event.site_id, source.site_id) = ${siteId}
            AND run.site_id IS NOT NULL
            AND run.site_id <> ${siteId}
          )

          UNION ALL

          SELECT 'action'::text AS kind, action.id
          FROM issue_actions action
          LEFT JOIN inbox_threads thread ON thread.id = action.inbox_thread_id
          LEFT JOIN site_context_nodes node ON node.id = action.context_node_id
          LEFT JOIN agent_runs run ON run.id = action.created_by_run_id
          LEFT JOIN agent_events event ON event.id = run.event_id
          LEFT JOIN agent_sources source ON source.id = event.source_id
          WHERE (
            action.site_id = ${siteId}
            OR thread.site_id = ${siteId}
            OR node.site_id = ${siteId}
            OR COALESCE(run.site_id, event.site_id, source.site_id) = ${siteId}
          ) AND (
            (action.site_id IS NOT NULL AND action.site_id <> ${siteId})
            OR (action.inbox_thread_id IS NOT NULL AND thread.site_id IS DISTINCT FROM ${siteId})
            OR (action.context_node_id IS NOT NULL AND node.site_id IS DISTINCT FROM ${siteId})
            OR (
              action.created_by_run_id IS NOT NULL
              AND COALESCE(run.site_id, event.site_id, source.site_id) IS DISTINCT FROM ${siteId}
            )
          )
        ) conflicts
        LIMIT 1
      `)) as unknown as { kind: string; id: number }[];
      if (graphConflicts.length > 0) {
        throw new TenantError(
          409,
          'agent_graph_scope_conflict',
          'Resolve the agent history scope conflict before moving this site.',
        );
      }

      // Lock every site-bound action, not only rows already running. This is
      // the claim-vs-move serialization point: a concurrent claim either
      // commits first and is observed as running, or waits until this move
      // cancels the pending row and then loses its pending-state CAS.
      const lockedActions = (await tx.execute(sql`
        SELECT a.id, a.execution_state
        FROM issue_actions a
        WHERE (
            a.site_id = ${siteId}
            OR a.inbox_thread_id IN (SELECT id FROM inbox_threads WHERE site_id = ${siteId})
            OR a.context_node_id IN (SELECT id FROM site_context_nodes WHERE site_id = ${siteId})
            OR a.created_by_run_id IN (
              SELECT run.id FROM agent_runs run
              LEFT JOIN agent_events event ON event.id = run.event_id
              LEFT JOIN agent_sources source ON source.id = event.source_id
              WHERE run.site_id = ${siteId}
                 OR event.site_id = ${siteId}
                 OR source.site_id = ${siteId}
            )
          )
        FOR UPDATE OF a
      `)) as unknown as { id: number; execution_state: string }[];
      if (lockedActions.some((action) => action.execution_state === 'running')) {
        throw new TenantError(
          409,
          'agent_action_in_progress',
          'Wait for the active agent action to finish before moving this site.',
        );
      }

      // Email provider connections are workspace-owned and deliberately do
      // not follow a site. Requiring an explicit channel disable first makes
      // the provider-side rule inert before the local binding is detached;
      // silently deleting an active binding here could black-hole inbound
      // mail while the provider continues routing to Arcops.
      const lockedEmailChannels = (await tx.execute(sql`
        SELECT id, status
        FROM email_site_channels
        WHERE org_id = ${ctx.orgId} AND site_id = ${siteId}
        FOR UPDATE
      `)) as unknown as { id: number; status: string }[];
      if (lockedEmailChannels.some((channel) => channel.status !== 'disabled')) {
        throw new TenantError(
          409,
          'email_channels_active',
          'Disable every email channel before moving this site.',
        );
      }

      // A v2 binding names a workspace connection authorization generation.
      // Moving an accepted delivery would change its org while its frozen
      // grant remains in the source org. Fail closed instead. Compatibility
      // bindings are site-owned and continue to follow the existing 0029
      // delivery re-home behavior.
      const pendingV2Deliveries = (await tx.execute(sql`
        SELECT id
        FROM inbox_outbound_deliveries
        WHERE org_id = ${ctx.orgId}
          AND site_id = ${siteId}
          AND status IN ('queued', 'sending')
          AND provider_binding_key LIKE 'v2:%'
        FOR UPDATE
      `)) as unknown as { id: number }[];
      if (pendingV2Deliveries.length > 0) {
        throw new TenantError(
          409,
          'email_delivery_pending',
          'Resolve accepted v2 email deliveries before moving this site.',
        );
      }

      const detachedEmailChannels = (await tx.execute(sql`
        DELETE FROM email_site_channels
        WHERE org_id = ${ctx.orgId}
          AND site_id = ${siteId}
          AND status = 'disabled'
        RETURNING id
      `)) as unknown as { id: number }[];

      await tx.execute(sql`
        DELETE FROM yandex_site_bindings
        WHERE org_id = ${ctx.orgId}
          AND site_id = ${siteId}
          AND status = 'disabled'
        RETURNING id
      `);

      // OAuth sessions are one-time drafts bound to the source Workspace.
      // Moving the Site invalidates them instead of allowing a later callback
      // to attach source-Workspace authority to the target Workspace.
      const canceledGscOAuthSessions = (await tx.execute(sql`
        DELETE FROM gsc_oauth_sessions
        WHERE org_id = ${ctx.orgId} AND site_id = ${siteId}
        RETURNING state_hash
      `)) as unknown as Array<{ state_hash: string }>;
      const canceledBingOAuthSessions = (await tx.execute(sql`
        DELETE FROM bing_oauth_sessions
        WHERE org_id = ${ctx.orgId} AND site_id = ${siteId}
        RETURNING state_hash
      `)) as unknown as Array<{ state_hash: string }>;
      const canceledGithubInstallSessions = (await tx.execute(sql`
        DELETE FROM github_install_sessions
        WHERE org_id = ${ctx.orgId} AND site_id = ${siteId}
        RETURNING state_hash
      `)) as unknown as Array<{ state_hash: string }>;

      // Publish receipts are Site-owned immutable history. They carry no
      // installation token or provider authority, so they follow the Site
      // while the Workspace-owned GitHub binding must be detached first.
      const githubPublishReceipts = (await tx.execute(sql`
        SELECT id
        FROM github_pull_request_receipts
        WHERE org_id = ${ctx.orgId} AND site_id = ${siteId}
        FOR UPDATE
      `)) as unknown as Array<{ id: number }>;
      if (githubPublishReceipts.length > 0) {
        await tx.execute(sql`
          CREATE TEMP TABLE arcops_site_move_github_publish_receipts
          ON COMMIT DROP AS
          SELECT *
          FROM github_pull_request_receipts
          WHERE org_id = ${ctx.orgId} AND site_id = ${siteId}
        `);
        await tx.execute(sql`
          DELETE FROM github_pull_request_receipts
          WHERE org_id = ${ctx.orgId} AND site_id = ${siteId}
        `);
      }

      const employeeInboxStates = (await tx.execute(sql`
        SELECT subject_key
        FROM employee_inbox_states
        WHERE org_id = ${ctx.orgId} AND site_id = ${siteId}
        FOR UPDATE
      `)) as unknown as Array<{ subject_key: string }>;
      if (employeeInboxStates.length > 0) {
        await tx.execute(sql`
          CREATE TEMP TABLE arcops_site_move_employee_inbox_states
          ON COMMIT DROP AS
          SELECT *
          FROM employee_inbox_states
          WHERE org_id = ${ctx.orgId} AND site_id = ${siteId}
        `);
        await tx.execute(sql`
          DELETE FROM employee_inbox_states
          WHERE org_id = ${ctx.orgId} AND site_id = ${siteId}
        `);
      }

      // Non-Stripe internal/complimentary access grants follow the Site. Their
      // immediate composite FK requires remove/reinsert around UPDATE sites.
      const platformAccessGrants = (await tx.execute(sql`
        SELECT grant_uid
        FROM platform_product_access_grants
        WHERE org_id = ${ctx.orgId} AND site_id = ${siteId}
        FOR UPDATE
      `)) as unknown as Array<{ grant_uid: string }>;
      if (platformAccessGrants.length > 0) {
        await tx.execute(sql`
          CREATE TEMP TABLE arcops_site_move_platform_access_grants
          ON COMMIT DROP AS
          SELECT *
          FROM platform_product_access_grants
          WHERE org_id = ${ctx.orgId} AND site_id = ${siteId}
        `);
        await tx.execute(sql`
          DELETE FROM platform_product_access_grants
          WHERE org_id = ${ctx.orgId} AND site_id = ${siteId}
        `);
      }

      // Legacy GSC links have no Workspace connection and are Site-owned.
      // Remove/reinsert around the immediate composite FK while preserving
      // the complete row and its historical timestamps.
      const legacyGscLinks = (await tx.execute(sql`
        DELETE FROM gsc_site_links
        WHERE org_id = ${ctx.orgId}
          AND site_id = ${siteId}
          AND workspace_connection_id IS NULL
        RETURNING
          site_id,
          gsc_property,
          status,
          binding_version,
          last_sync_at,
          last_error,
          linked_at,
          updated_at
      `)) as unknown as Array<{
        site_id: number;
        gsc_property: string;
        status: string | null;
        binding_version: number;
        last_sync_at: Date | null;
        last_error: string | null;
        linked_at: Date;
        updated_at: Date;
      }>;

      // IndexNow credentials and submission history are Site-owned. Keep the
      // snapshot server-side so a Site with a long submission history does
      // not load unbounded JSON payloads into the application process.
      if (lockedIndexNowCredentials.length > 0) {
        await tx.execute(sql`
          CREATE TEMP TABLE arcops_site_move_indexnow_credentials
          ON COMMIT DROP AS
          SELECT *
          FROM indexnow_site_credentials
          WHERE org_id = ${ctx.orgId} AND site_id = ${siteId}
        `);
        await tx.execute(sql`
          CREATE TEMP TABLE arcops_site_move_indexnow_submissions
          ON COMMIT DROP AS
          SELECT *
          FROM indexnow_submissions
          WHERE org_id = ${ctx.orgId} AND site_id = ${siteId}
        `);
        await tx.execute(sql`
          DELETE FROM indexnow_submissions
          WHERE org_id = ${ctx.orgId} AND site_id = ${siteId}
        `);
        await tx.execute(sql`
          DELETE FROM indexnow_site_credentials
          WHERE org_id = ${ctx.orgId} AND site_id = ${siteId}
        `);
      }

      // Lock telegram_bots FIRST (matching DELETE /telegram/bots/:botId lock order)
      // so concurrent bot deletion cannot deadlock against moderation action deletes.
      // Then stage & delete moderation actions/overrides BEFORE deleting telegram_bots
      // so bot_id is preserved (telegram_moderation_actions.bot_id uses ON DELETE SET NULL).
      const lockedTelegramBots = (await tx.execute(sql`
        SELECT id
        FROM telegram_bots
        WHERE org_id = ${ctx.orgId} AND site_id = ${siteId}
        FOR UPDATE
      `)) as unknown as Array<{ id: number }>;
      const lockedTelegramModActions = (await tx.execute(sql`
        SELECT id
        FROM telegram_moderation_actions
        WHERE org_id = ${ctx.orgId} AND site_id = ${siteId}
        FOR UPDATE
      `)) as unknown as Array<{ id: number }>;
      if (lockedTelegramModActions.length > 0) {
        await tx.execute(sql`
          CREATE TEMP TABLE arcops_site_move_telegram_mod_actions
          ON COMMIT DROP AS
          SELECT *
          FROM telegram_moderation_actions
          WHERE org_id = ${ctx.orgId} AND site_id = ${siteId}
        `);
        await tx.execute(sql`
          DELETE FROM telegram_moderation_actions
          WHERE org_id = ${ctx.orgId} AND site_id = ${siteId}
        `);
      }
      const lockedTelegramModOverrides = (await tx.execute(sql`
        SELECT id
        FROM telegram_moderation_overrides
        WHERE org_id = ${ctx.orgId} AND site_id = ${siteId}
        FOR UPDATE
      `)) as unknown as Array<{ id: number }>;
      if (lockedTelegramModOverrides.length > 0) {
        await tx.execute(sql`
          CREATE TEMP TABLE arcops_site_move_telegram_mod_overrides
          ON COMMIT DROP AS
          SELECT *
          FROM telegram_moderation_overrides
          WHERE org_id = ${ctx.orgId} AND site_id = ${siteId}
        `);
        await tx.execute(sql`
          DELETE FROM telegram_moderation_overrides
          WHERE org_id = ${ctx.orgId} AND site_id = ${siteId}
        `);
      }

      // Telegram bots are Site-owned (per-site bot token/secret) and carry
      // an immediate composite FK onto sites(org_id, id). Stage bots, buffers,
      // seen updates, and thread references before updating sites.org_id.
      if (lockedTelegramBots.length > 0) {
        await tx.execute(sql`
          CREATE TEMP TABLE arcops_site_move_telegram_bots
          ON COMMIT DROP AS
          SELECT *
          FROM telegram_bots
          WHERE org_id = ${ctx.orgId} AND site_id = ${siteId}
        `);
        await tx.execute(sql`
          CREATE TEMP TABLE arcops_site_move_telegram_buffers
          ON COMMIT DROP AS
          SELECT b.*
          FROM telegram_inbound_buffers b
          WHERE b.bot_id IN (SELECT id FROM arcops_site_move_telegram_bots)
        `);
        await tx.execute(sql`
          CREATE TEMP TABLE arcops_site_move_telegram_updates_seen
          ON COMMIT DROP AS
          SELECT u.*
          FROM telegram_updates_seen u
          WHERE u.bot_id IN (SELECT id FROM arcops_site_move_telegram_bots)
        `);
        await tx.execute(sql`
          CREATE TEMP TABLE arcops_site_move_telegram_threads
          ON COMMIT DROP AS
          SELECT id, tg_bot_id
          FROM inbox_threads
          WHERE site_id = ${siteId} AND tg_bot_id IS NOT NULL
        `);
        await tx.execute(sql`
          DELETE FROM telegram_bots
          WHERE org_id = ${ctx.orgId} AND site_id = ${siteId}
        `);
      }

      // Discord bots are Site-owned (per-site bot token/guild) and carry an immediate
      // composite FK onto sites(org_id, id). Lock discord_bots FIRST (canonical lock order
      // `sites -> discord_bots -> discord_moderation_*`), then stage & delete moderation rows
      // BEFORE deleting discord_bots so bot_id is preserved (ON DELETE SET NULL).
      const lockedDiscordBots = (await tx.execute(sql`
        SELECT id
        FROM discord_bots
        WHERE org_id = ${ctx.orgId} AND site_id = ${siteId}
        FOR UPDATE
      `)) as unknown as Array<{ id: number }>;
      const lockedDiscordModActions = (await tx.execute(sql`
        SELECT id
        FROM discord_moderation_actions
        WHERE org_id = ${ctx.orgId} AND site_id = ${siteId}
        FOR UPDATE
      `)) as unknown as Array<{ id: number }>;
      if (lockedDiscordModActions.length > 0) {
        await tx.execute(sql`
          CREATE TEMP TABLE arcops_site_move_discord_mod_actions
          ON COMMIT DROP AS
          SELECT *
          FROM discord_moderation_actions
          WHERE org_id = ${ctx.orgId} AND site_id = ${siteId}
        `);
        await tx.execute(sql`
          DELETE FROM discord_moderation_actions
          WHERE org_id = ${ctx.orgId} AND site_id = ${siteId}
        `);
      }
      const lockedDiscordModOverrides = (await tx.execute(sql`
        SELECT id
        FROM discord_moderation_overrides
        WHERE org_id = ${ctx.orgId} AND site_id = ${siteId}
        FOR UPDATE
      `)) as unknown as Array<{ id: number }>;
      if (lockedDiscordModOverrides.length > 0) {
        await tx.execute(sql`
          CREATE TEMP TABLE arcops_site_move_discord_mod_overrides
          ON COMMIT DROP AS
          SELECT *
          FROM discord_moderation_overrides
          WHERE org_id = ${ctx.orgId} AND site_id = ${siteId}
        `);
        await tx.execute(sql`
          DELETE FROM discord_moderation_overrides
          WHERE org_id = ${ctx.orgId} AND site_id = ${siteId}
        `);
      }
      if (lockedDiscordBots.length > 0) {
        await tx.execute(sql`
          CREATE TEMP TABLE arcops_site_move_discord_bots
          ON COMMIT DROP AS
          SELECT *
          FROM discord_bots
          WHERE org_id = ${ctx.orgId} AND site_id = ${siteId}
        `);
        await tx.execute(sql`
          CREATE TEMP TABLE arcops_site_move_discord_buffers
          ON COMMIT DROP AS
          SELECT b.*
          FROM discord_inbound_buffers b
          WHERE b.bot_id IN (SELECT id FROM arcops_site_move_discord_bots)
        `);
        await tx.execute(sql`
          CREATE TEMP TABLE arcops_site_move_discord_messages_seen
          ON COMMIT DROP AS
          SELECT m.*
          FROM discord_messages_seen m
          WHERE m.bot_id IN (SELECT id FROM arcops_site_move_discord_bots)
        `);
        await tx.execute(sql`
          DELETE FROM discord_bots
          WHERE org_id = ${ctx.orgId} AND site_id = ${siteId}
        `);
      }

      // Web widgets are Site-owned (per-site public key & signing secret) and carry
      // an immediate composite FK onto sites(org_id, id). Stage & delete before
      // updating sites.org_id, then re-insert under targetOrgId.
      const lockedWebWidgets = (await tx.execute(sql`
        SELECT id
        FROM site_web_widgets
        WHERE org_id = ${ctx.orgId} AND site_id = ${siteId}
        FOR UPDATE
      `)) as unknown as Array<{ id: number }>;
      if (lockedWebWidgets.length > 0) {
        await tx.execute(sql`
          CREATE TEMP TABLE arcops_site_move_web_widgets
          ON COMMIT DROP AS
          SELECT *
          FROM site_web_widgets
          WHERE org_id = ${ctx.orgId} AND site_id = ${siteId}
        `);
        await tx.execute(sql`
          DELETE FROM site_web_widgets
          WHERE org_id = ${ctx.orgId} AND site_id = ${siteId}
        `);
      }

      // The Git source mapping is Site-owned and follows the Site. Its
      // immediate composite FK requires the same remove/reinsert strategy
      // as the other Site-owned provider state.
      const gitSourceSnapshots = (await tx.execute(sql`
        DELETE FROM site_git_sources
        WHERE org_id = ${ctx.orgId} AND site_id = ${siteId}
        RETURNING
          site_id,
          repository_url,
          default_ref,
          ref_type,
          verification_commands,
          page_mappings,
          created_at,
          updated_at
      `)) as unknown as Array<{
        site_id: number;
        repository_url: string;
        default_ref: string;
        ref_type: 'branch' | 'commit';
        verification_commands: string[];
        page_mappings: Array<{ pageUrl: string; sourcePaths: string[] }>;
        created_at: Date;
        updated_at: Date;
      }>;
      const gitSourceSnapshot = gitSourceSnapshots[0] ?? null;

      // Ops issues carry source-org operator claims, PR links, snoozes, and
      // historical evidence. Clear them before updating sites.org_id so the
      // composite FK stays intact and the target workspace starts clean without
      // inheriting source-org metadata or active-fingerprint collisions.
      await tx.execute(sql`
        DELETE FROM ops_issues
        WHERE org_id = ${ctx.orgId} AND site_id = ${siteId}
      `);

      const canceledActions = (await tx.execute(sql`
        UPDATE issue_actions a
        SET execution_state = 'canceled', updated_at = now()
        WHERE a.execution_state IN ('pending', 'failed')
          AND (
            a.site_id = ${siteId}
            OR a.inbox_thread_id IN (SELECT id FROM inbox_threads WHERE site_id = ${siteId})
            OR a.context_node_id IN (SELECT id FROM site_context_nodes WHERE site_id = ${siteId})
            OR a.created_by_run_id IN (
              SELECT run.id FROM agent_runs run
              LEFT JOIN agent_events event ON event.id = run.event_id
              LEFT JOIN agent_sources source ON source.id = event.source_id
              WHERE run.site_id = ${siteId}
                 OR event.site_id = ${siteId}
                 OR source.site_id = ${siteId}
            )
          )
        RETURNING a.id
      `)) as unknown as { id: number }[];

      const moved = (await tx.execute(sql`
        UPDATE sites SET org_id = ${targetOrgId}
        WHERE id = ${siteId} AND org_id = ${ctx.orgId}
        RETURNING id, domain, name, org_id
      `)) as unknown as { id: number; domain: string; name: string; org_id: string }[];
      if (moved.length === 0) {
        throw new TenantError(
          409,
          'move_conflict',
          'Site is no longer in the source organization (concurrent move?).',
        );
      }
      if (platformAccessGrants.length > 0) {
        await tx.execute(sql`
          INSERT INTO platform_product_access_grants (
            grant_uid,
            site_id,
            org_id,
            kind,
            reason,
            starts_at,
            expires_at,
            revoked_at,
            revoked_by,
            revoke_reason,
            created_by,
            created_at,
            updated_at
          )
          SELECT
            grant_uid,
            site_id,
            ${targetOrgId},
            kind,
            reason,
            starts_at,
            expires_at,
            revoked_at,
            revoked_by,
            revoke_reason,
            created_by,
            created_at,
            updated_at
          FROM arcops_site_move_platform_access_grants
        `);
      }
      if (gitSourceSnapshot) {
        await tx.execute(sql`
          INSERT INTO site_git_sources (
            site_id,
            org_id,
            repository_url,
            default_ref,
            ref_type,
            verification_commands,
            page_mappings,
            created_at,
            updated_at
          ) VALUES (
            ${gitSourceSnapshot.site_id},
            ${targetOrgId},
            ${gitSourceSnapshot.repository_url},
            ${gitSourceSnapshot.default_ref},
            ${gitSourceSnapshot.ref_type},
            ${JSON.stringify(gitSourceSnapshot.verification_commands)}::jsonb,
            ${JSON.stringify(gitSourceSnapshot.page_mappings)}::jsonb,
            ${gitSourceSnapshot.created_at},
            ${gitSourceSnapshot.updated_at}
          )
        `);
      }
      if (githubPublishReceipts.length > 0) {
        await tx.execute(sql`
          INSERT INTO github_pull_request_receipts (
            id,
            request_uid,
            org_id,
            site_id,
            work_card_id,
            handoff_id,
            binding_version,
            repository_id,
            repository_full_name,
            base_branch,
            head_branch,
            patch_sha256,
            status,
            attempt,
            commit_sha,
            pull_request_number,
            pull_request_url,
            last_error,
            created_by_user_id,
            created_at,
            updated_at
          )
          SELECT
            id,
            request_uid,
            ${targetOrgId},
            site_id,
            work_card_id,
            handoff_id,
            binding_version,
            repository_id,
            repository_full_name,
            base_branch,
            head_branch,
            patch_sha256,
            status,
            attempt,
            commit_sha,
            pull_request_number,
            pull_request_url,
            last_error,
            created_by_user_id,
            created_at,
            updated_at
          FROM arcops_site_move_github_publish_receipts
        `);
      }
      if (employeeInboxStates.length > 0) {
        await tx.execute(sql`
          INSERT INTO employee_inbox_states (
            org_id,
            user_id,
            site_id,
            subject_key,
            read_at,
            archived_at,
            updated_at
          )
          SELECT
            ${targetOrgId},
            user_id,
            site_id,
            subject_key,
            read_at,
            archived_at,
            updated_at
          FROM arcops_site_move_employee_inbox_states
          ON CONFLICT (org_id, user_id, subject_key) DO NOTHING
        `);
      }
      for (const link of legacyGscLinks) {
        await tx.execute(sql`
          INSERT INTO gsc_site_links (
            site_id,
            org_id,
            workspace_connection_id,
            gsc_property,
            status,
            binding_version,
            last_sync_at,
            last_error,
            linked_at,
            updated_at
          ) VALUES (
            ${link.site_id},
            ${targetOrgId},
            NULL,
            ${link.gsc_property},
            ${link.status},
            ${link.binding_version},
            ${link.last_sync_at},
            ${link.last_error},
            ${link.linked_at},
            ${link.updated_at}
          )
        `);
      }
      if (lockedIndexNowCredentials.length > 0) {
        await tx.execute(sql`
          INSERT INTO indexnow_site_credentials (
            id,
            credential_uid,
            org_id,
            site_id,
            encrypted_key,
            verification_url,
            ciphertext_key_id,
            credential_version,
            authorization_version,
            status,
            last_verified_at,
            last_health_status,
            last_health_error,
            created_by_user_id,
            created_at,
            updated_at
          )
          SELECT
            id,
            credential_uid,
            ${targetOrgId},
            site_id,
            encrypted_key,
            verification_url,
            ciphertext_key_id,
            credential_version,
            authorization_version,
            status,
            last_verified_at,
            last_health_status,
            last_health_error,
            created_by_user_id,
            created_at,
            updated_at
          FROM arcops_site_move_indexnow_credentials
        `);
        await tx.execute(sql`
          INSERT INTO indexnow_submissions (
            id,
            org_id,
            site_id,
            credential_id,
            authorization_version,
            credential_version,
            urls_json,
            url_count,
            response_status,
            status,
            attempt_count,
            claimed_at,
            created_at,
            completed_at
          )
          SELECT
            id,
            ${targetOrgId},
            site_id,
            credential_id,
            authorization_version,
            credential_version,
            urls_json,
            url_count,
            response_status,
            status,
            attempt_count,
            claimed_at,
            created_at,
            completed_at
          FROM arcops_site_move_indexnow_submissions
        `);
      }
      const integrations = (await tx.execute(sql`
        UPDATE site_integrations SET org_id = ${targetOrgId}, updated_at = now()
        WHERE site_id = ${siteId}
        RETURNING id
      `)) as unknown as { id: number }[];

      await tx.execute(sql`
        UPDATE site_authority_snapshots SET org_id = ${targetOrgId}
        WHERE site_id = ${siteId} AND org_id = ${ctx.orgId}
      `);
      await tx.execute(sql`
        UPDATE site_authority_placements SET org_id = ${targetOrgId}, updated_at = now()
        WHERE site_id = ${siteId} AND org_id = ${ctx.orgId}
      `);
      await tx.execute(sql`
        UPDATE site_geo_readiness_checks SET org_id = ${targetOrgId}
        WHERE site_id = ${siteId} AND org_id = ${ctx.orgId}
      `);
      await tx.execute(sql`
        UPDATE site_ai_crawler_daily SET org_id = ${targetOrgId}, updated_at = now()
        WHERE site_id = ${siteId} AND org_id = ${ctx.orgId}
      `);
      await tx.execute(sql`
        UPDATE site_geo_prompts SET org_id = ${targetOrgId}, updated_at = now()
        WHERE site_id = ${siteId} AND org_id = ${ctx.orgId}
      `);
      await tx.execute(sql`
        UPDATE site_geo_prompt_runs SET org_id = ${targetOrgId}
        WHERE site_id = ${siteId} AND org_id = ${ctx.orgId}
      `);
      await tx.execute(sql`
        UPDATE site_geo_citation_gaps SET org_id = ${targetOrgId}
        WHERE site_id = ${siteId} AND org_id = ${ctx.orgId}
      `);

      const sources = (await tx.execute(sql`
        UPDATE agent_sources SET org_id = ${targetOrgId}
        WHERE site_id = ${siteId}
        RETURNING id
      `)) as unknown as { id: number }[];
      const events = (await tx.execute(sql`
        UPDATE agent_events event SET org_id = ${targetOrgId}
        WHERE event.site_id = ${siteId}
           OR event.source_id IN (SELECT id FROM agent_sources WHERE site_id = ${siteId})
        RETURNING id
      `)) as unknown as { id: number }[];
      const runs = (await tx.execute(sql`
        UPDATE agent_runs run SET org_id = ${targetOrgId}
        WHERE run.site_id = ${siteId}
           OR run.event_id IN (
             SELECT event.id FROM agent_events event
             LEFT JOIN agent_sources source ON source.id = event.source_id
             WHERE event.site_id = ${siteId} OR source.site_id = ${siteId}
           )
        RETURNING id
      `)) as unknown as { id: number }[];
      const actions = (await tx.execute(sql`
        UPDATE issue_actions a SET org_id = ${targetOrgId}, updated_at = now()
        WHERE a.site_id = ${siteId}
           OR a.inbox_thread_id IN (SELECT id FROM inbox_threads WHERE site_id = ${siteId})
           OR a.context_node_id IN (SELECT id FROM site_context_nodes WHERE site_id = ${siteId})
           OR a.created_by_run_id IN (
             SELECT run.id FROM agent_runs run
             LEFT JOIN agent_events event ON event.id = run.event_id
             LEFT JOIN agent_sources source ON source.id = event.source_id
             WHERE run.site_id = ${siteId}
                OR event.site_id = ${siteId}
                OR source.site_id = ${siteId}
           )
        RETURNING a.id
      `)) as unknown as { id: number }[];
      const knowledgeRefs = (await tx.execute(sql`
        UPDATE site_knowledge_refs SET org_id = ${targetOrgId}
        WHERE site_id = ${siteId}
        RETURNING id
      `)) as unknown as { id: number }[];
      if (lockedTelegramBots.length > 0) {
        await tx.execute(sql`
          INSERT INTO telegram_bots (
            id, org_id, site_id, bot_uid, bot_username, encrypted_bot_token,
            ciphertext_key_id, webhook_secret, ingest_mode, allowed_chat_ids_json,
            admin_tg_user_ids_json, forbidden_terms_json, debounce_secs,
            max_hold_secs, can_read_all_group_messages, last_update_id, status,
            last_error, created_at, updated_at
          )
          SELECT
            id, ${targetOrgId}, site_id, bot_uid, bot_username, encrypted_bot_token,
            ciphertext_key_id, webhook_secret, ingest_mode, allowed_chat_ids_json,
            admin_tg_user_ids_json, forbidden_terms_json, debounce_secs,
            max_hold_secs, can_read_all_group_messages, last_update_id, status,
            last_error, created_at, updated_at
          FROM arcops_site_move_telegram_bots
        `);
        await tx.execute(sql`
          INSERT INTO telegram_inbound_buffers (
            id, bot_id, site_id, chat_id, topic_id, tg_user_id, tg_username,
            visibility, individual_sender, reply_to_message_id, quoted_context_json,
            message_ids_json, combined_text, attachments_json, state,
            first_seen_at, debounce_until, max_hold_until, flushed_thread_id
          )
          SELECT
            id, bot_id, site_id, chat_id, topic_id, tg_user_id, tg_username,
            visibility, individual_sender, reply_to_message_id, quoted_context_json,
            message_ids_json, combined_text, attachments_json, state,
            first_seen_at, debounce_until, max_hold_until, flushed_thread_id
          FROM arcops_site_move_telegram_buffers
        `);
        await tx.execute(sql`
          INSERT INTO telegram_updates_seen (bot_id, update_id, seen_at)
          SELECT bot_id, update_id, seen_at
          FROM arcops_site_move_telegram_updates_seen
        `);
        await tx.execute(sql`
          UPDATE inbox_threads t
          SET tg_bot_id = s.tg_bot_id
          FROM arcops_site_move_telegram_threads s
          WHERE t.id = s.id AND t.site_id = ${siteId}
        `);
      }
      if (lockedTelegramModActions.length > 0) {
        await tx.execute(sql`
          INSERT INTO telegram_moderation_actions (
            id, org_id, site_id, bot_id, chat_id, tg_user_id, tg_username,
            thread_id, kind, action, status, deleted_message_ids_json,
            notice_message_id, notice_delete_after, notice_deleted_at,
            decision_intent, decision_confidence, reason, actor_email,
            reverted_at, reverted_by_email, created_at
          )
          SELECT
            id, ${targetOrgId}, site_id, bot_id, chat_id, tg_user_id, tg_username,
            thread_id, kind, action, status, deleted_message_ids_json,
            notice_message_id, notice_delete_after, notice_deleted_at,
            decision_intent, decision_confidence, reason, actor_email,
            reverted_at, reverted_by_email, created_at
          FROM arcops_site_move_telegram_mod_actions
        `);
      }
      if (lockedTelegramModOverrides.length > 0) {
        await tx.execute(sql`
          INSERT INTO telegram_moderation_overrides (
            id, org_id, site_id, tg_user_id, tg_username, override,
            reason, created_by_email, created_at, updated_at
          )
          SELECT
            id, ${targetOrgId}, site_id, tg_user_id, tg_username, override,
            reason, created_by_email, created_at, updated_at
          FROM arcops_site_move_telegram_mod_overrides
        `);
      }

      if (lockedWebWidgets.length > 0) {
        await tx.execute(sql`
          INSERT INTO site_web_widgets (
            id, org_id, site_id, public_key, enabled,
            encrypted_signing_secret, signing_secret_ciphertext_key_id,
            signing_secret_credential_version, encrypted_prev_signing_secret,
            prev_signing_secret_ciphertext_key_id, prev_signing_secret_expires_at,
            allowed_origins_json, theme_json, require_verified_identity,
            max_attachment_bytes, created_at, updated_at
          )
          SELECT
            id, ${targetOrgId}, site_id, public_key, enabled,
            encrypted_signing_secret, signing_secret_ciphertext_key_id,
            signing_secret_credential_version, encrypted_prev_signing_secret,
            prev_signing_secret_ciphertext_key_id, prev_signing_secret_expires_at,
            allowed_origins_json, theme_json, require_verified_identity,
            max_attachment_bytes, created_at, updated_at
          FROM arcops_site_move_web_widgets
        `);
      }

      if (lockedDiscordBots.length > 0) {
        await tx.execute(sql`
          INSERT INTO discord_bots (
            id, org_id, site_id, bot_uid, application_id, bot_username, guild_id,
            encrypted_bot_token, ciphertext_key_id, ticket_category_ids_json,
            forum_channel_ids_json, public_channel_ids_json, guard_only_channel_ids_json,
            ticket_panel_channel_id, staff_role_ids_json, trusted_role_ids_json,
            admin_discord_user_ids_json, forbidden_terms_json, auto_thread_on_reply,
            debounce_secs, max_hold_secs, gateway_session_id, gateway_resume_url,
            gateway_last_seq, status, last_error, created_at, updated_at
          )
          SELECT
            id, ${targetOrgId}, site_id, bot_uid, application_id, bot_username, guild_id,
            encrypted_bot_token, ciphertext_key_id, ticket_category_ids_json,
            forum_channel_ids_json, public_channel_ids_json, guard_only_channel_ids_json,
            ticket_panel_channel_id, staff_role_ids_json, trusted_role_ids_json,
            admin_discord_user_ids_json, forbidden_terms_json, auto_thread_on_reply,
            debounce_secs, max_hold_secs, gateway_session_id, gateway_resume_url,
            gateway_last_seq, status, last_error, created_at, updated_at
          FROM arcops_site_move_discord_bots
        `);
        await tx.execute(sql`
          INSERT INTO discord_inbound_buffers (
            id, bot_id, site_id, guild_id, channel_id, parent_channel_id, thread_id,
            conversation_key, visibility, discord_user_id, discord_username, channel_name,
            thread_title, reply_to_message_id, quoted_context_json, message_ids_json,
            combined_text, attachments_json, state, first_seen_at, debounce_until,
            max_hold_until, flushed_thread_id
          )
          SELECT
            id, bot_id, site_id, guild_id, channel_id, parent_channel_id, thread_id,
            conversation_key, visibility, discord_user_id, discord_username, channel_name,
            thread_title, reply_to_message_id, quoted_context_json, message_ids_json,
            combined_text, attachments_json, state, first_seen_at, debounce_until,
            max_hold_until, flushed_thread_id
          FROM arcops_site_move_discord_buffers
        `);
        await tx.execute(sql`
          INSERT INTO discord_messages_seen (bot_id, message_id, seen_at)
          SELECT bot_id, message_id, seen_at
          FROM arcops_site_move_discord_messages_seen
        `);
      }
      if (lockedDiscordModActions.length > 0) {
        await tx.execute(sql`
          INSERT INTO discord_moderation_actions (
            id, org_id, site_id, bot_id, guild_id, channel_id, thread_id_external,
            discord_user_id, discord_username, inbox_thread_id, kind, action, status,
            deleted_message_ids_json, notice_channel_id, notice_message_id,
            notice_delete_after, notice_deleted_at, decision_intent,
            decision_confidence, reason, actor_email, reverted_at,
            reverted_by_email, created_at
          )
          SELECT
            id, ${targetOrgId}, site_id, bot_id, guild_id, channel_id, thread_id_external,
            discord_user_id, discord_username, inbox_thread_id, kind, action, status,
            deleted_message_ids_json, notice_channel_id, notice_message_id,
            notice_delete_after, notice_deleted_at, decision_intent,
            decision_confidence, reason, actor_email, reverted_at,
            reverted_by_email, created_at
          FROM arcops_site_move_discord_mod_actions
        `);
      }
      if (lockedDiscordModOverrides.length > 0) {
        await tx.execute(sql`
          INSERT INTO discord_moderation_overrides (
            id, org_id, site_id, discord_user_id, discord_username, override,
            reason, created_by_email, created_at, updated_at
          )
          SELECT
            id, ${targetOrgId}, site_id, discord_user_id, discord_username, override,
            reason, created_by_email, created_at, updated_at
          FROM arcops_site_move_discord_mod_overrides
        `);
      }

      await tx.execute(sql`
        UPDATE agent_jobs
        SET
          org_id = ${targetOrgId},
          claimed_by_runtime_id = NULL,
          target_runtime_id = NULL,
          status = CASE WHEN status IN ('claimed', 'running') THEN 'failed' ELSE status END,
          error_message = CASE WHEN status IN ('claimed', 'running') THEN 'site_moved' ELSE error_message END,
          lease_token = NULL,
          lease_expires_at = NULL,
          updated_at = now()
        WHERE site_id = ${siteId} AND org_id = ${ctx.orgId}
      `);

      await tx.execute(sql`
        DELETE FROM agent_runtimes
        WHERE site_id = ${siteId} AND org_id = ${ctx.orgId}
      `);

      const movedDomainLower = moved[0]?.domain
        ? String(moved[0].domain).trim().toLowerCase()
        : null;
      await tx.execute(sql`
        WITH pruned AS (
          SELECT
            id,
            ownership_scope,
            COALESCE(
              (
                SELECT jsonb_agg(elem ORDER BY ord)
                FROM jsonb_array_elements(site_ids_json) WITH ORDINALITY AS t(elem, ord)
                WHERE elem <> to_jsonb(${siteId}::int)
              ),
              '[]'::jsonb
            ) AS next_site_ids,
            COALESCE(
              (
                SELECT jsonb_agg(d_elem ORDER BY d_ord)
                FROM jsonb_array_elements(bound_domains_json) WITH ORDINALITY AS d(d_elem, d_ord)
                WHERE ${movedDomainLower}::text IS NULL
                  OR lower(btrim(d_elem #>> '{}')) <> ${movedDomainLower}::text
              ),
              '[]'::jsonb
            ) AS next_bound_domains
          FROM agent_runtimes
          WHERE org_id = ${ctx.orgId}
            AND site_ids_json @> ${JSON.stringify([siteId])}::jsonb
        ),
        deleted_empty AS (
          DELETE FROM agent_runtimes r
          USING pruned p
          WHERE r.id = p.id
            AND jsonb_array_length(p.next_site_ids) = 0
            AND p.ownership_scope = 'site'
        )
        UPDATE agent_runtimes r
        SET
          site_ids_json = p.next_site_ids,
          bound_domains_json = p.next_bound_domains,
          site_id = CASE
            WHEN jsonb_array_length(p.next_site_ids) = 1 THEN (p.next_site_ids->>0)::int
            ELSE NULL
          END,
          updated_at = now()
        FROM pruned p
        WHERE r.id = p.id
          AND NOT (jsonb_array_length(p.next_site_ids) = 0 AND p.ownership_scope = 'site')
      `);

      const conversations = (await tx.execute(sql`
        UPDATE agent_conversations SET org_id = ${targetOrgId}
        WHERE site_id = ${siteId}
        RETURNING id
      `)) as unknown as { id: number }[];

      return {
        site: moved[0],
        integrationsMoved: integrations.length,
        agentRowsMoved:
          sources.length +
          events.length +
          runs.length +
          actions.length +
          knowledgeRefs.length +
          conversations.length,
        agentActionsCanceled: canceledActions.length,
        emailChannelsDetached: detachedEmailChannels.length,
        siteSourceMappingsMoved: gitSourceSnapshot ? 1 : 0,
        providerRowsMoved:
          legacyGscLinks.length +
          lockedIndexNowCredentials.length +
          lockedIndexNowSubmissions.length +
          githubPublishReceipts.length,
        providerOAuthSessionsCanceled:
          canceledGscOAuthSessions.length +
          canceledBingOAuthSessions.length +
          canceledGithubInstallSessions.length,
      };
    });
    // Close any live widget SSE streams authenticated under the source org.
    revokeSiteWidgetStreams(siteId);
    return result;
  } catch (err: any) {
    if (hasPostgresConstraint(err, 'translation_jobs_org_site_fk')) {
      throw new TenantError(
        409,
        'site_move_translation_receipts_attached',
        'This Site has organization-bound translation receipts and cannot be moved.',
      );
    }
    if (hasPostgresConstraint(err, 'inbox_outbound_deliveries_site_move_ck')) {
      throw new TenantError(
        409,
        'inbox_delivery_in_progress',
        'Wait for the active inbox delivery to finish before moving this site.',
      );
    }
    if (hasSiteMoveCompositeConstraint(err)) {
      throw new TenantError(
        409,
        'site_move_dependency_conflict',
        'A Site dependency changed during the move. Refresh its integrations and retry.',
      );
    }
    translateSchemaDrift(err);
  }
}

// Count THIS org's enabled BA api-keys constrained (metadata.siteId) to a
// site. After a move those keys are inert — their org no longer matches
// the site's, and the tenant boundary fails closed — so the count tells
// the operator how many keys to re-issue under the target org.
//
// apikey.metadata is a TEXT column (migration 0019) holding whatever the
// key's creator stored — NOT guaranteed JSON. Extracting siteId in SQL is
// not safe here: `metadata::jsonb ->> 'siteId'` raises 22P02 on the first
// non-JSON value in the org's key set, and `metadata ->> 'siteId'` does
// not even parse on a text column (operator text ->> unknown; both
// verified against PG 16, gate 轮2). So select the org's (small) key set
// and parse in JS, mirroring resolve-api-key.ts parseSiteId semantics
// (number or numeric string). NULL / empty / non-JSON metadata simply
// never matches — the same rows a jsonb NULL comparison would skip.
export async function countSiteConstrainedKeys(ctx: TenantScope, siteId: number): Promise<number> {
  const rows = await ctx.exec<{ metadata: string | null }>(sql`
    SELECT metadata FROM apikey
    WHERE reference_id = ${ctx.orgId}
      AND enabled
  `);
  let n = 0;
  for (const row of rows) {
    if (!row.metadata) continue;
    try {
      const meta = JSON.parse(row.metadata) as { siteId?: unknown; siteIds?: unknown } | null;
      const parsePositive = (raw: unknown): number | null => {
        if (typeof raw === 'number' && Number.isSafeInteger(raw) && raw > 0) return raw;
        if (typeof raw === 'string' && raw !== '') {
          const v = Number(raw);
          if (Number.isSafeInteger(v) && v > 0) return v;
        }
        return null;
      };
      const ids = Array.isArray(meta?.siteIds)
        ? meta.siteIds.map(parsePositive).filter((v): v is number => v != null)
        : [];
      const single = parsePositive(meta?.siteId);
      if (ids.includes(siteId) || single === siteId) n++;
    } catch {
      // Not JSON -> carries no site constraint -> does not match.
    }
  }
  return n;
}
