import {
  pgTable,
  serial,
  integer,
  text,
  date,
  timestamp,
  jsonb,
  real,
  boolean,
  index,
  unique,
  uniqueIndex,
  check,
  foreignKey,
} from 'drizzle-orm/pg-core';
import { sql } from 'drizzle-orm';
import { sites } from './sites';
import { inboxThreads } from './inbox';
import { organization } from './auth';
import { agentConversations } from './agent-chat';

export const agentSources = pgTable(
  'agent_sources',
  {
    id: serial('id').primaryKey(),
    orgId: text('org_id').references(() => organization.id, { onDelete: 'restrict' }),
    type: text('type').notNull(),
    siteId: integer('site_id').references(() => sites.id, { onDelete: 'set null' }),
    name: text('name').notNull(),
    enabled: boolean('enabled').notNull().default(true),
    configJson: jsonb('config_json'),
    lastSeenAt: timestamp('last_seen_at', { withTimezone: true, mode: 'date' }),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'date' }).defaultNow().notNull(),
  },
  (t) => [
    index('idx_agent_sources_type').on(t.type),
    index('idx_agent_sources_org_type').on(t.orgId, t.type),
    index('idx_agent_sources_site').on(t.siteId),
  ],
);

export const agentEvents = pgTable(
  'agent_events',
  {
    id: serial('id').primaryKey(),
    orgId: text('org_id').references(() => organization.id, { onDelete: 'restrict' }),
    sourceId: integer('source_id').references(() => agentSources.id, { onDelete: 'set null' }),
    sourceType: text('source_type').notNull(),
    siteId: integer('site_id').references(() => sites.id, { onDelete: 'set null' }),
    externalId: text('external_id'),
    idempotencyKey: text('idempotency_key').notNull(),
    payloadJson: jsonb('payload_json'),
    status: text('status').notNull().default('pending'),
    receivedAt: timestamp('received_at', { withTimezone: true, mode: 'date' })
      .defaultNow()
      .notNull(),
    processedAt: timestamp('processed_at', { withTimezone: true, mode: 'date' }),
    error: text('error'),
  },
  (t) => [
    uniqueIndex('agent_events_org_idempotency_key_uq').on(t.orgId, t.idempotencyKey),
    uniqueIndex('agent_events_org_source_external_uq').on(t.orgId, t.sourceType, t.externalId),
    index('idx_agent_events_org_status').on(t.orgId, t.status, t.receivedAt),
    index('idx_agent_events_status').on(t.status, t.receivedAt),
    index('idx_agent_events_site').on(t.siteId, t.receivedAt),
    index('idx_agent_events_source_type').on(t.sourceType, t.receivedAt),
  ],
);

export const agentRuns = pgTable(
  'agent_runs',
  {
    id: serial('id').primaryKey(),
    runUid: text('run_uid')
      .notNull()
      .default(sql`'erun_' || replace(gen_random_uuid()::text, '-', '')`),
    orgId: text('org_id').references(() => organization.id, { onDelete: 'restrict' }),
    eventId: integer('event_id').references(() => agentEvents.id, { onDelete: 'set null' }),
    workflowType: text('workflow_type').notNull(),
    siteId: integer('site_id').references(() => sites.id, { onDelete: 'set null' }),
    threadId: integer('thread_id'),
    attempt: integer('attempt').notNull().default(1),
    model: text('model'),
    promptVersion: text('prompt_version'),
    inputSummary: text('input_summary'),
    contextRefsJson: jsonb('context_refs_json'),
    // Server-resolved run mode, frozen at queue time (issue #136 Lane D).
    // Nullable: rows inserted before the column existed (or by flows that do
    // not resolve mode) derive it once at lease time from the objective and
    // are stamped then. NULL therefore means "not yet resolved", never a
    // third mode.
    mode: text('mode'),
    // Set when this run was served untrusted third-party content
    // (DataForSEO / AnySearch). Context-sticky via queue inheritance; gates
    // the proposal matrix in employee-runtime (Lane D step 1).
    untrustedTouched: boolean('untrusted_touched').notNull().default(false),
    outputJson: jsonb('output_json'),
    riskLevel: text('risk_level').notNull().default('low'),
    confidence: real('confidence'),
    status: text('status').notNull().default('running'),
    error: text('error'),
    leaseOwner: text('lease_owner'),
    leaseTokenHash: text('lease_token_hash'),
    leaseExpiresAt: timestamp('lease_expires_at', { withTimezone: true, mode: 'date' }),
    lastHeartbeatAt: timestamp('last_heartbeat_at', { withTimezone: true, mode: 'date' }),
    checkpointJson: jsonb('checkpoint_json').$type<Record<string, unknown>>(),
    checkpointedAt: timestamp('checkpointed_at', { withTimezone: true, mode: 'date' }),
    sdkSessionRef: text('sdk_session_ref'),
    maxTurns: integer('max_turns').notNull().default(8),
    maxBudgetUsd: real('max_budget_usd').notNull().default(1),
    wallClockSeconds: integer('wall_clock_seconds').notNull().default(300),
    taskBudgetTokens: integer('task_budget_tokens').notNull().default(40_000),
    deadlineAt: timestamp('deadline_at', { withTimezone: true, mode: 'date' }),
    turnsUsed: integer('turns_used'),
    inputTokensUsed: integer('input_tokens_used'),
    outputTokensUsed: integer('output_tokens_used'),
    estimatedCostUsd: real('estimated_cost_usd'),
    stopReason: text('stop_reason'),
    resultHash: text('result_hash'),
    startedAt: timestamp('started_at', { withTimezone: true, mode: 'date' }).defaultNow().notNull(),
    finishedAt: timestamp('finished_at', { withTimezone: true, mode: 'date' }),
  },
  (t) => [
    uniqueIndex('agent_runs_run_uid_uq').on(t.runUid),
    unique('agent_runs_org_site_id_uq').on(t.orgId, t.siteId, t.id),
    unique('agent_runs_org_site_thread_id_uq').on(t.orgId, t.siteId, t.threadId, t.id),
    uniqueIndex('agent_runs_thread_attempt_uq')
      .on(t.threadId, t.attempt)
      .where(sql`${t.threadId} IS NOT NULL`),
    uniqueIndex('agent_runs_site_active_reasoning_uq').on(t.siteId).where(sql`
    ${t.siteId} IS NOT NULL
    AND ${t.workflowType} = 'employee_thread_reasoning'
    AND ${t.status} IN ('claimed', 'running')
  `),
    index('idx_agent_runs_event').on(t.eventId),
    index('idx_agent_runs_org_status').on(t.orgId, t.status, t.startedAt),
    index('idx_agent_runs_site').on(t.siteId, t.startedAt),
    index('idx_agent_runs_thread').on(t.threadId, t.startedAt),
    index('idx_agent_runs_lease').on(t.status, t.leaseExpiresAt),
    index('idx_agent_runs_workflow').on(t.workflowType, t.startedAt),
    index('idx_agent_runs_status').on(t.status, t.startedAt),
    foreignKey({
      columns: [t.orgId, t.siteId, t.threadId],
      foreignColumns: [agentConversations.orgId, agentConversations.siteId, agentConversations.id],
      name: 'agent_runs_thread_fk',
    })
      .onDelete('restrict')
      .onUpdate('cascade'),
    check('agent_runs_attempt_ck', sql`${t.attempt} > 0`),
    check(
      'agent_runs_thread_scope_ck',
      sql`${t.threadId} IS NULL OR (${t.orgId} IS NOT NULL AND ${t.siteId} IS NOT NULL)`,
    ),
    check(
      'agent_runs_lease_ck',
      sql`(${t.leaseOwner} IS NULL) = (${t.leaseExpiresAt} IS NULL) AND (${t.leaseOwner} IS NULL) = (${t.leaseTokenHash} IS NULL)`,
    ),
    check(
      'agent_runs_checkpoint_ck',
      sql`(${t.checkpointJson} IS NULL) = (${t.checkpointedAt} IS NULL)`,
    ),
    check(
      'agent_runs_limits_ck',
      sql`${t.maxTurns} > 0 AND ${t.maxBudgetUsd} > 0 AND ${t.wallClockSeconds} > 0 AND ${t.taskBudgetTokens} > 0`,
    ),
    check(
      'agent_runs_usage_ck',
      sql`(${t.turnsUsed} IS NULL OR ${t.turnsUsed} >= 0) AND (${t.inputTokensUsed} IS NULL OR ${t.inputTokensUsed} >= 0) AND (${t.outputTokensUsed} IS NULL OR ${t.outputTokensUsed} >= 0) AND (${t.estimatedCostUsd} IS NULL OR ${t.estimatedCostUsd} >= 0)`,
    ),
  ],
);

// Append-only, run-scoped evidence snapshots. Runtime checkpoints keep a small
// resume cache, but Work provenance and measurement eligibility are validated
// against this durable ledger. There is deliberately no updated_at column, and
// no application path updates or deletes a snapshot, its hashes, or its run;
// query and snapshot hashes make accidental payload mutation detectable during
// every proposal validation. The single exception is the Lane D promotion
// stamp below, which is written once, by the server, and changes no evidence.
export const agentEvidenceLedger = pgTable(
  'agent_evidence_ledger',
  {
    id: serial('id').primaryKey(),
    evidenceRef: text('evidence_ref').notNull(),
    orgId: text('org_id').notNull(),
    siteId: integer('site_id').notNull(),
    runId: integer('run_id').notNull(),
    kind: text('kind').notNull(),
    queryHash: text('query_hash').notNull(),
    queryJson: jsonb('query_json').$type<Record<string, unknown>>().notNull(),
    snapshotHash: text('snapshot_hash').notNull(),
    snapshotJson: jsonb('snapshot_json').$type<Record<string, unknown>>().notNull(),
    freshness: text('freshness').notNull(),
    coverage: text('coverage').notNull(),
    rowCount: integer('row_count').notNull(),
    dataFrom: text('data_from'),
    dataThrough: text('data_through'),
    sourceLastSyncAt: timestamp('source_last_sync_at', { withTimezone: true, mode: 'date' }),
    // Lane D step 3 (design doc Option A): a research leg hands its structured
    // evidence to the fresh action leg that decides from it. These two columns
    // are the whole handoff — a ref, its hashes, and who owns it now. No page
    // prose, model text, or instruction travels with it, the agent can never
    // write them, and both stay NULL until a promotion happens.
    promotedToRunId: integer('promoted_to_run_id'),
    promotedAt: timestamp('promoted_at', { withTimezone: true, mode: 'date' }),
    generatedAt: timestamp('generated_at', { withTimezone: true, mode: 'date' }).notNull(),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).defaultNow().notNull(),
  },
  (t) => [
    uniqueIndex('agent_evidence_ledger_ref_uq').on(t.evidenceRef),
    index('idx_agent_evidence_ledger_run').on(t.runId, t.generatedAt),
    index('idx_agent_evidence_ledger_site').on(t.orgId, t.siteId, t.generatedAt),
    // The action leg looks its evidence up by promotion target, so the lookup
    // stays an index scan and covers only rows that were actually promoted.
    index('idx_agent_evidence_ledger_promoted')
      .on(t.orgId, t.siteId, t.promotedToRunId)
      .where(sql`${t.promotedToRunId} IS NOT NULL`),
    foreignKey({
      columns: [t.orgId, t.siteId, t.runId],
      foreignColumns: [agentRuns.orgId, agentRuns.siteId, agentRuns.id],
      name: 'agent_evidence_ledger_run_fk',
    })
      .onDelete('restrict')
      .onUpdate('cascade'),
    foreignKey({
      columns: [t.orgId, t.siteId, t.promotedToRunId],
      foreignColumns: [agentRuns.orgId, agentRuns.siteId, agentRuns.id],
      name: 'agent_evidence_ledger_promotion_fk',
    })
      .onDelete('restrict')
      .onUpdate('cascade'),
    check(
      'agent_evidence_ledger_promotion_ck',
      sql`(${t.promotedToRunId} IS NULL) = (${t.promotedAt} IS NULL)`,
    ),
    check('agent_evidence_ledger_ref_ck', sql`${t.evidenceRef} ~ '^evr_[a-f0-9]{64}$'`),
    check(
      'agent_evidence_ledger_kind_ck',
      sql`${t.kind} IN (
    'catalog', 'search_performance', 'site_analytics',
    'public_site', 'keyword_demand', 'serp', 'site_pages', 'index_status', 'authority'
  )`,
    ),
    check('agent_evidence_ledger_query_hash_ck', sql`${t.queryHash} ~ '^[a-f0-9]{64}$'`),
    check('agent_evidence_ledger_snapshot_hash_ck', sql`${t.snapshotHash} ~ '^[a-f0-9]{64}$'`),
    check(
      'agent_evidence_ledger_freshness_ck',
      sql`${t.freshness} IN ('fresh', 'stale', 'missing')`,
    ),
    check('agent_evidence_ledger_row_count_ck', sql`${t.rowCount} >= 0`),
    check(
      'agent_evidence_ledger_dates_ck',
      sql`${t.dataFrom} IS NULL OR ${t.dataFrom} ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$'`,
    ),
    check(
      'agent_evidence_ledger_data_through_ck',
      sql`${t.dataThrough} IS NULL OR ${t.dataThrough} ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$'`,
    ),
  ],
);

// Opaque Agent SDK transcript mirror. These rows never project into Thread or
// Inbox state; they only allow a leased reasoning run to resume after process
// loss. Canonical recovery still comes from Thread + Context + Work Card.
export const employeeSessionBatches = pgTable(
  'employee_session_batches',
  {
    id: serial('id').primaryKey(),
    orgId: text('org_id')
      .notNull()
      .references(() => organization.id, { onDelete: 'cascade' }),
    siteId: integer('site_id')
      .notNull()
      .references(() => sites.id, { onDelete: 'cascade' }),
    threadId: integer('thread_id').notNull(),
    runId: integer('run_id').notNull(),
    projectKey: text('project_key').notNull(),
    sessionId: text('session_id').notNull(),
    subpath: text('subpath').notNull().default(''),
    entriesJson: jsonb('entries_json').$type<Array<Record<string, unknown>>>().notNull(),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).defaultNow().notNull(),
  },
  (t) => [
    index('idx_employee_session_batches_load').on(
      t.runId,
      t.projectKey,
      t.sessionId,
      t.subpath,
      t.id,
    ),
    foreignKey({
      columns: [t.orgId, t.siteId, t.threadId, t.runId],
      foreignColumns: [agentRuns.orgId, agentRuns.siteId, agentRuns.threadId, agentRuns.id],
      name: 'employee_session_batches_run_fk',
    })
      .onDelete('cascade')
      .onUpdate('cascade'),
    check(
      'employee_session_batches_entries_ck',
      sql`jsonb_typeof(${t.entriesJson}) = 'array' AND jsonb_array_length(${t.entriesJson}) > 0`,
    ),
  ],
);

// Approvable, side-effecting agent actions. Actions attach to their natural
// parent via siteId / inboxThreadId / contextNodeId (or createdByRunId) - they
// no longer have a parent issue (the quay `issues` table is gone; human work
// operator work is represented by durable actions and delivery events. The cosmetic
// table + symbol rename (issue_actions/issueActions -> agent_actions/agentActions)
// is still deferred: drizzle-kit resolves renames interactively against the DB,
// and doing it non-interactively risks a destructive DROP+CREATE.
export const issueActions = pgTable(
  'issue_actions',
  {
    id: serial('id').primaryKey(),
    orgId: text('org_id').references(() => organization.id, { onDelete: 'restrict' }),
    siteId: integer('site_id').references(() => sites.id, { onDelete: 'set null' }),
    inboxThreadId: integer('inbox_thread_id').references(() => inboxThreads.id, {
      onDelete: 'set null',
    }),
    // Logical ref to site_context_nodes.id (no FK to avoid a schema import cycle with site-context.ts).
    contextNodeId: integer('context_node_id'),
    createdByRunId: integer('created_by_run_id').references(() => agentRuns.id, {
      onDelete: 'set null',
    }),
    actionType: text('action_type').notNull(),
    payloadJson: jsonb('payload_json'),
    payloadPreview: text('payload_preview'),
    payloadHash: text('payload_hash').notNull(),
    riskLevel: text('risk_level').notNull().default('low'),
    approvalState: text('approval_state').notNull().default('required'),
    executionState: text('execution_state').notNull().default('pending'),
    policyDecisionJson: jsonb('policy_decision_json'),
    resultJson: jsonb('result_json'),
    approvedByEmail: text('approved_by_email'),
    approvedAt: timestamp('approved_at', { withTimezone: true, mode: 'date' }),
    editedByEmail: text('edited_by_email'),
    editedAt: timestamp('edited_at', { withTimezone: true, mode: 'date' }),
    executedAt: timestamp('executed_at', { withTimezone: true, mode: 'date' }),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'date' }).defaultNow().notNull(),
  },
  (t) => [
    index('idx_agent_actions_site').on(t.siteId),
    index('idx_agent_actions_org_queue').on(
      t.orgId,
      t.approvalState,
      t.executionState,
      t.createdAt,
    ),
    index('idx_agent_actions_inbox_thread').on(t.inboxThreadId),
    index('idx_agent_actions_context_node').on(t.contextNodeId),
    index('idx_issue_actions_run').on(t.createdByRunId),
    index('idx_issue_actions_queue').on(t.approvalState, t.executionState, t.createdAt),
    index('idx_issue_actions_type').on(t.actionType, t.createdAt),
    index('idx_issue_actions_risk').on(t.riskLevel, t.createdAt),
  ],
);

export const agentActionAttempts = pgTable(
  'agent_action_attempts',
  {
    id: serial('id').primaryKey(),
    actionId: integer('action_id')
      .notNull()
      .references(() => issueActions.id, { onDelete: 'cascade' }),
    attemptNumber: integer('attempt_number').notNull(),
    status: text('status').notNull().default('running'),
    startedAt: timestamp('started_at', { withTimezone: true, mode: 'date' }).defaultNow().notNull(),
    finishedAt: timestamp('finished_at', { withTimezone: true, mode: 'date' }),
    resultJson: jsonb('result_json'),
    error: text('error'),
  },
  (t) => [index('idx_agent_action_attempts_action').on(t.actionId, t.attemptNumber)],
);

export const siteAgentPolicies = pgTable('site_agent_policies', {
  siteId: integer('site_id')
    .primaryKey()
    .references(() => sites.id, { onDelete: 'cascade' }),
  autonomyLevel: text('autonomy_level').notNull().default('operate'),
  enabledWorkflowsJson: jsonb('enabled_workflows_json'),
  allowedActionsJson: jsonb('allowed_actions_json'),
  manualOnlyRulesJson: jsonb('manual_only_rules_json'),
  riskThresholdsJson: jsonb('risk_thresholds_json'),
  tone: text('tone'),
  signature: text('signature'),
  escalationRulesJson: jsonb('escalation_rules_json'),
  rateLimitsJson: jsonb('rate_limits_json'),
  stageAutomationJson: jsonb('stage_automation_json'),
  createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).defaultNow().notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'date' }).defaultNow().notNull(),
});

export const siteKnowledgeRefs = pgTable(
  'site_knowledge_refs',
  {
    id: serial('id').primaryKey(),
    orgId: text('org_id').references(() => organization.id, { onDelete: 'restrict' }),
    siteId: integer('site_id').references(() => sites.id, { onDelete: 'cascade' }),
    filePath: text('file_path').notNull(),
    title: text('title'),
    contentHash: text('content_hash').notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'date' }).defaultNow().notNull(),
  },
  (t) => [
    uniqueIndex('site_knowledge_refs_org_file_path_uq').on(t.orgId, t.filePath),
    index('idx_site_knowledge_refs_org').on(t.orgId),
    index('idx_site_knowledge_refs_site').on(t.siteId),
  ],
);

// Money-state substrate for the provider-spend path (2026-09-05 autonomy
// re-tiering engineering prerequisite #2). One row per reserve→execute→
// settle/release attempt: the guard increment lands BEFORE the provider HTTP
// call so the ceiling check is a compare-and-set, never read-then-write
// (precedent: invite-oauth-shim.ts consumeInviteAtomically). Append-style —
// settled/released rows are terminal; retries create new rows. The partial
// unique index on scope_key is the money-idempotency guard that survives
// process restarts (unlike the in-memory nonce map in employee-runtime/http.ts):
// a retry of the same (run, provider, request) can never double-charge while
// the prior row is reserved or settled, but a released row frees the key so a
// legitimate retry re-reserves. intent_json/policy_decision_json persist the
// authenticated intent + mandate snapshot per charge (prerequisite #3).
export const spendReservations = pgTable(
  'spend_reservations',
  {
    id: serial('id').primaryKey(),
    reservationUid: text('reservation_uid')
      .notNull()
      .default(sql`'spr_' || replace(gen_random_uuid()::text, '-', '')`),
    orgId: text('org_id')
      .notNull()
      .references(() => organization.id, { onDelete: 'cascade' }),
    siteId: integer('site_id')
      .notNull()
      .references(() => sites.id, { onDelete: 'cascade' }),
    runId: integer('run_id')
      .notNull()
      .references(() => agentRuns.id, { onDelete: 'cascade' }),
    // Run-scoped idempotency key: `${runUid}:${provider}:${action}:${requestHash}`.
    scopeKey: text('scope_key').notNull(),
    provider: text('provider').notNull(),
    action: text('action').notNull(),
    reservedUsd: real('reserved_usd').notNull(),
    actualUsd: real('actual_usd'),
    status: text('status').notNull().default('reserved'),
    usageDay: date('usage_day').notNull(),
    requestDigest: text('request_digest'),
    leaseTokenHash: text('lease_token_hash'),
    intentJson: jsonb('intent_json').$type<Record<string, unknown>>(),
    policyDecisionJson: jsonb('policy_decision_json').$type<Record<string, unknown>>(),
    releaseReason: text('release_reason'),
    expiresAt: timestamp('expires_at', { withTimezone: true, mode: 'date' }).notNull(),
    settledAt: timestamp('settled_at', { withTimezone: true, mode: 'date' }),
    releasedAt: timestamp('released_at', { withTimezone: true, mode: 'date' }),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'date' }).defaultNow().notNull(),
  },
  (t) => [
    uniqueIndex('spend_reservations_uid_uq').on(t.reservationUid),
    uniqueIndex('spend_reservations_scope_key_active_uq')
      .on(t.scopeKey)
      .where(sql`${t.status} IN ('reserved', 'settled')`),
    index('idx_spend_reservations_run').on(t.runId, t.provider, t.status),
    index('idx_spend_reservations_day').on(t.orgId, t.siteId, t.provider, t.usageDay, t.status),
    index('idx_spend_reservations_expiry').on(t.status, t.expiresAt),
    check(
      'spend_reservations_provider_ck',
      sql`${t.provider} IN ('model', 'dataforseo', 'anysearch')`,
    ),
    check('spend_reservations_status_ck', sql`${t.status} IN ('reserved', 'settled', 'released')`),
    check('spend_reservations_reserved_usd_ck', sql`${t.reservedUsd} >= 0`),
    check('spend_reservations_actual_usd_ck', sql`${t.actualUsd} IS NULL OR ${t.actualUsd} >= 0`),
    check(
      'spend_reservations_settle_ck',
      sql`(${t.status} = 'settled') = (${t.actualUsd} IS NOT NULL AND ${t.settledAt} IS NOT NULL)`,
    ),
    check(
      'spend_reservations_release_ck',
      sql`(${t.status} = 'released') = (${t.releasedAt} IS NOT NULL)`,
    ),
  ],
);

// Per (org, site, provider) machine-trippable stop. The env flags in
// discovery-gate (EMPLOYEE_AUTONOMOUS_SPEND_ENABLED / ANOMALY_STOP) stay as
// operator overrides, but a stop here can be written by the velocity circuit
// breaker without a redeploy (survey risk R6). reserveSpend refuses while an
// active row exists; clearing (cleared_at) is the manual resume. The partial
// unique index makes the trip idempotent under racing reserves.
export const spendStops = pgTable(
  'spend_stops',
  {
    id: serial('id').primaryKey(),
    orgId: text('org_id')
      .notNull()
      .references(() => organization.id, { onDelete: 'cascade' }),
    siteId: integer('site_id')
      .notNull()
      .references(() => sites.id, { onDelete: 'cascade' }),
    provider: text('provider'),
    reason: text('reason').notNull(),
    detailJson: jsonb('detail_json').$type<Record<string, unknown>>(),
    trippedAt: timestamp('tripped_at', { withTimezone: true, mode: 'date' }).defaultNow().notNull(),
    clearedAt: timestamp('cleared_at', { withTimezone: true, mode: 'date' }),
    clearedBy: text('cleared_by'),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).defaultNow().notNull(),
  },
  (t) => [
    uniqueIndex('spend_stops_active_uq')
      .on(t.orgId, t.siteId, sql`COALESCE(${t.provider}, '')`)
      .where(sql`${t.clearedAt} IS NULL`),
    index('idx_spend_stops_site').on(t.orgId, t.siteId, t.trippedAt),
    check(
      'spend_stops_provider_ck',
      sql`${t.provider} IS NULL OR ${t.provider} IN ('model', 'dataforseo', 'anysearch')`,
    ),
  ],
);

// V1 §10/§11 gate C: one-click pause of a Site's Employee (or every Employee,
// scope='global') without a redeploy. An active row (cleared_at IS NULL) stops
// NEW work only — the reasoning-run claim, the coding-dispatch claim, and the
// patrol/opportunity-start crons all consult the shared predicate in
// lib/employee-pauses.ts; work already running finishes normally. Deliberately
// separate from spend_stops: the monthly budget stop owns the one active
// provider-NULL row per Site there, and an operator pause must never fight it.
// paused_by carries the actor convention 'operator:<baUserId>' (platform
// admin) or 'user:<baUserId>' (site owner/admin) so the Site-side resume can
// refuse to clear an operator pause (409 paused_by_operator).
export const employeePauses = pgTable(
  'employee_pauses',
  {
    id: serial('id').primaryKey(),
    uid: text('uid')
      .notNull()
      .default(sql`'epause_' || replace(gen_random_uuid()::text, '-', '')`),
    scope: text('scope').notNull(),
    orgId: text('org_id').references(() => organization.id, { onDelete: 'cascade' }),
    siteId: integer('site_id').references(() => sites.id, { onDelete: 'cascade' }),
    reason: text('reason').notNull(),
    pausedBy: text('paused_by').notNull(),
    pausedAt: timestamp('paused_at', { withTimezone: true, mode: 'date' }).defaultNow().notNull(),
    clearedAt: timestamp('cleared_at', { withTimezone: true, mode: 'date' }),
    clearedBy: text('cleared_by'),
  },
  (t) => [
    uniqueIndex('employee_pauses_uid_uq').on(t.uid),
    // One active row per (scope, site): a second global pause, or a second
    // pause of the same Site, conflicts instead of stacking.
    uniqueIndex('employee_pauses_active_uq')
      .on(sql`COALESCE(${t.siteId}, 0)`, t.scope)
      .where(sql`${t.clearedAt} IS NULL`),
    index('idx_employee_pauses_site').on(t.siteId),
    check('employee_pauses_scope_ck', sql`${t.scope} IN ('global', 'site')`),
    check(
      'employee_pauses_scope_fields_ck',
      sql`(${t.scope} = 'site' AND ${t.orgId} IS NOT NULL AND ${t.siteId} IS NOT NULL)
          OR (${t.scope} = 'global' AND ${t.orgId} IS NULL AND ${t.siteId} IS NULL)`,
    ),
    check('employee_pauses_reason_len_ck', sql`char_length(${t.reason}) BETWEEN 1 AND 300`),
  ],
);

// Per (org, site, provider, day) guard counter that the per-day spend ceiling
// is enforced against. Incremented atomically inside the reserve statement
// (INSERT ... ON CONFLICT DO UPDATE ... WHERE ceiling not exceeded), never
// recomputed from the reservation rows at check time.
export const spendDailyRollups = pgTable(
  'spend_daily_rollups',
  {
    id: serial('id').primaryKey(),
    orgId: text('org_id')
      .notNull()
      .references(() => organization.id, { onDelete: 'cascade' }),
    siteId: integer('site_id')
      .notNull()
      .references(() => sites.id, { onDelete: 'cascade' }),
    provider: text('provider').notNull(),
    usageDay: date('usage_day').notNull(),
    spentUsd: real('spent_usd').notNull().default(0),
    paidCalls: integer('paid_calls').notNull().default(0),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'date' }).defaultNow().notNull(),
  },
  (t) => [
    unique('spend_daily_rollups_key_uq').on(t.orgId, t.siteId, t.provider, t.usageDay),
    check('spend_daily_rollups_spent_ck', sql`${t.spentUsd} >= 0`),
    check('spend_daily_rollups_calls_ck', sql`${t.paidCalls} >= 0`),
  ],
);
