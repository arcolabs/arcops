import {
  infiniteQueryOptions,
  keepPreviousData,
  queryOptions,
  type QueryClient,
} from '@tanstack/react-query';
import type { FeatureKey } from '@/lib/features/contracts';
import type { RepositoryAuthority } from '@/ui/site-source-readiness';
import { apiFetch } from '@/ui/query-request';
export {
  siteAuthorityQueryOptions,
  siteAuthorityPlacementsQueryOptions,
  type AuthoritySnapshotsPayload,
  type AuthoritySnapshot,
  type AuthorityPlacement,
  type AuthorityUnclaimedChannel,
  type AuthorityPlacementsPayload,
} from '@/ui/site-dashboard/authority-query';
import {
  analyticsRangeKey,
  analyticsRangeParams,
  DEFAULT_ANALYTICS_RANGE,
  type AnalyticsRange,
} from '@/ui/analytics-range';
import type { SiteRow, SitesPayload } from '@/ui/sites';
import {
  inboxQueueUrl,
  type InboxChannelFilter,
  type InboxMessageBody,
  type InboxCustomerContext,
  type InboxStatus,
  type InboxSummary,
  type InboxThreadDetail,
  type ThreadListPayload,
} from '@/ui/inbox';

export type Session = {
  user?: { id?: string; email?: string; name?: string; image?: string | null };
  session?: { id?: string };
} | null;

export type SiteLearnedRule = {
  id: number;
  uid: string;
  orgId: string;
  siteId: number;
  text: string;
  source: 'review_comment' | 'rejection' | 'manual' | 'employee';
  sourceWorkCardId: number | null;
  createdBy: string;
  createdAt: string;
  deletedAt: string | null;
};

export type SiteLearnedRulesPayload = { rules: SiteLearnedRule[] };
export type SiteLearnedRuleCreatePayload = { rule: SiteLearnedRule };

export type Workspace = {
  id: string;
  name: string;
  slug: string;
  logo: string | null;
  role: string;
  siteCount: number;
};

export type AccountProfile = {
  id: string;
  name: string;
  email: string;
  image: string | null;
  providers: string[];
};

export type WorkspaceResponse =
  | {
      status: 'ready';
      workspace: Workspace;
      workspaces: Workspace[];
      // Workspace feature entitlements (src/lib/features/), e.g. inbox_employee.
      // Absent until the server ships the field; UI treats missing as false.
      flags?: Partial<Record<FeatureKey, boolean>>;
    }
  | { status: 'onboarding' }
  | { status: 'selection_required'; workspaces: Workspace[] };

export type AuditEvent = {
  id: number;
  eventUid: string;
  siteId: number | null;
  actor: string;
  action: string;
  subjectType: string;
  subjectId: string;
  occurredAt: string;
};

export type AuditEventsFilters = {
  actor?: string;
  action?: string;
  from?: string;
  to?: string;
  siteId?: number;
  beforeId?: number;
};

export type AuditEventsPayload = {
  events: AuditEvent[];
  next_cursor: number | null;
  // Actions present in the log for the current scope, for the filter's options.
  actions: string[];
};

export type OverviewPayload = {
  sites: Array<{ id: number }>;
  totals: {
    mrr_committed_cents: number;
    mtd_net_cents: number;
  };
  month: string;
};

export type ApiKey = {
  id: string;
  name: string;
  prefix: string;
  start: string;
  enabled: boolean;
  scope: 'read' | 'write' | 'send' | 'agent_runtime';
  lastRequest: string | null;
  createdAt: string;
  expiresAt: string | null;
  requestCount: number;
  siteId: number | null;
  siteIds?: number[];
  createdByUserId?: string | null;
};

export type SiteFactDerived = {
  id: number;
  slug: string;
  path: string;
  title: string;
  body_md: string;
  frontmatter?: Record<string, unknown> | null;
  source_commit_sha: string | null;
  stale_after: string | null;
  is_stale: boolean;
  version: number;
  updated_at: string;
};

export type SiteFactPolicy = {
  id: number;
  slug: string;
  path: string;
  title: string;
  body_md: string;
  frontmatter?: Record<string, unknown> | null;
  stale_after: string | null;
  is_stale: boolean;
  version: number;
  updated_by_email?: string | null;
  updated_at: string;
};

export type SiteFactSheetPayload = {
  derived: SiteFactDerived[];
  policies: SiteFactPolicy[];
  has_stale_policies: boolean;
};

export type AgentDriver = 'claude' | 'codex' | 'opencode' | 'auto';

export type SiteAgentRuntime = {
  id: number;
  runtime_uid: string;
  machine_name: string;
  capabilities: string[];
  bound_domains?: string[];
  driver?: AgentDriver | null;
  status: 'online' | 'offline';
  is_online: boolean;
  last_heartbeat_at: string;
  created_at: string;
  updated_at: string;
};

export type InboxDraftJob = {
  id: number;
  job_uid: string;
  site_id: number;
  thread_id: number | null;
  issue_id?: number | null;
  kind: 'draft_reply' | 'fix_issue';
  status: 'queued' | 'claimed' | 'running' | 'completed' | 'failed' | 'canceled';
  claimed_by_runtime_id: number | null;
  claimed_by_runtime_uid: string | null;
  lease_expires_at: string | null;
  result_draft_id: number | null;
  result_pr_url?: string | null;
  result_summary?: string | null;
  log_tail: string | null;
  error_message: string | null;
  created_at: string;
  updated_at: string;
};

export type EventDestinationTransport = 'webhook' | 'lark' | 'slack';

export type EventDestination = {
  id: string;
  transport: EventDestinationTransport;
  name: string;
  enabled_events: string[];
  site_filter: number[] | null;
  status: 'active' | 'disabled' | 'auto_disabled';
  consecutive_failures: number;
  url_host: string | null;
  created_at: string;
  updated_at: string;
};

export type EventDelivery = {
  id: number;
  event_id?: string;
  status: 'pending' | 'succeeded' | 'failed' | 'dead';
  attempt_count: number;
  last_http_status: number | null;
  last_error: string | null;
  delivered_at: string | null;
  created_at: string;
};

export type WorkspaceMember = {
  id: string;
  userId: string;
  organizationId: string;
  role: string;
  createdAt: string;
  user: {
    id: string;
    name: string;
    email: string;
    image?: string | null;
  };
};

export type WorkspaceInvitation = {
  id: string;
  email: string;
  role: string;
  organizationId: string;
  status: string;
  expiresAt: string;
  createdAt: string;
};

export type EmailProvider = 'resend' | 'cloudflare_email';
export type EmailDirection = 'send' | 'receive';

export type IntegrationReadbackItem =
  import('@/lib/integration-control-plane/readback-contract').IntegrationListItem;

export type GscWorkspaceConnection = {
  id?: number;
  connection_uid: string;
  provider: 'google_gsc';
  google_email: string | null;
  status:
    | 'active'
    | 'reconnect_required'
    | 'error'
    | 'disconnecting'
    | 'revocation_failed'
    | 'disconnected';
  last_health_status?: 'ok' | 'fail' | 'unknown';
  health: {
    status: 'ok' | 'fail' | 'unknown';
    checked_at: string | null;
    error: string | null;
  };
  bound_site_count?: number;
  connected_at: string;
  disconnected_at: string | null;
};

export type GoogleConnectionError = {
  connection_id: number | null;
  connection_uid: string | null;
  google_email: string | null;
  error: string;
};

export type GscSiteProperty = {
  siteUrl: string;
  permissionLevel: string;
  connection_id?: number | null;
  connection_uid?: string | null;
  google_email?: string | null;
};

export type SiteGscPropertiesPayload = {
  properties: GscSiteProperty[];
  siteDomain: string;
  boundProperty?: string | null;
  boundConnectionId?: number | null;
  boundConnectionUid?: string | null;
  connectionErrors?: GoogleConnectionError[];
};

export type Ga4PropertyOption = {
  propertyId: string;
  displayName: string;
  accountName: string;
  connection_id?: number | null;
  connection_uid?: string | null;
  google_email?: string | null;
};

export type SiteGa4BoundProperty = {
  propertyId: string;
  displayName: string;
  googleEmail: string | null;
  workspaceConnectionId?: number | null;
  connection_id?: number | null;
  connectionUid?: string | null;
  connection_uid?: string | null;
};

export type SiteGa4PropertiesPayload = {
  connected: boolean;
  googleEmail: string | null;
  boundProperty: SiteGa4BoundProperty | null;
  ga4Properties: Ga4PropertyOption[];
  ga4Error?: string | null;
  connectionErrors?: GoogleConnectionError[];
};

export type BingWorkspaceConnection = {
  connection_uid: string;
  provider: 'bing_webmaster';
  auth_mode: 'oauth' | 'api_token';
  scopes: string[];
  external_account: { connected: boolean } | null;
  status:
    | 'active'
    | 'reconnect_required'
    | 'error'
    | 'disconnecting'
    | 'revocation_failed'
    | 'disconnected';
  authorization_version: number;
  credential_version: number;
  health: {
    status: 'ok' | 'fail' | 'unknown';
    checked_at: string | null;
    error: string | null;
  };
  connected_at: string;
  disconnected_at: string | null;
};

export type YandexWorkspaceConnection = {
  connection_uid: string;
  provider: 'yandex_webmaster';
  auth_mode: 'oauth' | 'api_token';
  scopes: string[];
  external_account: { connected: boolean; host_count?: number } | null;
  status:
    | 'active'
    | 'reconnect_required'
    | 'error'
    | 'disconnecting'
    | 'revocation_failed'
    | 'disconnected';
  authorization_version: number;
  credential_version: number;
  health: {
    status: 'ok' | 'fail' | 'unknown';
    checked_at: string | null;
    error: string | null;
  };
  connected_at: string;
  disconnected_at: string | null;
};

export type StripeWorkspaceConnection = {
  connection_uid: string;
  provider: 'stripe';
  auth_mode: 'api_token';
  status:
    | 'active'
    | 'reconnect_required'
    | 'error'
    | 'disconnecting'
    | 'revocation_failed'
    | 'disconnected';
  account: { connected: boolean; label: string | null } | null;
  authorization_version: number;
  credential_version: number;
  connected_at: string;
  disconnected_at: string | null;
};

export type EmailConnection = {
  connection_uid: string;
  provider: EmailProvider;
  provider_account_key?: string | null;
  account_label?: string | null;
  accounts?: Array<{ id: string; name: string }>;
  bound_site_count?: number;
  auth_mode: 'oauth' | 'api_token';
  scopes: string[];
  token_expires_at: string | null;
  external_account: {
    label?: string;
    accounts?: Array<{ id: string; name: string }>;
    quota?: {
      source: 'provider_headers';
      dailyUsed?: string;
      monthlyUsed?: string;
    };
    rateLimit?: {
      limit?: number;
      remaining?: number;
      resetSeconds?: number;
      state?: string;
      policy?: string;
    };
  } | null;
  status:
    | 'active'
    | 'reconnect_required'
    | 'error'
    | 'disconnecting'
    | 'revocation_failed'
    | 'disconnected';
  health: {
    status: 'ok' | 'fail' | 'unknown' | null;
    checked_at: string | null;
    error: string | null;
  };
  channels: { send: number; receive: number };
  connected_at: string;
  updated_at: string;
  disconnected_at: string | null;
};

export type EmailDnsRecord = {
  type: string;
  name: string;
  value: string;
  priority?: number;
  status?: 'required' | 'present' | 'conflict';
};

export type EmailChannel = {
  channel_uid: string;
  connection_uid: string;
  site_id: number;
  direction: EmailDirection;
  provider: EmailProvider;
  address: string;
  domain: string;
  /** Receiving channels carry their exact addresses; Sending has a single From. */
  addresses?: EmailReceiveAddress[];
  status: 'draft' | 'pending_dns' | 'pending_provider' | 'active' | 'error' | 'disabled';
  provider_resource: {
    accountId?: string;
    zoneId?: string;
    domainId?: string;
    webhookId?: string;
    routingRuleId?: string;
    workerName?: string;
    sendingSubdomainId?: string;
  } | null;
  dns_records: EmailDnsRecord[];
  health: {
    status: 'ok' | 'fail' | 'unknown' | null;
    checked_at: string | null;
    error: string | null;
  };
  created_at: string;
  updated_at: string;
};

export type EmailReceiveAddress = {
  address_uid: string;
  site_id: number;
  address: string;
  local_part: string;
  is_primary: boolean;
  desired_enabled: boolean;
  status: 'draft' | 'pending_provider' | 'active' | 'error' | 'disabled';
  provider_resource: {
    ruleId?: string;
    ruleSnapshot?: {
      name?: string;
      enabled?: boolean;
      matcher?: { type: string; field: string; value: string };
      action?: { type: string; value: string };
    };
  } | null;
  health: {
    status: 'ok' | 'fail' | 'unknown' | null;
    checked_at: string | null;
    error: string | null;
  };
  created_at: string;
  updated_at: string;
};

export type EffectiveEmailRouting = {
  direction: EmailDirection;
  provider: EmailProvider | null;
  source:
    | 'v2'
    | 'legacy_integration'
    | 'legacy_cloudflare_worker'
    | 'legacy_cloudflare_fallback'
    | 'none';
  status: 'active' | 'observed' | 'attention' | 'unconfigured';
  address: string;
  last_activity_at: string | null;
  health: {
    status: 'ok' | 'fail' | 'unknown' | null;
    checked_at: string | null;
    error: string | null;
  };
};

export type SiteBingDoctor = {
  provider: 'bing_webmaster';
  enabled: boolean;
  site_id: number;
  grant_uid?: string | null;
  grant: { status: string; auth_mode: string | null; authorization_version: number | null };
  binding: { status: string; configured: boolean; binding_version: number | null };
  effective_route: {
    status: 'active' | 'unconfigured';
    source: 'managed' | 'none';
    configured: boolean;
  };
  health: { status: 'ok' | 'fail' | 'unknown'; checked_at: string | null; error: string | null };
  provider_freshness: 'unknown';
  sync_freshness: 'fresh' | 'stale' | 'missing' | 'unknown';
  coverage: string;
  permission_lost: boolean;
  aggregate: 'blocked' | 'needs_attention' | 'ready';
};

export type BingTrafficPayload = {
  performance: {
    status: 'ok' | 'unavailable';
    rows: BingTrafficRow[];
    previousRows: BingTrafficRow[];
    period?: {
      from: string;
      to: string;
      previousFrom: string;
      previousTo: string;
    };
    dataThrough: string | null;
  };
  queries: BingInventorySection;
  pages: BingInventorySection;
  crawl: {
    status: 'ok' | 'unavailable';
    rows: BingCrawlRow[];
    latest: BingCrawlRow | null;
    dataThrough: string | null;
  };
  issues: {
    status: 'ok' | 'unavailable';
    rows: BingCrawlIssueRow[];
    totalUrls: number;
    categories: Array<{ code: BingCrawlIssueCode; count: number }>;
    truncated: boolean;
    checkedAt: string;
  };
  localSyncAt: string;
};

export type BingTrafficRow = {
  date: string;
  clicks: number;
  impressions: number;
  ctr: number;
};

export type SiteYandexDoctor = {
  provider: 'yandex_webmaster';
  enabled: boolean;
  site_id: number;
  grant_uid?: string | null;
  grant: { status: string; auth_mode: string | null; authorization_version: number | null };
  binding: { status: string; configured: boolean; binding_version: number | null };
  effective_route: {
    status: 'active' | 'unconfigured';
    source: 'managed' | 'none';
    configured: boolean;
  };
  health: { status: 'ok' | 'fail' | 'unknown'; checked_at: string | null; error: string | null };
  provider_freshness: 'unknown';
  sync_freshness: 'fresh' | 'stale' | 'missing' | 'unknown';
  coverage: string;
  permission_lost: boolean;
  aggregate: 'blocked' | 'needs_attention' | 'ready';
};

export type YandexSiteProblemSeverity =
  | 'FATAL'
  | 'CRITICAL'
  | 'POSSIBLE_PROBLEM'
  | 'RECOMMENDATION';

export type YandexSiteProblemItem = {
  type: string;
  severity: YandexSiteProblemSeverity;
  state: 'PRESENT' | 'ABSENT';
  lastStateUpdate?: string | null;
};

export type YandexDailyStat = {
  date: string;
  clicks: number;
  impressions: number;
  ctr: number;
  position: number;
};

export type YandexQueryRow = {
  query: string;
  clicks: number;
  impressions: number;
  ctr: number;
  position: number;
};

export type YandexRecrawlQuota = {
  dailyQuota: number;
  quotaRemainder: number;
};

export type YandexTrafficPayload = {
  fetchedAt: string;
  fromDt: string;
  toDt: string;
  previousFromDt?: string;
  previousToDt?: string;
  trafficAvailable?: boolean;
  diagnosticsAvailable?: boolean;
  summary: {
    sqi: number | null;
    searchablePagesCount: number | null;
    excludedPagesCount: number | null;
    problemCounts: Record<string, number>;
  };
  problems: YandexSiteProblemItem[];
  currentTotals: {
    clicks: number;
    impressions: number;
    ctr: number;
    position: number;
  };
  previousTotals: {
    clicks: number;
    impressions: number;
    ctr: number;
    position: number;
  };
  daily: YandexDailyStat[];
  previousDaily: YandexDailyStat[];
  queries: YandexQueryRow[];
  quota: YandexRecrawlQuota | null;
  stale: boolean;
  cached: boolean;
};

export type YandexRecrawlQuotaPayload = YandexRecrawlQuota & {
  checkedAt: string;
};

export type BingInventoryRow = {
  dimension: string;
  clicks: number;
  impressions: number;
  ctr: number;
  position: number | null;
};

type BingInventorySection = {
  status: 'ok' | 'unavailable';
  rows: BingInventoryRow[];
  dataThrough: string | null;
};

export type BingCrawlRow = {
  date: string;
  indexedPages: number;
  crawledPages: number;
  crawlErrors: number;
};

export type BingCrawlIssueCode =
  | 'redirect_301'
  | 'redirect_302'
  | 'client_error'
  | 'server_error'
  | 'blocked_by_robots'
  | 'contains_malware'
  | 'important_url_blocked'
  | 'dns_error'
  | 'timeout'
  | 'unknown';

export type BingCrawlIssueRow = {
  url: string;
  httpCode: number | null;
  inLinks: number;
  issues: BingCrawlIssueCode[];
};

export type BingSubmissionQuotaPayload = {
  dailyQuota: number | null;
  monthlyQuota: number | null;
  checkedAt: string;
};

export type SiteIndexNowDoctor = {
  provider: 'indexnow';
  site_id: number;
  status: 'ready' | 'blocked';
  health: { status: 'ok' | 'fail' | 'unknown'; checked_at: string | null; error: string | null };
  provider_freshness: 'unknown';
  remediation: 'auto' | 'admin';
  enabled: boolean;
};

export type SiteStripeDoctor = {
  provider: 'stripe';
  enabled: boolean;
  grant_uid: string | null;
  effective_route: {
    status: 'active' | 'unconfigured';
    source: 'managed' | 'legacy_observed' | 'none';
  };
  checks: Array<{
    code: string;
    status: 'pass' | 'fail' | 'warn';
    remediation?: string;
  }>;
  versions: { binding: number | null; claim: number | null; current_claim: number | null } | null;
};

export type EmailProvisionPlan = {
  version: 1;
  channel_uid: string;
  connection_uid: string;
  provider: EmailProvider;
  direction: EmailDirection;
  address: string;
  domain: string;
  provider_revision: Record<string, unknown>;
  proposed_writes: Array<{ operation: string; target: string; input?: Record<string, unknown> }>;
  dns_records: EmailDnsRecord[];
  conflicts: Array<{ code: string; message: string; details?: Record<string, unknown> }>;
  expires_at: string;
};

export type LegacyEmailSource = {
  id: number;
  name: string;
  domain: string;
  providers: EmailProvider[];
};

export type SiteConfig = {
  id: number;
  name: string;
  domain: string;
  allowed_origins: string | null;
  archived_at: string | null;
  created_at: string;
  stripe_secret_key: string | null;
  stripe_webhook_secret: string | null;
  lark_webhook_url: string | null;
  cf_email_account_id: string | null;
  cf_email_token: string | null;
  stripe_backfill_status: string | null;
  stripe_backfill_progress: number | null;
  stripe_last_reconciled_at: string | null;
  stripe_app_aliases?: string[];
};

export type SitePaymentsState = {
  connected: boolean;
  status: string;
  provider: string;
  webhook_url: string;
  ingest_url: string;
  secret_hint: string | null;
  credential_version?: number;
  stats: {
    total_charges: number;
    external_charges: number;
    gross_cents: number;
    attributed_customers: number;
  };
};

export type GscAnomalyKind =
  | 'gsc_clicks_drop_7d_vs_28d'
  | 'gsc_impressions_drop_7d_vs_28d'
  | 'url_http_error'
  | 'url_noindex_detected'
  | 'url_canonical_mismatch';

export type GscAnomalyItem = {
  metric: GscAnomalyKind;
  severity: 'warning' | 'critical';
  threshold: string;
  window: string;
  observed: string;
  url: string | null;
  detail: string;
};

export type GscUrlProbeResult = {
  url: string;
  http_status: number | null;
  canonical_url: string | null;
  has_noindex: boolean;
  error: string | null;
  anomalies: GscAnomalyItem[];
};

export type GscAnomaliesReport = {
  site_id: number;
  domain: string;
  checked_at: string;
  anchor_date: string | null;
  thresholds: {
    drop_pct: number;
    min_baseline_clicks_weekly: number;
    min_baseline_impressions_weekly: number;
  };
  metrics: {
    anchor_date: string | null;
    recent_days: number;
    baseline_days: number;
    recent_7d: { clicks: number; impressions: number };
    baseline_weekly: { clicks: number; impressions: number };
    clicks_change_pct: number | null;
    impressions_change_pct: number | null;
  };
  urls_checked: GscUrlProbeResult[];
  anomalies: GscAnomalyItem[];
};

export type GrowthIdentityOverview = {
  counts: {
    users: number;
    accounts: number;
    memberships: number;
    linked_visitors: number;
    stripe_customers: number;
    linked_stripe_customers: number;
    identified_events: number;
    total_events: number;
  };
  rates: {
    stripe_link: number | null;
    event_identity: number | null;
  };
  freshness: {
    last_identified_at: string | null;
    last_event_at: string | null;
  };
  recent_users: Array<{
    external_id: string;
    email: string | null;
    account_count: number;
    visitor_count: number;
    last_seen_at: string;
  }>;
  recent_accounts: Array<{
    external_id: string;
    name: string | null;
    plan: string | null;
    member_count: number;
    last_seen_at: string;
  }>;
};

export type SiteGitSource = {
  site_id: number;
  repository_url: string;
  ref: string;
  ref_type: 'branch' | 'commit';
  verification_commands: string[];
  build_probe?: {
    status: 'ready' | 'needs_action' | 'unsupported';
    reason: string;
    failedCommand: string | null;
    outputTail: string | null;
  } | null;
  page_mappings: Array<{
    page_url: string;
    source_paths: string[];
  }>;
  release_contract: {
    schema_version: 1;
    mode: 'github_merge';
    production_url: string;
    commit_header: string;
  } | null;
  archived_at?: string | null;
  runtime_allowed: boolean;
  // Why it is allowed, or which authority is missing: the server derives both
  // from one decision, so the boolean and this reason cannot disagree.
  runtime_authority?: RepositoryAuthority;
  created_at: string;
  updated_at: string;
};

export type GithubWorkspaceConnection = {
  connection_uid: string;
  provider: 'github';
  account: {
    login: string;
    id: string;
    type: 'Organization' | 'User';
  };
  repository_selection: 'all' | 'selected';
  permissions: Record<string, 'read' | 'write'>;
  status: 'active' | 'suspended' | 'reconnect_required' | 'error' | 'disconnected';
  health: {
    status: 'ok' | 'fail' | 'unknown';
    checked_at: string | null;
    error: string | null;
  };
  connected_at: string;
  suspended_at: string | null;
  disconnected_at: string | null;
};

export type GithubRepository = {
  id: string;
  name: string;
  full_name: string;
  private: boolean;
  archived: boolean;
  html_url: string;
  clone_url: string;
  default_branch: string;
  homepage: string | null;
  pushed_at: string | null;
};

export type GithubSiteBinding = {
  site_id: number;
  connection_uid: string;
  installation_status: GithubWorkspaceConnection['status'];
  account: { login: string; type: 'Organization' | 'User' };
  repository_selection: 'all' | 'selected';
  repository: {
    id: string;
    full_name: string;
    html_url: string;
    default_branch: string;
  };
  binding_status: 'active' | 'error' | 'disabled';
  binding_version: number;
  source_matches_binding: boolean;
  source_configured: boolean;
  last_verified_at: string | null;
  last_error: string | null;
  linked_at: string;
  updated_at: string;
};

export type OrganicOutcomeReadback = {
  schema_version: 1;
  generated_at: string;
  claim: 'observation_only';
  grade: 'measurable' | 'directional' | 'evidence_building';
  primary_metric: 'search_ctr' | 'organic_clicks' | 'organic_sessions';
  provider: 'google_search_console' | 'arcops_first_party_analytics';
  coverage: 'observed' | 'mature_zero_rows';
  data_through: string;
  row_count: number;
  baseline_window: { from: string; to: string };
  observation_window: { from: string; to: string };
  baseline: Record<string, number>;
  outcome: Record<string, number>;
  change: { absolute: number; relative: number | null };
  crawl_index: { status: 'unavailable'; reason: string };
  uncertainty: string;
};

export type AttentionResolution = 'approved' | 'dismissed' | 'obeyed';

export type AttentionRecord = {
  id: number;
  record_uid: string;
  org_id: string;
  site_id: number | null;
  kind: string;
  subject_type: string;
  subject_id: string;
  occurrence_key: string;
  reason: string;
  resolved_at: string | null;
  resolution: AttentionResolution | null;
  resolved_by: string | null;
  created_at: string;
};

export type AttentionRecordsPayload = {
  attention_records: AttentionRecord[];
  next_cursor: number | null;
};

export type PlatformBillingPayload = {
  plan: {
    code: 'growth_monthly';
    amount_cents: 9900;
    currency: 'usd';
    interval: 'month';
    trial_days: 30;
  };
  trial_available: boolean;
  checkout_enabled: boolean;
  enforcement_enabled: boolean;
  configured: boolean;
  access: {
    source: 'none' | 'subscription' | 'internal' | 'complimentary';
    access_state: 'trial' | 'active' | 'grace' | 'required' | 'past_due';
    current_period_start: string | null;
    current_period_end: string | null;
  };
  entitlement: null | {
    status: string;
    access_state: 'trial' | 'active' | 'grace' | 'required' | 'past_due';
    current_period_start: string | null;
    current_period_end: string | null;
    trial_started_at: string | null;
    trial_ends_at: string | null;
    cancel_at_period_end: boolean;
    grace_until: string | null;
  };
  workspace_settings?: {
    timezone: string;
    resolvedTimezone?: string;
    autoReview: boolean;
    computerExecutionPolicy: 'always_allow' | 'ask_first';
    customRules: Array<{
      id: string;
      when: string;
      behavior: 'allow' | 'ask';
      createdAt: string;
    }>;
  };
  workspace_usage?: {
    plan_tier: 'free_trial' | 'starter' | 'pro';
    plan_name: 'Free' | 'Pro' | 'Ultra' | 'Cloud Free' | 'Starter' | 'Growth' | 'Studio';
    plan_price_monthly_cents: number;
    product_limit: number;
    products_used: number;
    is_complimentary?: boolean;
    weekly_used_percent: number;
    weekly_spent_usd: number;
    weekly_limit_usd: number;
    resets_in_days: number;
    resets_at: string;
    credits_remaining_cents: number;
    monthly_additional_usage_cents: number;
    monthly_additional_limit_cents: number | null;
    auto_top_up: {
      enabled: boolean;
      threshold_cents: number;
      amount_cents: number;
    };
  };
  v2?: {
    enabled: boolean;
    active_tier?: 'cloud_free' | 'starter_v2' | 'growth_v2' | 'studio_v2' | null;
    active_interval?: 'month' | 'year' | null;
    topup_packs_enabled?: boolean;
    topup_pack_dollars?: readonly number[];
  };
};

export type PlatformBillingInvoice = {
  id: string;
  number: string | null;
  created_at: string;
  amount_cents: number;
  currency: string;
  status: string | null;
  hosted_invoice_url: string | null;
  invoice_pdf: string | null;
};

export type PlatformBillingInvoicesPayload = {
  invoices: PlatformBillingInvoice[];
};

export type SiteContextNode = {
  id: number;
  siteId: number;
  parentId: number | null;
  kind: 'root' | 'domain' | 'subdomain' | 'leaf';
  slug: string;
  path: string;
  title: string;
  owners: string[] | null;
  domains: string[] | null;
  relatedNodeIds: number[] | null;
  bodyMd: string | null;
  frontmatter: Record<string, unknown> | null;
  status: 'active' | 'stale' | 'unavailable' | 'archived';
  writePolicy: 'human_review' | 'system_sync' | 'ci_sync';
  version: number;
  source: 'human' | 'agent';
  updatedByEmail: string | null;
  createdAt: string;
  updatedAt: string;
};

export type SiteContextVersion = {
  id: number;
  nodeId: number;
  version: number;
  title: string | null;
  bodyMd: string | null;
  frontmatter: Record<string, unknown> | null;
  owners: string[] | null;
  domains: string[] | null;
  relatedNodeIds: number[] | null;
  status: SiteContextNode['status'] | null;
  writePolicy: SiteContextNode['writePolicy'] | null;
  changeType: 'added' | 'edited' | 'removed';
  changedByType: 'human' | 'agent';
  changedByRef: string | null;
  agentRunId: number | null;
  createdAt: string;
};

export type ContextApprovalAction = {
  id: number;
  siteId: number | null;
  contextNodeId: number | null;
  createdByRunId: number | null;
  actionType: string;
  payloadJson: Record<string, unknown> | null;
  payloadPreview: string | null;
  approvalState: 'required' | 'approved' | 'rejected' | 'not_required';
  executionState: 'pending' | 'running' | 'succeeded' | 'failed' | 'canceled';
  createdAt: string;
  updatedAt: string;
};

export type EventNamesPayload = {
  events: Array<{ name: string; count: number | string; visitors: number | string }>;
  pageviews: Array<{ pathname: string; count: number | string; visitors: number | string }>;
};

export type TrafficPayload = {
  granularity?: 'day' | 'week' | 'month';
  buckets: Array<{ bucket: string; visitors?: number; sessions: number; pageviews: number }>;
};

export type AnalyticsPayload = {
  source?: 'tracker' | 'ga4';
  ga4Configured?: boolean;
  granularity?: 'hour' | 'day' | 'week' | 'month';
  current: {
    visitors: number;
    sessions: number;
    pageViews: number;
    bounceRate: number;
    avgDuration: number;
  };
  // `null` where the previous period holds no data: a percent change from an
  // empty baseline does not exist, so the dashboard says so instead of printing
  // the 100% the API used to fabricate (see percentChange in lib/analytics.ts).
  changes: {
    visitors: number | null;
    sessions: number | null;
    pageViews: number | null;
    bounceRate: number | null;
    avgDuration: number | null;
  };
  timeSeries: Array<{ date: string; visitors: number; sessions: number; page_views: number }>;
  sources: Array<{ name: string | null; sessions: number; visitors: number; bounce_rate: number }>;
  pages: Array<{ name: string; views: number; visitors: number }>;
  entryPages: Array<{ name: string; sessions: number; bounce_rate: number }>;
  exitPages: Array<{ name: string; sessions: number }>;
  countries: Array<{ name: string | null; count: number }>;
  cities: Array<{ name: string | null; count: number }>;
  browsers: Array<{ name: string | null; count: number }>;
  os: Array<{ name: string | null; count: number }>;
  devices: Array<{ name: string | null; count: number }>;
  conversions: {
    totals: {
      conversions: number;
      revenue: number;
      avgValue: number;
      conversionRate: number;
    };
    bySource: Array<{ name: string | null; conversions: number; revenue: number }>;
    timeSeries: Array<{ date: string; conversions: number; revenue: number }>;
  };
  referrals?: {
    totals: {
      clicks: number;
      visitors: number;
      sessions: number;
      clickRate: number;
    };
    byTarget: Array<{ name: string; clicks: number; visitors: number }>;
    byPlacement: Array<{ name: string; clicks: number; visitors: number }>;
    timeSeries: Array<{ date: string; clicks: number; visitors: number }>;
  };
};

export type RealtimePayload = {
  count: number;
  users: Array<{
    visitor_id: string;
    country: string | null;
    city?: string | null;
    browser: string | null;
    os?: string | null;
    device_type: string | null;
    entry_page?: string | null;
    current_page: string | null;
    last_activity: string;
    duration?: number | null;
    source: string | null;
  }>;
};

export type RecentVisitorsPayload = {
  count: number;
  users: Array<{
    visitor_id: string;
    country: string | null;
    city?: string | null;
    browser: string | null;
    os?: string | null;
    device_type: string | null;
    entry_page?: string | null;
    current_page: string | null;
    last_activity: string;
    duration?: number | null;
    source: string | null;
    session_count: number;
    page_views: number;
    journey_pages?: string[];
    event_count?: number;
    latest_event?: string | null;
  }>;
};

export type FlowNode = {
  pathname: string;
  visitors: number;
  children: FlowNode[];
};

export type FlowPayload = {
  root: FlowNode | null;
  totalVisitors: number;
  entryOptions: Array<{ pathname: string; visitors: number }>;
  truncated: boolean;
};

type GscMetricRow = {
  clicks: number;
  impressions: number;
  ctr: number;
  position: number;
};

export type GscInsightRow = {
  query: string;
  clicks_28d: number;
  clicks_prev_28d: number;
  impressions_28d: number;
  position_28d: number;
  position_prev_28d: number;
  ctr_28d: number;
  delta_clicks: number;
  delta_position: number;
  status: string;
};

export type GscSeriesPoint = {
  date: string;
  clicks: number;
  impressions: number;
  ctr: number;
  position: number;
};

export type GscTopPageRow = GscMetricRow & {
  page: string;
  clicks_prev?: number;
  impressions_prev?: number;
  delta_clicks?: number;
};

export type GscTopQueryRow = GscMetricRow & {
  query: string;
  delta_clicks: number;
};

export type GscGenerativeAiSeriesPoint = {
  date: string;
  clicks: number;
  impressions: number;
  ctr: number;
};

export type GscGenerativeAiPageRow = {
  page: string;
  clicks: number;
  clicks_prev?: number;
  impressions: number;
  impressions_prev?: number;
  delta_clicks?: number;
  ctr: number;
};

export type GscGenerativeAiPayload = {
  hasSyncedData: boolean;
  availableFrom: string;
  totals: {
    clicks: number;
    clicks_prev: number;
    impressions: number;
    impressions_prev: number;
    avg_ctr: number;
    avg_ctr_prev: number;
    clicks_share: number;
    impressions_share: number;
  };
  timeSeries: GscGenerativeAiSeriesPoint[];
  previousTimeSeries?: GscGenerativeAiSeriesPoint[];
  topPages: GscGenerativeAiPageRow[];
};

export type GscPayload = {
  googleConnected: boolean;
  googleEmail?: string | null;
  connectionUid?: string;
  connectionSource?: 'workspace' | 'site_legacy' | 'global_legacy';
  connectionStatus?: string;
  connectionHealth?: string | null;
  linked: boolean;
  measurementEligibility: {
    grade: 'directional' | 'evidence_building';
    reason:
      | 'measurement_power_threshold_not_calibrated'
      | 'relevant_evidence_missing'
      | 'evidence_stale'
      | 'comparison_window_empty'
      | 'metric_source_not_supported';
    metrics: {
      currentExposure: number;
      previousExposure: number;
      rowCount: number;
    };
    freshness: 'fresh' | 'stale' | 'missing';
    dataThrough: string | null;
    lastSyncAt: string | null;
  };
  period?: string;
  days?: number;
  from?: string;
  to?: string;
  previousFrom?: string;
  previousTo?: string;
  link?: {
    property: string;
    status: string;
    lastSyncAt: string | null;
    lastError: string | null;
  };
  totals?: {
    clicks: number;
    clicks_prev: number;
    impressions: number;
    impressions_prev: number;
    avg_position: number;
    avg_position_prev: number;
    avg_ctr: number;
    avg_ctr_prev: number;
  };
  generativeAi?: GscGenerativeAiPayload;
  anonymized?: { clicks: number; impressions: number; impressions_pct: number };
  timeSeries?: GscSeriesPoint[];
  previousTimeSeries?: GscSeriesPoint[];
  topPages?: GscTopPageRow[];
  topQueries?: GscTopQueryRow[];
  topCountries?: Array<GscMetricRow & { country: string; country_code: string | null }>;
  devices?: Array<GscMetricRow & { device: string }>;
  branded?: { clicks: number; impressions: number; ctr: number; queries: number };
  nonBranded?: { clicks: number; impressions: number; ctr: number; queries: number };
  positionBuckets?: Array<{
    key: string;
    label: string;
    queries: number;
    clicks: number;
    impressions: number;
  }>;
  winners?: GscInsightRow[];
  losers?: GscInsightRow[];
  opportunities?: GscInsightRow[];
  quickWins?: GscInsightRow[];
  lost?: GscInsightRow[];
  newQueries?: GscInsightRow[];
};

export type EvidenceOverviewPayload = {
  verification: {
    work_uid: string;
    title: string;
    primary_query: string;
    primary_metric:
      | 'search_ctr'
      | 'organic_clicks'
      | 'organic_sessions'
      | 'crawl_indexing'
      | 'qualified_conversion';
    status: 'measured' | 'measuring';
    decision: 'keep' | 'iterate' | 'revert' | 'inconclusive' | null;
    observation_ends_at: string | null;
    readback: OrganicOutcomeReadback | null;
  } | null;
  organic_search: {
    state: 'ready' | 'stale' | 'empty' | 'locked';
    source: 'Google Search Console';
    window: string;
    data_through: string | null;
    last_sync_at: string | null;
    last_error: string | null;
    property: string | null;
    totals: {
      clicks: number;
      clicks_previous: number;
      impressions: number;
      impressions_previous: number;
      ctr: number;
      ctr_previous: number;
      position: number;
      position_previous: number;
    };
    trend: Array<{ date: string; clicks: number }>;
  };
  product_usage: {
    state: 'ready' | 'stale' | 'empty';
    source: 'Arcops Tracker';
    window: string;
    last_event_at: string | null;
    totals: {
      visitors: number;
      visitors_previous: number;
      sessions: number;
      sessions_previous: number;
      pageviews: number;
      pageviews_previous: number;
      engaged_sessions: number;
      engaged_sessions_previous: number;
      engagement_rate: number;
      engagement_rate_previous: number;
      average_duration_seconds: number;
    };
    trend: Array<{ date: string; visitors: number; sessions: number; pageviews: number }>;
  };
};

export type GscSitemapPayload = {
  status: 'ok' | 'unavailable';
  rows: Array<{
    path: string;
    type: string;
    isPending: boolean;
    isSitemapsIndex: boolean;
    lastSubmitted: string | null;
    lastDownloaded: string | null;
    errors: number;
    warnings: number;
    submittedUrls: number;
  }>;
  totals: {
    sitemaps: number;
    pending: number;
    errors: number;
    warnings: number;
    submittedUrls: number;
  };
  checkedAt: string;
};

export type GscDoctorPayload = {
  provider: 'google_gsc';
  site_id: number;
  grant_uid?: string | null;
  grant_status?: string;
  effective_route: {
    source: 'workspace' | 'site_legacy' | 'none';
    status: 'pass' | 'attention' | 'unconfigured';
  };
  checks: Array<{
    code: string;
    status: 'pass' | 'attention' | 'unconfigured';
    message: string;
  }>;
  manage_url: string;
};

export type GscKeywordPayload = {
  query: string;
  period: string;
  days: number;
  pages: Array<GscMetricRow & { page: string }>;
  countries: Array<GscMetricRow & { country: string; country_code: string | null }>;
  devices: Array<GscMetricRow & { device: string }>;
};

export type GscPageQueriesPayload = {
  page: string;
  period: string;
  days: number;
  queries: Array<GscMetricRow & { query: string }>;
};

export type RevenuePayload = {
  range: { from: string; to: string };
  granularity?: 'day' | 'week' | 'month';
  mrr: {
    committed_cents: number;
    arr_cents: number;
    active_subs: number;
    past_due_subs: number;
    trialing_subs: number;
    active_customers: number;
    mrr_per_active_cents: number;
  };
  revenue: {
    gross_cents: number;
    net_cents: number;
    refund_cents: number;
    dispute_withdrawn_cents: number;
    dispute_reversed_cents: number;
    charge_count: number;
    paying_customers: number;
    arpu_cents: number;
  };
  time_series: Array<{
    date: string;
    gross_cents: number;
    adjustment_cents: number;
    net_cents: number;
  }>;
  churn: {
    rate: number;
    canceled_this_month: number;
    active_at_start: number;
    month: string;
  };
  product_types: Array<{ product_type?: string | null; amount_cents: number; charges: number }>;
  unclassified_count: number;
  topup: {
    mar_cents: number;
    repeat_rate: number;
    total_topup_customers: number;
    repeat_customers: number;
  };
  ltv_cents: number | null;
  by_utm: Array<{
    utm_source: string | null;
    utm_medium: string | null;
    utm_campaign: string | null;
    revenue_cents: number;
    customers: number;
    charges: number;
  }>;
  cohort_matrix: Array<{ cohort: string; size: number; retention: Array<number | null> }>;
};

export type RevenueJourneyPayload = {
  conversions: Array<{
    id: number;
    charge_id?: string | null;
    payment_provider?: string | null;
    payment_provider_label?: string | null;
    visitor_id: string | null;
    session_id: string | null;
    stripe_customer_email: string | null;
    amount: number;
    currency: string;
    product_type: string | null;
    utm_source: string | null;
    utm_medium: string | null;
    utm_campaign: string | null;
    referrer_domain: string | null;
    created_at: string;
    country: string | null;
    city: string | null;
    browser: string | null;
    os: string | null;
    device_type: string | null;
    entry_page: string | null;
    page_count: number | null;
    pageviews: number | null;
    timeToComplete: number | null;
    journey: Array<{ pathname: string; timestamp: string }>;
  }>;
  pagination: { page: number; limit: number; total: number; totalPages: number };
};

export type VisitorJourneyPayload = {
  visitor: {
    id: string;
    totalSessions: number;
    totalPageViews: number;
    totalEvents?: number;
    firstVisit: string | null;
    lastVisit: string | null;
  };
  conversion: {
    id: number;
    amount: number;
    currency: string;
    product_type: string | null;
    created_at: string;
    stripe_customer_email: string | null;
    visitor_id: string | null;
  } | null;
  timeToComplete: number | null;
  sessions: Array<{
    id: string;
    started_at: string;
    last_activity: string;
    entry_page: string | null;
    exit_page: string | null;
    country: string | null;
    city: string | null;
    browser: string | null;
    os: string | null;
    device_type: string | null;
    referrer_domain: string | null;
    utm_source: string | null;
    utm_campaign: string | null;
    page_count: number;
    duration: number;
    is_bounce: boolean;
    pageViews: Array<{
      id: number;
      pathname: string;
      timestamp: string;
      querystring: string | null;
    }>;
    events?: Array<{
      id: number;
      name: string;
      props: Record<string, unknown> | null;
      pathname: string | null;
      timestamp: string;
    }>;
  }>;
};

export type AttributionHealthPayload = {
  window_days: number;
  status: 'healthy' | 'degraded' | 'broken' | 'insufficient_data';
  customers: {
    total: number;
    with_visitor_metadata: number;
    with_session_match: number;
    with_any_utm: number;
  };
  ratios: {
    tracker_coverage: number | null;
    session_match: number | null;
    utm_coverage: number | null;
  };
  recent_unattributed: Array<{
    stripe_customer_id: string;
    email: string | null;
    created_at: string;
  }>;
};

export type FunnelsPayload = {
  funnels: Array<{
    id: number;
    label: string;
    step_count: number;
    entry_visitors: number;
    final_visitors: number;
    overall_conv: number;
    notes?: string | null;
    steps: Array<{ type: 'pageview' | 'event'; value: string; label?: string }>;
    // True when this funnel's row scan hit the 500k cap; its counts and
    // overall_conv are a partial sample in that case (mirrors `flow`).
    truncated: boolean;
  }>;
  // True when at least one funnel hit the cap; the dashboard renders a
  // partial-data warning (mirrors the `flow` endpoint's `truncated` flag).
  truncated: boolean;
  period: string;
};

export type FunnelDetailPayload = {
  funnel: {
    id: number;
    label: string;
    notes: string | null;
    steps: Array<{ type: 'pageview' | 'event'; value: string; label?: string }>;
    created_at: string;
  };
  results: Array<{
    index: number;
    type: 'pageview' | 'event';
    value: string;
    label?: string;
    visitors: number;
    conv_from_first: number;
    conv_from_prev: number;
    drop_off: number;
  }>;
  // True when the funnel's row scan hit the 500k cap; per-step counts are a
  // partial sample (mirrors the `flow` endpoint's `truncated` flag).
  truncated: boolean;
  period: string;
};

export type Campaign = {
  id: number;
  label: string;
  destination: string;
  utm_source: string;
  utm_medium: string | null;
  utm_campaign: string | null;
  utm_term: string | null;
  utm_content: string | null;
  notes: string | null;
  url: string;
  visitors: number;
  sessions: number;
  conversions: number;
  revenue: number;
  conv_rate: number;
};

export type CampaignsPayload = {
  campaigns: Campaign[];
  period: string;
};

export type UnknownCampaignsPayload = {
  unknown: Array<{
    utm_source: string;
    utm_medium: string;
    utm_campaign: string;
    visitors: number;
    sessions: number;
  }>;
};

export const sessionQueryOptions = () =>
  queryOptions({
    queryKey: ['auth', 'session'] as const,
    queryFn: ({ signal }) => apiFetch<Session>('/api/auth/get-session', { signal }),
    staleTime: 5 * 60_000,
  });

export const accountProfileQueryOptions = () =>
  queryOptions({
    queryKey: ['auth', 'profile'] as const,
    queryFn: ({ signal }) => apiFetch<{ profile: AccountProfile }>('/api/auth/profile', { signal }),
    staleTime: 5 * 60_000,
  });

export const workspaceQueryOptions = () =>
  queryOptions({
    queryKey: ['auth', 'workspace'] as const,
    queryFn: ({ signal }) => apiFetch<WorkspaceResponse>('/api/auth/workspace', { signal }),
    staleTime: 5 * 60_000,
  });

export const sitesQueryOptions = (workspaceId: string, includeArchived: boolean) =>
  queryOptions({
    queryKey: ['workspace', workspaceId, 'sites', { includeArchived }] as const,
    queryFn: ({ signal }) =>
      apiFetch<SitesPayload>(includeArchived ? '/api/sites?include_archived=1' : '/api/sites', {
        signal,
      }),
    staleTime: 60_000,
  });

export const overviewQueryOptions = (workspaceId: string) =>
  queryOptions({
    queryKey: ['workspace', workspaceId, 'overview'] as const,
    queryFn: ({ signal }) => apiFetch<OverviewPayload>('/api/overview', { signal }),
    staleTime: 30_000,
  });

export type GithubSetupSuggestion = {
  repository_full_name: string;
  default_branch: string;
  suggestion: {
    framework: 'next_app' | 'next_pages' | 'astro' | 'hugo' | 'generic';
    packageManager: 'bun' | 'pnpm' | 'yarn' | 'npm' | null;
    verificationCommands: string[];
    homepageMapping: { pageUrl: string; sourcePaths: string[] } | null;
    productionUrl: string;
    commitHeader: string | null;
  };
};

export const githubSetupSuggestionQueryOptions = (
  workspaceId: string,
  siteId: number,
  target?: { connectionUid: string; repositoryId: string },
) =>
  queryOptions({
    queryKey: [
      'workspace',
      workspaceId,
      'site',
      siteId,
      'github-setup-suggestion',
      target?.connectionUid ?? '',
      target?.repositoryId ?? '',
    ] as const,
    queryFn: ({ signal }) => {
      const params = target
        ? `?connection_uid=${encodeURIComponent(target.connectionUid)}&repository_id=${encodeURIComponent(target.repositoryId)}`
        : '';
      return apiFetch<GithubSetupSuggestion>(
        `/api/sites/${siteId}/github/setup-suggestion${params}`,
        { signal },
      );
    },
    staleTime: 5 * 60_000,
  });

export const siteSummaryQueryOptions = (workspaceId: string, siteId: number) =>
  queryOptions({
    queryKey: ['workspace', workspaceId, 'site', siteId, 'summary'] as const,
    queryFn: ({ signal }) =>
      apiFetch<{ site: SiteRow }>(`/api/sites/${siteId}/summary`, { signal }),
    staleTime: 60_000,
  });

export const siteConfigQueryOptions = (workspaceId: string, siteId: number) =>
  queryOptions({
    queryKey: ['workspace', workspaceId, 'site', siteId, 'config'] as const,
    queryFn: ({ signal }) => apiFetch<{ site: SiteConfig }>(`/api/sites/${siteId}`, { signal }),
    staleTime: 5 * 60_000,
  });

export type SiteAgentPolicyResponse = {
  policy: {
    stageAutomationJson: unknown;
    enabledWorkflowsJson?: Record<string, unknown> | null;
    rateLimitsJson?: Record<string, unknown> | null;
  } | null;
};

export const siteAgentPolicyQueryOptions = (workspaceId: string, siteId: number) =>
  queryOptions({
    queryKey: ['workspace', workspaceId, 'site', siteId, 'agent-policy'] as const,
    queryFn: ({ signal }) =>
      apiFetch<SiteAgentPolicyResponse>(`/api/sites/${siteId}/agent-policy`, { signal }),
    staleTime: 60_000,
  });

export const siteGrowthIdentityQueryOptions = (workspaceId: string, siteId: number) =>
  queryOptions({
    queryKey: ['workspace', workspaceId, 'site', siteId, 'work', 'identity'] as const,
    queryFn: ({ signal }) =>
      apiFetch<{ identity: GrowthIdentityOverview }>(`/api/sites/${siteId}/growth/identity`, {
        signal,
      }),
    staleTime: 60_000,
  });

export const sitePlatformBillingQueryOptions = (workspaceId: string, siteId: number) =>
  queryOptions({
    queryKey: ['workspace', workspaceId, 'site', siteId, 'platform-billing'] as const,
    queryFn: ({ signal }) =>
      apiFetch<PlatformBillingPayload>(`/api/sites/${siteId}/billing`, { signal }),
    staleTime: 15_000,
  });

export const workspacePlatformBillingQueryOptions = (workspaceId: string) =>
  queryOptions({
    queryKey: ['workspace', workspaceId, 'platform-billing'] as const,
    queryFn: ({ signal }) => apiFetch<PlatformBillingPayload>('/api/billing/workspace', { signal }),
    staleTime: 15_000,
  });

export const sitePlatformBillingInvoicesQueryOptions = (workspaceId: string, siteId: number) =>
  queryOptions({
    queryKey: ['workspace', workspaceId, 'site', siteId, 'platform-billing', 'invoices'] as const,
    queryFn: ({ signal }) =>
      apiFetch<PlatformBillingInvoicesPayload>(`/api/sites/${siteId}/billing/invoices`, { signal }),
    staleTime: 60_000,
  });

export const siteContextQueryOptions = (workspaceId: string, siteId: number) =>
  queryOptions({
    queryKey: ['workspace', workspaceId, 'site', siteId, 'context'] as const,
    queryFn: ({ signal }) =>
      apiFetch<{ nodes: SiteContextNode[] }>(`/api/sites/${siteId}/context?format=tree`, {
        signal,
      }),
    staleTime: 30_000,
  });

export const siteContextNodeQueryOptions = (workspaceId: string, siteId: number, nodeId: number) =>
  queryOptions({
    queryKey: ['workspace', workspaceId, 'site', siteId, 'context', 'node', nodeId] as const,
    queryFn: ({ signal }) =>
      apiFetch<{ node: SiteContextNode; versions: SiteContextVersion[] }>(
        `/api/sites/${siteId}/context/nodes/${nodeId}`,
        { signal },
      ),
    staleTime: 15_000,
  });

export const contextApprovalActionsQueryOptions = (workspaceId: string) =>
  queryOptions({
    queryKey: ['workspace', workspaceId, 'actions', 'context', 'required'] as const,
    queryFn: ({ signal }) =>
      apiFetch<{ actions: ContextApprovalAction[] }>('/api/actions?status=required', { signal }),
    staleTime: 10_000,
  });

export const siteApprovalActionsQueryOptions = (workspaceId: string, siteId: number) =>
  queryOptions({
    queryKey: ['workspace', workspaceId, 'site', siteId, 'actions', 'required'] as const,
    queryFn: ({ signal }) =>
      apiFetch<{ actions: ContextApprovalAction[] }>(
        `/api/actions?status=required&siteId=${siteId}`,
        { signal },
      ),
    staleTime: 10_000,
  });

export const siteAttentionRecordsQueryOptions = (
  workspaceId: string,
  siteId: number,
  status: 'open' | 'resolved',
) =>
  queryOptions({
    queryKey: ['workspace', workspaceId, 'site', siteId, 'attention-records', status] as const,
    queryFn: ({ signal }) =>
      apiFetch<AttentionRecordsPayload>(`/api/sites/${siteId}/attention-records?status=${status}`, {
        signal,
      }),
    staleTime: 10_000,
  });

export const workspaceAuditEventsQueryOptions = (
  workspaceId: string,
  filters: AuditEventsFilters,
) =>
  queryOptions({
    queryKey: ['workspace', workspaceId, 'audit-events', filters] as const,
    queryFn: ({ signal }) => {
      const params = new URLSearchParams({ limit: '50' });
      if (filters.actor) params.set('actor', filters.actor);
      if (filters.action) params.set('action', filters.action);
      if (filters.from) params.set('from', new Date(`${filters.from}T00:00:00.000Z`).toISOString());
      if (filters.to) params.set('to', new Date(`${filters.to}T23:59:59.999Z`).toISOString());
      if (filters.siteId) params.set('site_id', String(filters.siteId));
      if (filters.beforeId) params.set('before_id', String(filters.beforeId));
      return apiFetch<AuditEventsPayload>(`/api/audit/events/?${params.toString()}`, { signal });
    },
    staleTime: 10_000,
  });

export const siteGitSourceQueryOptions = (workspaceId: string, siteId: number) =>
  queryOptions({
    queryKey: ['workspace', workspaceId, 'site', siteId, 'git-source'] as const,
    queryFn: ({ signal }) =>
      apiFetch<{ source: SiteGitSource | null }>(`/api/sites/${siteId}/source-mapping`, { signal }),
    staleTime: 60_000,
  });

export const githubWorkspaceConnectionsQueryOptions = (workspaceId: string) =>
  queryOptions({
    queryKey: ['workspace', workspaceId, 'github-connections'] as const,
    queryFn: ({ signal }) =>
      apiFetch<{
        app_available: boolean;
        connections: GithubWorkspaceConnection[];
      }>('/api/github/connections', { signal }),
    staleTime: 60_000,
  });

export const githubSiteBindingQueryOptions = (workspaceId: string, siteId: number) =>
  queryOptions({
    queryKey: ['workspace', workspaceId, 'site', siteId, 'github-binding'] as const,
    queryFn: ({ signal }) =>
      apiFetch<{
        app_available: boolean;
        binding: GithubSiteBinding | null;
      }>(`/api/sites/${siteId}/github`, { signal }),
    staleTime: 60_000,
  });

export const githubRepositoriesQueryOptions = (workspaceId: string, connectionUid: string) =>
  queryOptions({
    queryKey: [
      'workspace',
      workspaceId,
      'github-connection',
      connectionUid,
      'repositories',
    ] as const,
    queryFn: ({ signal }) =>
      apiFetch<{ repositories: GithubRepository[] }>(
        `/api/github/connections/${encodeURIComponent(connectionUid)}/repositories`,
        { signal },
      ),
    staleTime: 60_000,
  });

// Identity-level GitHub probe (S6b): is a GitHub account linked to this user,
// and which of its repositories might deploy the site — answered before any
// GitHub App installation exists, so the install step opens pre-framed.
export type GithubIdentityRepos = {
  linked: boolean;
  account?: { login: string };
  scope_upgrade_required?: boolean;
  repositories?: GithubRepository[];
};

export const identityGithubReposQueryOptions = queryOptions({
  queryKey: ['identity', 'github', 'repos'] as const,
  queryFn: ({ signal }) => apiFetch<GithubIdentityRepos>('/api/identity/github/repos', { signal }),
  staleTime: 60_000,
  retry: false,
});

export const siteEventNamesQueryOptions = (workspaceId: string, siteId: number, days = 90) =>
  queryOptions({
    queryKey: ['workspace', workspaceId, 'site', siteId, 'events', 'names', days] as const,
    queryFn: ({ signal }) =>
      apiFetch<EventNamesPayload>(`/api/sites/${siteId}/events/names?period=${days}d`, { signal }),
    staleTime: 5 * 60_000,
  });

function analyticsUrl(
  path: string,
  range: AnalyticsRange,
  extra: Record<string, string> = {},
): string {
  const params = analyticsRangeParams(range);
  for (const [key, value] of Object.entries(extra)) params.set(key, value);
  return `${path}?${params.toString()}`;
}

export const siteTrafficQueryOptions = (
  workspaceId: string,
  siteId: number,
  range: AnalyticsRange = DEFAULT_ANALYTICS_RANGE,
) =>
  queryOptions({
    queryKey: [
      'workspace',
      workspaceId,
      'site',
      siteId,
      'traffic',
      analyticsRangeKey(range),
      'source',
    ] as const,
    queryFn: ({ signal }) =>
      apiFetch<TrafficPayload>(
        analyticsUrl(`/api/sites/${siteId}/analytics/traffic`, range, { group_by: 'source' }),
        { signal },
      ),
    staleTime: 60_000,
  });

export const siteTrafficTrendQueryOptions = (
  workspaceId: string,
  siteId: number,
  range: AnalyticsRange = DEFAULT_ANALYTICS_RANGE,
) =>
  queryOptions({
    queryKey: [
      'workspace',
      workspaceId,
      'site',
      siteId,
      'traffic',
      analyticsRangeKey(range),
      'day',
    ] as const,
    queryFn: ({ signal }) =>
      apiFetch<TrafficPayload>(
        analyticsUrl(`/api/sites/${siteId}/analytics/traffic`, range, { group_by: 'day' }),
        { signal },
      ),
    staleTime: 60_000,
  });

export type AnalyticsFilters = Partial<
  Record<
    | 'channel'
    | 'country'
    | 'city'
    | 'page'
    | 'entry_page'
    | 'exit_page'
    | 'browser'
    | 'os'
    | 'device',
    string
  >
>;

export const siteAnalyticsQueryOptions = (
  workspaceId: string,
  siteId: number | undefined,
  filters: AnalyticsFilters = {},
  range: AnalyticsRange = DEFAULT_ANALYTICS_RANGE,
  source?: 'tracker' | 'ga4',
) =>
  queryOptions({
    queryKey: [
      'workspace',
      workspaceId,
      'site',
      siteId,
      'analytics',
      analyticsRangeKey(range),
      filters,
      source ?? 'auto',
    ] as const,
    queryFn: ({ signal }) => {
      const params = analyticsRangeParams(range);
      for (const [key, value] of Object.entries(filters)) {
        if (value) params.set(key, value);
      }
      if (source) params.set('source', source);
      return apiFetch<AnalyticsPayload>(`/api/analytics/${siteId}/overview?${params.toString()}`, {
        signal,
      });
    },
    placeholderData: keepPreviousData,
    staleTime: 60_000,
  });

export const siteRealtimeQueryOptions = (workspaceId: string, siteId: number) =>
  queryOptions({
    queryKey: ['workspace', workspaceId, 'site', siteId, 'realtime'] as const,
    queryFn: ({ signal }) =>
      apiFetch<RealtimePayload>(`/api/analytics/${siteId}/realtime`, { signal }),
    staleTime: 10_000,
    refetchInterval: 15_000,
  });

export const siteFlowQueryOptions = (
  workspaceId: string,
  siteId: number,
  root: string | null,
  convertersOnly: boolean,
  range: AnalyticsRange = DEFAULT_ANALYTICS_RANGE,
) =>
  queryOptions({
    queryKey: [
      'workspace',
      workspaceId,
      'site',
      siteId,
      'flow',
      analyticsRangeKey(range),
      root,
      convertersOnly,
    ] as const,
    queryFn: ({ signal }) => {
      const params = analyticsRangeParams(range);
      if (root) params.set('root', root);
      if (convertersOnly) params.set('converters', '1');
      return apiFetch<FlowPayload>(`/api/analytics/${siteId}/flow?${params}`, { signal });
    },
    placeholderData: keepPreviousData,
    staleTime: 60_000,
  });

export const siteGscQueryOptions = (
  workspaceId: string,
  siteId: number,
  range: AnalyticsRange = DEFAULT_ANALYTICS_RANGE,
) =>
  queryOptions({
    queryKey: ['workspace', workspaceId, 'site', siteId, 'gsc', analyticsRangeKey(range)] as const,
    queryFn: ({ signal }) =>
      apiFetch<GscPayload>(analyticsUrl(`/api/sites/${siteId}/gsc/data`, range), { signal }),
    placeholderData: (previousData, previousQuery) =>
      previousQuery?.queryKey[1] === workspaceId && previousQuery.queryKey[3] === siteId
        ? previousData
        : undefined,
    staleTime: 5 * 60_000,
  });

export const siteEvidenceOverviewQueryOptions = (workspaceId: string, siteId: number) =>
  queryOptions({
    queryKey: ['workspace', workspaceId, 'site', siteId, 'evidence', 'overview'] as const,
    queryFn: ({ signal }) =>
      apiFetch<EvidenceOverviewPayload>(`/api/sites/${siteId}/evidence/overview`, { signal }),
    staleTime: 60_000,
  });

export const siteGscSitemapsQueryOptions = (workspaceId: string, siteId: number) =>
  queryOptions({
    queryKey: ['workspace', workspaceId, 'site', siteId, 'gsc-sitemaps'] as const,
    queryFn: ({ signal }) =>
      apiFetch<GscSitemapPayload>(`/api/sites/${siteId}/gsc/sitemaps`, { signal }),
    staleTime: 5 * 60_000,
  });

export const siteGscAnomaliesQueryOptions = (workspaceId: string, siteId: number) =>
  queryOptions({
    queryKey: ['workspace', workspaceId, 'site', siteId, 'gsc-anomalies'] as const,
    queryFn: ({ signal }) =>
      apiFetch<GscAnomaliesReport>(`/api/sites/${siteId}/gsc/anomalies`, { signal }),
    staleTime: 5 * 60_000,
  });

export const sitePaymentsQueryOptions = (workspaceId: string, siteId: number) =>
  queryOptions({
    queryKey: ['workspace', workspaceId, 'site', siteId, 'payments-ingest'] as const,
    queryFn: ({ signal }) =>
      apiFetch<{ payments: SitePaymentsState }>(`/api/sites/${siteId}/payments/ingest`, { signal }),
    staleTime: 60_000,
  });

export const siteGscDoctorQueryOptions = (workspaceId: string, siteId: number) =>
  queryOptions({
    queryKey: ['workspace', workspaceId, 'site', siteId, 'gsc-doctor'] as const,
    queryFn: ({ signal }) =>
      apiFetch<GscDoctorPayload>(`/api/sites/${siteId}/gsc/doctor`, { signal }),
    staleTime: 60_000,
  });

export const siteBingDoctorQueryOptions = (workspaceId: string, siteId: number) =>
  queryOptions({
    queryKey: ['workspace', workspaceId, 'site', siteId, 'bing-doctor'] as const,
    queryFn: ({ signal }) =>
      apiFetch<SiteBingDoctor>(`/api/sites/${siteId}/bing/doctor`, { signal }),
    staleTime: 60_000,
  });

export const siteBingTrafficQueryOptions = (
  workspaceId: string,
  siteId: number,
  range: AnalyticsRange = DEFAULT_ANALYTICS_RANGE,
) =>
  queryOptions({
    queryKey: [
      'workspace',
      workspaceId,
      'site',
      siteId,
      'bing-traffic',
      analyticsRangeKey(range),
    ] as const,
    queryFn: ({ signal }) =>
      apiFetch<BingTrafficPayload>(analyticsUrl(`/api/sites/${siteId}/bing/data`, range), {
        signal,
      }),
    placeholderData: (previousData, previousQuery) =>
      previousQuery?.queryKey[1] === workspaceId && previousQuery.queryKey[3] === siteId
        ? previousData
        : undefined,
    staleTime: 5 * 60_000,
  });

export const siteBingQuotaQueryOptions = (workspaceId: string, siteId: number) =>
  queryOptions({
    queryKey: ['workspace', workspaceId, 'site', siteId, 'bing-quota'] as const,
    queryFn: ({ signal }) =>
      apiFetch<BingSubmissionQuotaPayload>(`/api/sites/${siteId}/bing/quota`, { signal }),
    staleTime: 5 * 60_000,
  });

export const siteYandexDoctorQueryOptions = (workspaceId: string, siteId: number) =>
  queryOptions({
    queryKey: ['workspace', workspaceId, 'site', siteId, 'yandex-doctor'] as const,
    queryFn: ({ signal }) =>
      apiFetch<SiteYandexDoctor>(`/api/sites/${siteId}/yandex/doctor`, { signal }),
    staleTime: 60_000,
  });

export const siteYandexTrafficQueryOptions = (
  workspaceId: string,
  siteId: number,
  range: AnalyticsRange = DEFAULT_ANALYTICS_RANGE,
) =>
  queryOptions({
    queryKey: [
      'workspace',
      workspaceId,
      'site',
      siteId,
      'yandex-traffic',
      analyticsRangeKey(range),
    ] as const,
    queryFn: ({ signal }) =>
      apiFetch<YandexTrafficPayload>(analyticsUrl(`/api/sites/${siteId}/yandex/data`, range), {
        signal,
      }),
    placeholderData: (previousData, previousQuery) =>
      previousQuery?.queryKey[1] === workspaceId && previousQuery.queryKey[3] === siteId
        ? previousData
        : undefined,
    staleTime: 5 * 60_000,
  });

export const fetchYandexTrafficRefresh = (siteId: number, range: AnalyticsRange) =>
  apiFetch<YandexTrafficPayload>(
    analyticsUrl(`/api/sites/${siteId}/yandex/data`, range, { refresh: '1' }),
  );

export const siteYandexQuotaQueryOptions = (workspaceId: string, siteId: number) =>
  queryOptions({
    queryKey: ['workspace', workspaceId, 'site', siteId, 'yandex-quota'] as const,
    queryFn: ({ signal }) =>
      apiFetch<YandexRecrawlQuotaPayload>(`/api/sites/${siteId}/yandex/quota`, { signal }),
    staleTime: 5 * 60_000,
  });

export const siteIndexNowDoctorQueryOptions = (workspaceId: string, siteId: number) =>
  queryOptions({
    queryKey: ['workspace', workspaceId, 'site', siteId, 'indexnow-doctor'] as const,
    queryFn: ({ signal }) =>
      apiFetch<SiteIndexNowDoctor>(`/api/sites/${siteId}/indexnow/doctor`, { signal }),
    staleTime: 60_000,
  });

export const siteStripeDoctorQueryOptions = (workspaceId: string, siteId: number) =>
  queryOptions({
    queryKey: ['workspace', workspaceId, 'site', siteId, 'stripe-doctor'] as const,
    queryFn: ({ signal }) => apiFetch<SiteStripeDoctor>(`/api/sites/${siteId}/stripe`, { signal }),
    staleTime: 60_000,
  });

export const siteGscKeywordQueryOptions = (
  workspaceId: string,
  siteId: number,
  keyword: string,
  range: AnalyticsRange = DEFAULT_ANALYTICS_RANGE,
) =>
  queryOptions({
    queryKey: [
      'workspace',
      workspaceId,
      'site',
      siteId,
      'gsc-keyword',
      analyticsRangeKey(range),
      keyword,
    ] as const,
    queryFn: ({ signal }) =>
      apiFetch<GscKeywordPayload>(
        analyticsUrl(`/api/sites/${siteId}/gsc/keyword`, range, { query: keyword }),
        { signal },
      ),
    staleTime: 5 * 60_000,
  });

export const siteGscPageQueriesQueryOptions = (
  workspaceId: string,
  siteId: number,
  page: string,
  range: AnalyticsRange = DEFAULT_ANALYTICS_RANGE,
) =>
  queryOptions({
    queryKey: [
      'workspace',
      workspaceId,
      'site',
      siteId,
      'gsc-page-queries',
      analyticsRangeKey(range),
      page,
    ] as const,
    queryFn: ({ signal }) =>
      apiFetch<GscPageQueriesPayload>(
        analyticsUrl(`/api/sites/${siteId}/gsc/page-queries`, range, { page }),
        { signal },
      ),
    staleTime: 5 * 60_000,
  });

export const siteRevenueQueryOptions = (
  workspaceId: string,
  siteId: number,
  range: AnalyticsRange = DEFAULT_ANALYTICS_RANGE,
) =>
  queryOptions({
    queryKey: [
      'workspace',
      workspaceId,
      'site',
      siteId,
      'revenue',
      analyticsRangeKey(range),
    ] as const,
    queryFn: ({ signal }) =>
      apiFetch<RevenuePayload>(analyticsUrl(`/api/sites/${siteId}/analytics/revenue`, range), {
        signal,
      }),
    staleTime: 60_000,
  });

export const siteRevenueJourneyQueryOptions = (
  workspaceId: string,
  siteId: number,
  range: AnalyticsRange = DEFAULT_ANALYTICS_RANGE,
) =>
  queryOptions({
    queryKey: [
      'workspace',
      workspaceId,
      'site',
      siteId,
      'revenue-journey',
      analyticsRangeKey(range),
    ] as const,
    queryFn: ({ signal }) =>
      apiFetch<RevenueJourneyPayload>(
        analyticsUrl(`/api/analytics/${siteId}/revenue-journey`, range, { limit: '25' }),
        { signal },
      ),
    staleTime: 60_000,
  });

export const visitorJourneyQueryOptions = (
  workspaceId: string,
  siteId: number,
  visitorId: string,
  // A visitor does not have to have converted: without an id the endpoint
  // resolves the visitor's own sessions and reports "No conversion", which is
  // what the live list needs when it opens a journey for a visitor still on the
  // site.
  conversionId?: number,
) =>
  queryOptions({
    queryKey: [
      'workspace',
      workspaceId,
      'site',
      siteId,
      'visitor-journey',
      visitorId,
      conversionId,
    ] as const,
    queryFn: ({ signal }) =>
      apiFetch<VisitorJourneyPayload>(
        `/api/analytics/${siteId}/visitor-journey?visitorId=${encodeURIComponent(visitorId)}${conversionId == null ? '' : `&conversionId=${conversionId}`}`,
        { signal },
      ),
    staleTime: 5 * 60_000,
  });

export const siteRecentVisitorsQueryOptions = (workspaceId: string, siteId: number) =>
  queryOptions({
    queryKey: ['workspace', workspaceId, 'site', siteId, 'recent-visitors'] as const,
    queryFn: ({ signal }) =>
      apiFetch<RecentVisitorsPayload>(`/api/analytics/${siteId}/recent-visitors`, { signal }),
    staleTime: 60_000,
  });

export const siteAttributionHealthQueryOptions = (workspaceId: string, siteId: number) =>
  queryOptions({
    queryKey: ['workspace', workspaceId, 'site', siteId, 'attribution-health'] as const,
    queryFn: ({ signal }) =>
      apiFetch<AttributionHealthPayload>(`/api/analytics/${siteId}/attribution-health`, { signal }),
    staleTime: 5 * 60_000,
  });

export const siteFunnelsQueryOptions = (
  workspaceId: string,
  siteId: number,
  range: AnalyticsRange = DEFAULT_ANALYTICS_RANGE,
) =>
  queryOptions({
    queryKey: [
      'workspace',
      workspaceId,
      'site',
      siteId,
      'funnels',
      analyticsRangeKey(range),
    ] as const,
    queryFn: ({ signal }) =>
      apiFetch<FunnelsPayload>(analyticsUrl(`/api/sites/${siteId}/funnels`, range), { signal }),
    staleTime: 60_000,
  });

export const siteFunnelDetailQueryOptions = (
  workspaceId: string,
  siteId: number,
  funnelId: number,
  range: AnalyticsRange = DEFAULT_ANALYTICS_RANGE,
) =>
  queryOptions({
    queryKey: [
      'workspace',
      workspaceId,
      'site',
      siteId,
      'funnel',
      funnelId,
      analyticsRangeKey(range),
    ] as const,
    queryFn: ({ signal }) =>
      apiFetch<FunnelDetailPayload>(
        analyticsUrl(`/api/sites/${siteId}/funnels/${funnelId}`, range),
        { signal },
      ),
    staleTime: 60_000,
  });

export const siteCampaignsQueryOptions = (
  workspaceId: string,
  siteId: number,
  range: AnalyticsRange = DEFAULT_ANALYTICS_RANGE,
) =>
  queryOptions({
    queryKey: [
      'workspace',
      workspaceId,
      'site',
      siteId,
      'campaigns',
      analyticsRangeKey(range),
    ] as const,
    queryFn: ({ signal }) =>
      apiFetch<CampaignsPayload>(analyticsUrl(`/api/sites/${siteId}/campaigns`, range), { signal }),
    staleTime: 60_000,
  });

export const siteUnknownCampaignsQueryOptions = (
  workspaceId: string,
  siteId: number,
  range: AnalyticsRange = DEFAULT_ANALYTICS_RANGE,
) =>
  queryOptions({
    queryKey: [
      'workspace',
      workspaceId,
      'site',
      siteId,
      'campaigns',
      'unknown',
      analyticsRangeKey(range),
    ] as const,
    queryFn: ({ signal }) =>
      apiFetch<UnknownCampaignsPayload>(
        analyticsUrl(`/api/sites/${siteId}/campaigns/unknown`, range),
        { signal },
      ),
    staleTime: 60_000,
  });

export const apiKeysQueryOptions = (workspaceId: string) =>
  queryOptions({
    queryKey: ['workspace', workspaceId, 'api-keys'] as const,
    queryFn: ({ signal }) =>
      apiFetch<{ apiKeys?: ApiKey[] }>(
        `/api/auth/api-keys?organizationId=${encodeURIComponent(workspaceId)}`,
        { signal },
      ),
    staleTime: 5 * 60_000,
  });

export const emailConnectionsQueryOptions = (workspaceId: string) =>
  queryOptions({
    queryKey: ['workspace', workspaceId, 'email-connections'] as const,
    queryFn: ({ signal }) =>
      apiFetch<{ connections: EmailConnection[] }>('/api/email/connections', { signal }),
    staleTime: 60_000,
  });

export const eventDestinationsQueryOptions = (workspaceId: string) =>
  queryOptions({
    queryKey: ['workspace', workspaceId, 'event-destinations'] as const,
    queryFn: ({ signal }) =>
      apiFetch<{ endpoints: EventDestination[] }>('/api/webhook-endpoints', { signal }),
    staleTime: 30_000,
  });

export const eventDeliveriesQueryOptions = (workspaceId: string, endpointId: string) =>
  queryOptions({
    queryKey: ['workspace', workspaceId, 'event-destinations', endpointId, 'deliveries'] as const,
    queryFn: ({ signal }) =>
      apiFetch<{ deliveries: EventDelivery[]; next_cursor: string | null }>(
        `/api/webhook-endpoints/${encodeURIComponent(endpointId)}/deliveries?limit=50`,
        { signal },
      ),
    staleTime: 15_000,
  });

export const integrationReadbackQueryOptions = (workspaceId: string) =>
  queryOptions({
    queryKey: ['workspace', workspaceId, 'integration-readback'] as const,
    queryFn: ({ signal }) =>
      apiFetch<{ items: IntegrationReadbackItem[] }>('/api/integrations', { signal }),
    staleTime: 60_000,
  });

export const siteIntegrationReadbackQueryOptions = (workspaceId: string, siteId: number) =>
  queryOptions({
    queryKey: ['workspace', workspaceId, 'site', siteId, 'integration-readback'] as const,
    queryFn: ({ signal }) =>
      apiFetch<{ items: IntegrationReadbackItem[] }>(`/api/integrations?site_id=${siteId}`, {
        signal,
      }),
    staleTime: 60_000,
  });

export const gscWorkspaceConnectionsQueryOptions = (workspaceId: string) =>
  queryOptions({
    queryKey: ['workspace', workspaceId, 'gsc-connections'] as const,
    queryFn: ({ signal }) =>
      apiFetch<{ connections: GscWorkspaceConnection[] }>('/api/gsc/connections', { signal }),
    staleTime: 60_000,
  });

export const siteGscPropertiesQueryOptions = (workspaceId: string, siteId: number) =>
  queryOptions({
    queryKey: ['workspace', workspaceId, 'site', siteId, 'gsc-properties'] as const,
    queryFn: ({ signal }) =>
      apiFetch<SiteGscPropertiesPayload>(`/api/sites/${siteId}/gsc/properties`, { signal }),
    retry: false,
  });

export const siteGa4PropertiesQueryOptions = (workspaceId: string, siteId: number) =>
  queryOptions({
    queryKey: ['workspace', workspaceId, 'site', siteId, 'ga4'] as const,
    queryFn: ({ signal }) =>
      apiFetch<SiteGa4PropertiesPayload>(`/api/sites/${siteId}/gsc/properties?type=ga4`, {
        signal,
      }),
  });

export const bingWorkspaceConnectionsQueryOptions = (workspaceId: string) =>
  queryOptions({
    queryKey: ['workspace', workspaceId, 'bing-connections'] as const,
    queryFn: ({ signal }) =>
      apiFetch<{ connections: BingWorkspaceConnection[] }>('/api/bing/connections', { signal }),
    staleTime: 60_000,
  });

export const yandexWorkspaceConnectionsQueryOptions = (workspaceId: string) =>
  queryOptions({
    queryKey: ['workspace', workspaceId, 'yandex-connections'] as const,
    queryFn: ({ signal }) =>
      apiFetch<{ enabled: boolean; connections: YandexWorkspaceConnection[] }>(
        '/api/yandex/connections',
        { signal },
      ),
    staleTime: 60_000,
  });

export const stripeWorkspaceConnectionsQueryOptions = (workspaceId: string) =>
  queryOptions({
    queryKey: ['workspace', workspaceId, 'stripe-connections'] as const,
    queryFn: ({ signal }) =>
      apiFetch<{ connections: StripeWorkspaceConnection[] }>('/api/stripe/connections', { signal }),
    staleTime: 60_000,
  });

export const legacyEmailSourcesQueryOptions = (workspaceId: string) =>
  queryOptions({
    queryKey: ['workspace', workspaceId, 'email-legacy-sources'] as const,
    queryFn: ({ signal }) =>
      apiFetch<{ sites: LegacyEmailSource[] }>('/api/email/legacy-sources', { signal }),
    staleTime: 5 * 60_000,
  });

export const siteEmailChannelsQueryOptions = (workspaceId: string, siteId: number) =>
  queryOptions({
    queryKey: ['workspace', workspaceId, 'site', siteId, 'email-channels'] as const,
    queryFn: ({ signal }) =>
      apiFetch<{ channels: EmailChannel[]; effective_routing: EffectiveEmailRouting[] }>(
        `/api/sites/${siteId}/email/channels`,
        { signal },
      ),
    staleTime: 60_000,
  });

export const workspaceMembersQueryOptions = (workspaceId: string) =>
  queryOptions({
    queryKey: ['workspace', workspaceId, 'members'] as const,
    queryFn: ({ signal }) =>
      apiFetch<{ members: WorkspaceMember[]; total: number }>(
        `/api/auth/organization/list-members?organizationId=${encodeURIComponent(workspaceId)}&limit=100`,
        { signal },
      ),
    staleTime: 30_000,
  });

export const workspaceInvitationsQueryOptions = (workspaceId: string) =>
  queryOptions({
    queryKey: ['workspace', workspaceId, 'invitations'] as const,
    queryFn: ({ signal }) =>
      apiFetch<WorkspaceInvitation[]>(
        `/api/auth/organization/list-invitations?organizationId=${encodeURIComponent(workspaceId)}`,
        { signal },
      ),
    staleTime: 30_000,
  });

export const inboxSummaryQueryOptions = (workspaceId: string) =>
  queryOptions({
    queryKey: ['workspace', workspaceId, 'inbox', 'summary'] as const,
    queryFn: ({ signal }) => apiFetch<InboxSummary>('/api/overview/inbox', { signal }),
    staleTime: 15_000,
  });

export const inboxThreadsQueryOptions = (
  workspaceId: string,
  siteId: number | undefined,
  filters: {
    channel?: InboxChannelFilter;
    status: InboxStatus | 'all';
    unread: boolean;
    search?: string;
  },
) =>
  infiniteQueryOptions({
    queryKey: ['workspace', workspaceId, 'inbox', 'threads', siteId, filters] as const,
    queryFn: ({ signal, pageParam }) =>
      apiFetch<ThreadListPayload>(inboxQueueUrl(siteId, { ...filters, cursor: pageParam }), {
        signal,
      }),
    initialPageParam: null as string | null,
    getNextPageParam: (lastPage) => lastPage.nextCursor ?? undefined,
    staleTime: 15_000,
  });

export const inboxThreadQueryOptions = (
  workspaceId: string,
  threadId: number,
  requestedDraftId?: number,
) => {
  const qs = requestedDraftId && requestedDraftId > 0 ? `?draft=${requestedDraftId}` : '';
  return queryOptions({
    queryKey: [
      'workspace',
      workspaceId,
      'inbox',
      'thread',
      threadId,
      requestedDraftId ?? null,
    ] as const,
    queryFn: ({ signal }) =>
      apiFetch<InboxThreadDetail>(`/api/inbox/threads/${threadId}${qs}`, { signal }),
    retry: 1,
    staleTime: 30_000,
  });
};

export const inboxMessageBodyQueryOptions = (
  workspaceId: string,
  siteId: number,
  messageId: number,
) =>
  queryOptions({
    queryKey: ['workspace', workspaceId, 'inbox', 'message-body', siteId, messageId] as const,
    queryFn: ({ signal }) =>
      apiFetch<InboxMessageBody>(`/api/sites/${siteId}/inbox/messages/${messageId}/body`, {
        signal,
      }),
    staleTime: 10 * 60_000,
  });

export const inboxCustomerContextQueryOptions = (
  workspaceId: string,
  siteId: number,
  threadId: number,
) =>
  queryOptions({
    queryKey: ['workspace', workspaceId, 'inbox', 'customer-context', siteId, threadId] as const,
    queryFn: ({ signal }) =>
      apiFetch<InboxCustomerContext>(`/api/sites/${siteId}/inbox/threads/${threadId}/context`, {
        signal,
      }),
    staleTime: 60_000,
  });

export const siteFactsQueryOptions = (workspaceId: string, siteId: number) =>
  queryOptions({
    queryKey: ['workspace', workspaceId, 'site', siteId, 'facts'] as const,
    queryFn: ({ signal }) =>
      apiFetch<SiteFactSheetPayload>(`/api/sites/${siteId}/facts`, { signal }),
    staleTime: 60_000,
  });

export const siteAgentRuntimesQueryOptions = (workspaceId: string, siteId: number) =>
  queryOptions({
    queryKey: ['workspace', workspaceId, 'site', siteId, 'agent-runtimes'] as const,
    queryFn: ({ signal }) =>
      apiFetch<{ runtimes: SiteAgentRuntime[] }>(`/api/sites/${siteId}/agent/runtimes`, {
        signal,
      }),
    staleTime: 15_000,
  });

export const inboxThreadDraftJobsQueryOptions = (
  workspaceId: string,
  siteId: number,
  threadId: number,
) =>
  queryOptions({
    queryKey: ['workspace', workspaceId, 'inbox', 'draft-jobs', siteId, threadId] as const,
    queryFn: ({ signal }) =>
      apiFetch<{ jobs: InboxDraftJob[] }>(
        `/api/sites/${siteId}/inbox/threads/${threadId}/draft-jobs`,
        { signal },
      ),
    staleTime: 5_000,
  });

export type SiteSocialReplySettings =
  | 'everyone'
  | 'following'
  | 'mentionedUsers'
  | 'subscribers'
  | 'verified';

export type SiteSocialPostStatus = 'draft' | 'scheduled' | 'publishing' | 'published' | 'failed';
export type SiteSocialPostKind = 'post' | 'x_article';

export type SiteSocialArticle = {
  title: string;
  subtitle?: string | null;
  coverImageUrl?: string | null;
  markdown: string;
  canonicalUrl?: string | null;
};

export type SiteSocialAutoPlug = {
  text: string;
  delayMinutes: number;
  minLikes?: number | null;
  status: 'pending' | 'publishing' | 'published' | 'failed';
  publishedTweetId?: string | null;
  publishedAt?: string | null;
  errorCode?: string | null;
  errorMessage?: string | null;
};

export type SiteSocialMetrics = {
  views: number;
  likes: number;
  reposts: number;
  replies: number;
  bookmarks: number;
  syncedAt: string;
  source: 'fxtwitter' | 'x_api';
};

export type SiteSocialAttribution = {
  sessions: number;
  pageviews: number;
  campaignKey: string;
};

export type SiteSocialPost = {
  uid: string;
  platform: 'x' | 'youtube';
  status: SiteSocialPostStatus;
  kind?: SiteSocialPostKind;
  tweets: string[];
  article?: SiteSocialArticle;
  quoteTweetId?: string | null;
  campaignSlug?: string | null;
  autoPlug?: SiteSocialAutoPlug;
  metrics?: SiteSocialMetrics;
  attribution?: SiteSocialAttribution;
  lastErrorCode?: string | null;
  lastErrorMessage?: string | null;
  lastErrorAt?: string | null;
  mediaUrls?: string[];
  mediaAltTexts?: string[];
  tweetMedia?: Array<{
    tweetIndex: number;
    mediaUrls: string[];
    mediaAltTexts?: string[];
  }>;
  replySettings?: SiteSocialReplySettings;
  communityId?: string | null;
  scheduledFor?: string | null;
  publishUncertain?: boolean;
  publishedTweetIds?: string[];
  createdAt: string;
  updatedAt: string;
  publishedAt: string | null;
  publishedUrl: string | null;
  createdBy: 'mika' | 'user';
};

export type SiteSocialPayload = {
  x: {
    connected: boolean;
    handle: string;
    name: string;
    verified?: boolean;
    avatarUrl?: string;
    maxCharsPerPost?: number;
    mediaWriteGranted?: boolean;
    grantedScopes?: string[];
    connectedAt: string;
  } | null;
  xOAuthAvailable?: boolean;
  posts: SiteSocialPost[];
};

export type TelegramBotPublic = {
  id: number;
  site_id: number;
  org_id: string;
  bot_uid: string;
  bot_username: string | null;
  ingest_mode: 'webhook' | 'polling';
  allowed_chat_ids: number[];
  admin_tg_user_ids: number[];
  forbidden_terms: string[];
  debounce_secs: number;
  max_hold_secs: number;
  can_read_all_group_messages: boolean;
  last_update_id: number;
  status: 'paused' | 'active' | 'error';
  last_error: string | null;
  webhook_path: string;
  has_token: boolean;
  created_at: string;
  updated_at: string;
};

export type TelegramBotPermissionsPayload = {
  bot_id: number;
  bot_uid: string;
  bot_username: string | null;
  all_ok: boolean;
  chats: Array<{
    chat_id: number;
    status: string | null;
    can_delete_messages: boolean;
    can_restrict_members: boolean;
    ok: boolean;
    error: string | null;
  }>;
};

export type TelegramModerationActionRecord = {
  id: number;
  org_id: string;
  site_id: number;
  bot_id: number | null;
  chat_id: number;
  tg_user_id: number;
  tg_username: string | null;
  thread_id: number | null;
  kind: string;
  action: string;
  status: string;
  deleted_message_ids: number[];
  notice_message_id: number | null;
  notice_delete_after: string | null;
  notice_deleted_at: string | null;
  decision_intent: string | null;
  decision_confidence: number | null;
  reason: string | null;
  actor_email: string | null;
  reverted_at: string | null;
  reverted_by_email: string | null;
  created_at: string;
};

export type TelegramModerationOverrideRecord = {
  id: number;
  org_id: string;
  site_id: number;
  tg_user_id: number;
  tg_username: string | null;
  override: 'trusted' | 'blocked';
  reason: string | null;
  created_by_email: string | null;
  created_at: string;
  updated_at: string;
};

export type TelegramModerationActionsPayload = {
  actions: TelegramModerationActionRecord[];
  overrides: TelegramModerationOverrideRecord[];
};

export const siteTelegramBotsQueryOptions = (workspaceId: string, siteId: number) =>
  queryOptions({
    queryKey: ['workspace', workspaceId, 'site', siteId, 'telegram', 'bots'] as const,
    queryFn: ({ signal }) =>
      apiFetch<{ bots: TelegramBotPublic[] }>(`/api/sites/${siteId}/telegram/bots`, { signal }),
    staleTime: 10_000,
  });

export const siteTelegramModerationQueryOptions = (
  workspaceId: string,
  siteId: number,
  limit = 100,
) =>
  queryOptions({
    queryKey: ['workspace', workspaceId, 'site', siteId, 'telegram', 'moderation', limit] as const,
    queryFn: ({ signal }) =>
      apiFetch<TelegramModerationActionsPayload>(
        `/api/sites/${siteId}/telegram/moderation/actions?limit=${limit}`,
        { signal },
      ),
    staleTime: 10_000,
  });

export type DiscordBotPublic = {
  id: number;
  site_id: number;
  org_id: string;
  bot_uid: string;
  application_id: string | null;
  bot_username: string | null;
  guild_id: string;
  ticket_category_ids: string[];
  forum_channel_ids: string[];
  public_channel_ids: string[];
  guard_only_channel_ids: string[];
  ticket_panel_channel_id: string | null;
  staff_role_ids: string[];
  trusted_role_ids: string[];
  admin_discord_user_ids: string[];
  forbidden_terms: string[];
  auto_thread_on_reply: boolean;
  debounce_secs: number;
  max_hold_secs: number;
  status: 'paused' | 'active' | 'error';
  last_error: string | null;
  has_token: boolean;
  created_at: string;
  updated_at: string;
};

export type DiscordGuildChannelsPayload = {
  bot_id: number;
  guild_id: string;
  channels: Array<{
    id: string;
    name: string | null;
    type: number;
    parent_id: string | null;
    position: number;
  }>;
  roles: Array<{
    id: string;
    name: string;
    permissions: string;
    position: number;
    managed: boolean;
  }>;
};

export type DiscordBotPermissionsPayload = {
  bot_id: number;
  bot_uid: string;
  bot_username: string | null;
  guild_id: string;
  all_ok: boolean;
  has_administrator: boolean;
  channels: Array<{
    channel_id: string;
    name: string | null;
    type: number | null;
    role: string;
    ok: boolean;
    permissions_bitfield: string | null;
    has_administrator: boolean;
    missing_required: string[];
    optional_present: string[];
    error: string | null;
  }>;
};

export type DiscordModerationActionRecord = {
  id: number;
  org_id: string;
  site_id: number;
  bot_id: number | null;
  guild_id: string;
  channel_id: string;
  thread_id_external: string | null;
  discord_user_id: string;
  discord_username: string | null;
  inbox_thread_id: number | null;
  kind: string;
  action: string;
  status: string;
  deleted_message_ids: string[];
  notice_channel_id: string | null;
  notice_message_id: string | null;
  notice_delete_after: string | null;
  notice_deleted_at: string | null;
  decision_intent: string | null;
  decision_confidence: number | null;
  reason: string | null;
  actor_email: string | null;
  reverted_at: string | null;
  reverted_by_email: string | null;
  created_at: string;
};

export type DiscordModerationOverrideRecord = {
  id: number;
  org_id: string;
  site_id: number;
  discord_user_id: string;
  discord_username: string | null;
  override: 'trusted' | 'blocked';
  reason: string | null;
  created_by_email: string | null;
  created_at: string;
  updated_at: string;
};

export type DiscordModerationActionsPayload = {
  actions: DiscordModerationActionRecord[];
  overrides: DiscordModerationOverrideRecord[];
};

export const siteDiscordBotsQueryOptions = (workspaceId: string, siteId: number) =>
  queryOptions({
    queryKey: ['workspace', workspaceId, 'site', siteId, 'discord', 'bots'] as const,
    queryFn: ({ signal }) =>
      apiFetch<{ bots: DiscordBotPublic[] }>(`/api/sites/${siteId}/discord/bots`, { signal }),
    staleTime: 10_000,
  });

export type WebWidgetAdminConfig = {
  configured: boolean;
  id: number | null;
  siteId: number;
  publicKey: string | null;
  enabled: boolean;
  allowedOrigins: string[];
  resolvedOrigins: string[];
  theme: {
    accentColor?: string;
    appearance?: 'auto' | 'light' | 'dark';
    position?: 'bottom-right' | 'bottom-left';
    title?: string | null;
    greeting?: string | null;
    hideBranding?: boolean;
  };
  requireVerifiedIdentity?: boolean;
  maxAttachmentBytes: number;
  secretVersion: number;
  prevSecretExpiresAt: string | null;
  embedSnippet: string | null;
  updatedAt: string | null;
};

export const siteWebWidgetQueryOptions = (workspaceId: string, siteId: number) =>
  queryOptions({
    queryKey: ['workspace', workspaceId, 'site', siteId, 'web-widget'] as const,
    queryFn: ({ signal }) =>
      apiFetch<{ widget: WebWidgetAdminConfig }>(`/api/sites/${siteId}/widget`, { signal }),
    staleTime: 10_000,
  });

export const siteDiscordModerationQueryOptions = (
  workspaceId: string,
  siteId: number,
  limit = 100,
) =>
  queryOptions({
    queryKey: ['workspace', workspaceId, 'site', siteId, 'discord', 'moderation', limit] as const,
    queryFn: ({ signal }) =>
      apiFetch<DiscordModerationActionsPayload>(
        `/api/sites/${siteId}/discord/moderation/actions?limit=${limit}`,
        { signal },
      ),
    staleTime: 10_000,
  });

export const siteSocialQueryOptions = (workspaceId: string, siteId: number) =>
  queryOptions({
    queryKey: ['workspace', workspaceId, 'site', siteId, 'social'] as const,
    queryFn: ({ signal }) => apiFetch<SiteSocialPayload>(`/api/sites/${siteId}/social`, { signal }),
    staleTime: 10_000,
  });

export type AgentRuntimeDispatchPolicy = 'private' | 'specific_members' | 'workspace';

export type WorkspaceAgentOverviewRuntime = {
  id: number;
  runtimeUid: string;
  machineName: string;
  status: 'online' | 'offline';
  online: boolean;
  capabilities: string[];
  boundDomains?: string[];
  driver?: AgentDriver | null;
  lastHeartbeatAt: string;
  jobsLast24h: number;
  activeJobs: number;
  ownerUserId?: string | null;
  ownerName?: string | null;
  ownerEmail?: string | null;
  dispatchPolicy?: AgentRuntimeDispatchPolicy;
  allowedDispatcherUserIds?: string[];
  siteIds?: number[];
  canEditPolicy?: boolean;
  canDowngradePolicy?: boolean;
  canDispatch?: boolean;
};

export type WorkspaceAgentOverviewMember = {
  userId: string;
  name: string | null;
  email: string;
  role: string;
};

export type RuntimePolicyPatchPayload = {
  dispatch_policy: AgentRuntimeDispatchPolicy;
  allowed_dispatcher_user_ids?: string[];
  preview?: boolean;
};

export type RuntimePolicyPatchResponse = {
  preview: boolean;
  affected_jobs_count: number;
  affected_issue_ids: number[];
  runtime: WorkspaceAgentOverviewRuntime;
};

export type WorkspaceAgentOverviewProduct = {
  siteId: number;
  name: string;
  domain: string;
  autoDraftEnabled: boolean;
  factsCount: number;
  policyCardsCount: number;
  factsStaleCount: number;
  factsLastSyncedAt: string | null;
};

export type WorkspaceAgentOverviewJob = {
  jobUid: string;
  siteId: number;
  siteName: string;
  siteDomain: string;
  threadId: number | null;
  threadSubject: string | null;
  threadChannel: string | null;
  issueId?: number | null;
  issueTitle?: string | null;
  kind: 'draft_reply' | 'fix_issue' | string;
  status: 'queued' | 'claimed' | 'running' | 'completed' | 'failed' | 'canceled';
  runtimeMachineName: string | null;
  resultDraftId: number | null;
  resultPrUrl?: string | null;
  resultSummary?: string | null;
  errorMessage: string | null;
  logTail: string | null;
  createdAt: string;
  updatedAt: string;
};

export type WorkspaceAgentOverview = {
  runtimes: WorkspaceAgentOverviewRuntime[];
  products: WorkspaceAgentOverviewProduct[];
  jobs: WorkspaceAgentOverviewJob[];
  members?: WorkspaceAgentOverviewMember[];
};

export const workspaceAgentOverviewQueryOptions = (workspaceId: string, limit = 20) =>
  queryOptions({
    queryKey: ['workspace', workspaceId, 'agent-overview', limit] as const,
    queryFn: ({ signal }) =>
      apiFetch<WorkspaceAgentOverview>(`/api/agent/overview?limit=${limit}`, { signal }),
    staleTime: 10_000,
  });

export type ToolBillingMode =
  | 'byok'
  | 'complimentary'
  | 'included_quota'
  | 'credit_charged'
  | 'cache_hit';

export type ToolUsageStatus = 'reserved' | 'succeeded' | 'failed' | 'refunded';

export type WorkspaceToolUsageSummary = {
  total_calls: number;
  succeeded_calls: number;
  cache_hits: number;
  failed_calls: number;
  refunded_calls: number;
  total_raw_cost_micros: number;
  total_billed_cents: number;
  by_tool: Array<{
    tool_name: string;
    calls: number;
    cache_hits: number;
    raw_cost_micros: number;
    billed_cents: number;
  }>;
  by_billing_mode: Array<{
    billing_mode: ToolBillingMode;
    calls: number;
    raw_cost_micros: number;
    billed_cents: number;
  }>;
};

export type WorkspaceToolUsageEntry = {
  usage_uid: string;
  site_id: number | null;
  site_domain: string | null;
  actor_type: 'human' | 'api_token' | 'system';
  tool_name: string;
  provider: string;
  billing_mode: ToolBillingMode;
  cache_hit: boolean;
  raw_cost_micros: number;
  billed_cents: number;
  status: ToolUsageStatus;
  created_at: string;
  completed_at: string | null;
};

export type WorkspaceToolUsagePayload = {
  days: number;
  since: string;
  summary: WorkspaceToolUsageSummary;
  entries: WorkspaceToolUsageEntry[];
};

export const workspaceToolUsageQueryOptions = (workspaceId: string, days = 30) =>
  queryOptions({
    queryKey: ['workspace', workspaceId, 'tools-usage', days] as const,
    queryFn: ({ signal }) =>
      apiFetch<WorkspaceToolUsagePayload>(`/api/workspace/tools/usage?days=${days}`, { signal }),
    staleTime: 30_000,
  });

export type OpsIssueKind =
  | 'revenue_anomaly'
  | 'gsc_drop'
  | 'url_probe'
  | 'fact_sheet_stale'
  | 'integration_health'
  | 'support_pattern'
  | 'authority_broken_backlink'
  | 'manual';

export type OpsIssueSeverity = 'critical' | 'warning' | 'info';

export type OpsIssueStatus = 'open' | 'in_progress' | 'verifying' | 'resolved' | 'dismissed';

export type OpsIssueVerificationMode = 'instant_probe' | 'metric_window_7d' | 'manual';

export type OpsIssueClaimedByType = 'human' | 'agent_cli' | 'agent_runtime';

export type OpsIssueVerificationResultJson = {
  passed: boolean | null;
  checked_at: string;
  pending_window?: boolean;
  verify_after?: string | null;
  detail: string;
  probe?: Record<string, unknown>;
};

export type OpsIssuePlaybook = {
  summary: string;
  steps: string[];
  recommended_commands: string[];
  verification_hint: string;
};

export type OpsIssueDto = {
  id: number;
  issue_uid: string;
  site_id: number;
  site_name: string;
  site_domain: string;
  site_logo_url: string | null;
  kind: OpsIssueKind;
  severity: OpsIssueSeverity;
  status: OpsIssueStatus;
  fingerprint: string;
  title: string;
  summary: string;
  evidence_json: Record<string, unknown>;
  verification_mode: OpsIssueVerificationMode;
  verification_result_json: OpsIssueVerificationResultJson | null;
  claimed_by_type: OpsIssueClaimedByType | null;
  claimed_by_label: string | null;
  claimed_at: string | null;
  pr_url: string | null;
  resolution_note: string | null;
  verifying_since: string | null;
  verify_after: string | null;
  snoozed_until: string | null;
  first_seen_at: string;
  last_seen_at: string;
  resolved_at: string | null;
  created_at: string;
  updated_at: string;
  handoff_prompt: string;
  playbook: OpsIssuePlaybook | null;
};

export type IssueAgentJobDto = {
  id: number;
  job_uid: string;
  kind: 'draft_reply' | 'fix_issue';
  status: 'queued' | 'claimed' | 'running' | 'completed' | 'failed' | 'canceled';
  runtime_id: number | null;
  runtime_name: string | null;
  driver: AgentDriver | null;
  log_tail: string | null;
  result_pr_url: string | null;
  result_summary: string | null;
  error_message: string | null;
  created_at: string;
  updated_at: string;
};

export type EligibleAgentRuntimeDto = {
  id: number;
  runtime_uid: string;
  machine_name: string;
  driver: AgentDriver | null;
  bound_domains: string[];
  capabilities: string[];
  last_heartbeat_at: string;
  owner_user_id?: string | null;
  owner_name?: string | null;
  owner_email?: string | null;
  dispatch_policy?: AgentRuntimeDispatchPolicy;
};

export type BlockedAgentRuntimeDeniedCode =
  | 'runtime_owner_required'
  | 'runtime_private'
  | 'runtime_member_not_allowed'
  | 'org_membership_required';

export type BlockedAgentRuntimeDto = {
  id: number;
  runtime_uid: string;
  machine_name: string;
  owner_user_id: string | null;
  owner_name: string | null;
  owner_email: string | null;
  dispatch_policy: AgentRuntimeDispatchPolicy;
  denied_code: BlockedAgentRuntimeDeniedCode;
  denied_reason: string;
};

export type OpsIssuesCounts = {
  attention: number;
  in_progress: number;
  verifying: number;
  resolved: number;
};

export type OpsIssuesPayload = {
  issues: OpsIssueDto[];
  counts: OpsIssuesCounts;
};

export type OpsIssueDetailPayload = {
  issue: OpsIssueDto;
  handoff_prompt: string;
  active_job: IssueAgentJobDto | null;
  recent_jobs: IssueAgentJobDto[];
  eligible_runtimes: EligibleAgentRuntimeDto[];
  blocked_runtimes?: BlockedAgentRuntimeDto[];
};

export type OpsIssuesFilters = {
  status?:
    | 'attention'
    | 'open'
    | 'in_progress'
    | 'verifying'
    | 'resolved'
    | 'dismissed'
    | 'active'
    | 'all';
  site?: number | string;
  kind?: OpsIssueKind;
  severity?: OpsIssueSeverity;
  limit?: number;
};

export type PortfolioOverviewSummary = {
  total_products: number;
  net_revenue_30d_cents: number;
  gross_revenue_30d_cents: number;
  mrr_cents: number;
  charge_count_30d: number;
  unread_threads: number;
  open_threads: number;
  pending_approvals_count: number;
  open_issues_count: number;
  critical_issues_count: number;
  in_progress_issues_count: number;
  verifying_issues_count: number;
  online_runtimes: number;
  total_runtimes: number;
};

export type PortfolioProductPulse = {
  id: number;
  name: string;
  domain: string;
  logo_url: string | null;
  net_revenue_30d_cents: number;
  gross_revenue_30d_cents: number;
  mrr_cents: number;
  charge_count_30d: number;
  has_payments: boolean;
  visitors_7d: number;
  pageviews_7d: number;
  gsc_clicks_30d: number;
  gsc_impressions_30d: number;
  has_tracker: boolean;
  has_gsc: boolean;
  open_threads: number;
  unread_threads: number;
  pending_approvals: number;
  open_issues_count: number;
  critical_issues_count: number;
  warning_issues_count: number;
  oauth_health: 'ok' | 'error' | 'unconfigured';
  email_health: 'ok' | 'error' | 'unconfigured';
  telegram_health: 'ok' | 'error' | 'paused' | 'unconfigured';
  daemon_health: 'online' | 'offline' | 'unconfigured';
  fact_sheet_health: 'ok' | 'stale' | 'empty';
  setup_completed: number;
  setup_total: number;
  auto_draft_enabled: boolean;
};

export type PortfolioPendingApproval = {
  draft_id: number;
  thread_id: number;
  site_id: number;
  site_name: string;
  site_domain: string;
  site_logo_url: string | null;
  channel: 'email' | 'telegram';
  visibility: 'private' | 'public_group';
  subject: string | null;
  customer_label: string;
  customer_email: string | null;
  draft_preview: string;
  draft_body: string;
  investigation_summary: string | null;
  latest_inbound_text: string | null;
  draft_source: string;
  safety_flags: string[];
  created_at: string;
};

export type PortfolioOverviewPayload = {
  summary: PortfolioOverviewSummary;
  products: PortfolioProductPulse[];
  pending_approvals: PortfolioPendingApproval[];
};

export const workspacePortfolioOverviewQueryOptions = (workspaceId: string) =>
  queryOptions({
    queryKey: ['workspace', workspaceId, 'portfolio-overview'] as const,
    queryFn: ({ signal }) =>
      apiFetch<PortfolioOverviewPayload>('/api/workspace/portfolio-overview', { signal }),
    staleTime: 15_000,
  });

export function workspaceIssuesUrl(filters: OpsIssuesFilters = {}): string {
  const params = new URLSearchParams();
  if (filters.status) params.set('status', filters.status);
  if (filters.site !== undefined && filters.site !== '') params.set('site', String(filters.site));
  if (filters.kind) params.set('kind', filters.kind);
  if (filters.severity) params.set('severity', filters.severity);
  if (filters.limit !== undefined && filters.limit > 0) params.set('limit', String(filters.limit));
  const qs = params.toString();
  return qs ? `/api/workspace/issues?${qs}` : '/api/workspace/issues';
}

export const workspaceIssuesQueryOptions = (workspaceId: string, filters: OpsIssuesFilters = {}) =>
  queryOptions({
    queryKey: ['workspace', workspaceId, 'issues', filters] as const,
    queryFn: ({ signal }) => apiFetch<OpsIssuesPayload>(workspaceIssuesUrl(filters), { signal }),
    staleTime: 15_000,
  });

export const workspaceIssueDetailQueryOptions = (workspaceId: string, issueId: number | string) =>
  queryOptions({
    queryKey: ['workspace', workspaceId, 'issue', issueId] as const,
    queryFn: ({ signal }) =>
      apiFetch<OpsIssueDetailPayload>(
        `/api/workspace/issues/${encodeURIComponent(String(issueId))}`,
        { signal },
      ),
    staleTime: 15_000,
  });

export async function activeWorkspaceId(queryClient: QueryClient): Promise<string | null> {
  const session = await queryClient.ensureQueryData(sessionQueryOptions());
  if (!session?.user) return null;
  const workspace = await queryClient.ensureQueryData(workspaceQueryOptions());
  return workspace.status === 'ready' ? workspace.workspace.id : null;
}
