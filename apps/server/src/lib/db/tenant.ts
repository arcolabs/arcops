// src/lib/db/tenant.ts
//
// TenantDB — the ONLY runtime entry point to tenant tables (P1 design §6.2).
// Every query is org-scoped at the source: handlers resolve a TenantDB from
// the request and call repository verbs; they never import the raw db client
// (enforced by ESLint no-restricted-imports — this file is the sole
// runtime exemption, see eslint.config.mjs).
//
// Fail-closed throughout:
//   * No org context        -> 401 tenant_unbound (never "show everything").
//   * Cross-org site access -> 404 (existence is not leaked).
//   * org_id on writes      -> stamped from the request context, never taken
//                              from caller input (§6.2.2).
//
// Org resolution (S7 seam): auth wrappers pin the resolved org on `req.org`
// for Better Auth sessions, BA api keys (org = apiKey.referenceId), and ts_
// tokens (org = legacy_token_org, resolved fail-closed in resolveApiKey).
// The legacy lookup below remains only for callers that have not yet crossed
// one of those wrappers. Exactly one row or the request is rejected; repository
// verbs are unaware of `req.org`, and only the resolver reads it.
//
// Facade: the class body is split into per-domain modules under lib/db/
// (sites, inbox, platform-billing, growth-ledger, growth-signals,
// organic-work, employee-threads, seo-onboarding, site-move,
// events-webhooks). Every public method below keeps its exact name,
// signature, and behavior as a one-line delegation; shared helpers
// live in lib/db/internal.ts.

import { db } from '@/db/client';
import { computeApprovalMetrics } from '@/lib/approval-telemetry';
import { sql, type SQL } from 'drizzle-orm';
import { jsonError } from '@/lib/api-error';
import { TenantError, translateSchemaDrift, type TenantScope } from './internal';
import * as sites_domain from './sites';
import * as inbox_domain from './inbox';
import * as platform_billing_domain from './platform-billing';
import * as growth_ledger_domain from './growth-ledger';
import * as growth_signals_domain from './growth-signals';
import * as attention_records_domain from './attention-records';
import * as audit_events_domain from './audit-events';
import * as site_access_domain from '@/lib/site-access';
import * as site_authority_domain from './site-authority';
import type { AuthoritySnapshotInput } from './site-authority';
import * as site_move_domain from './site-move';
import * as workspace_features_domain from './workspace-features';
import { featureGrantKeys, type FeatureKey } from '@/lib/features/contracts';
import * as events_webhooks_domain from './events-webhooks';
import * as source_mapping_domain from './source-mapping';
import * as site_learned_rules_domain from './site-learned-rules';
import * as site_social_domain from './site-social';
import {
  mintTelegramLinkToken as mintTelegramLinkTokenImpl,
  type MintTelegramLinkTokenInput,
} from '@/lib/telegram/customer-links';
import * as site_share_links_domain from './site-share-links';
import * as site_seo_audit_domain from './site-seo-audit';
import * as site_payments_domain from './site-payments';
import * as server_events_domain from './server-events';
import * as ops_issues_domain from './ops-issues';
import * as portfolio_overview_domain from './portfolio-overview';
import type { NormalizedPaymentEvent, PaymentProviderName } from '@/lib/payments/contracts';
import type { NormalizedServerEvent } from '@/lib/server-events/contracts';
import { sites } from '@/db/schema';
import type { IdentityUpsertInput } from '@/lib/growth/contracts';
import type { ReleaseContractInput, SiteGitSourceInput } from '@/lib/source-mapping';
import { and, or } from 'drizzle-orm';
import type { GrowthReplayKey } from './growth-ledger';
import type {
  PlatformBillingEntitlementRow,
  PlatformAccessGrantRow,
  PlatformCheckoutProvider,
  PlatformSubscriptionPersistenceInput,
} from './platform-billing';

export { TenantError };
export { SITE_MOVE_COMPOSITE_CONSTRAINTS } from './site-move';
export type { GrowthReplayKey };
export type {
  PlatformBillingEntitlementRow,
  PlatformAccessGrantRow,
  PlatformCheckoutProvider,
  PlatformSubscriptionPersistenceInput,
};

// Request shape the shim handlers carry. `user.userId` is the legacy users.id
// (int) when one exists; `org` is the auth layer's pre-resolved org context.
interface AuthedRequest {
  user?: { userId?: number | null } | null;
  org?: OrgContext | null;
}

// Org context pinned by the auth layer. Carries the optional BA-key single-site
// or multi-site constraint.
export interface OrgContext {
  orgId: string;
  siteConstraint: number | null;
  siteConstraints?: number[] | null;
  source: 'ts-token' | 'ba-key' | 'session';
}

// §1.2.3 explicit ts_ token-actor -> org binding. The compat layer accepts
// exactly one row per token_user_id; zero/multiple rows are both fail-closed
// (null). Schema-drift (legacy_token_org absent pre-0021) throws the structured
// 503 via translateSchemaDrift. Shared by the S7 dual-read resolver
// (src/lib/resolve-api-key.ts) and the browser path here, so the lookup lives
// in one place.
export async function legacyTokenOrgId(legacyUserId: number): Promise<string | null> {
  try {
    const rows = (await db.execute(sql`
      SELECT org_id FROM legacy_token_org WHERE token_user_id = ${legacyUserId}
    `)) as { org_id: string }[];
    if (rows.length !== 1) return null;
    return rows[0].org_id;
  } catch (err: any) {
    translateSchemaDrift(err);
  }
}

async function resolveOrgId(req: AuthedRequest): Promise<string> {
  // Authenticated session and API-key paths pin the org on req.org.
  if (req.org?.orgId) return req.org.orgId;
  const legacyUserId = req.user?.userId;
  if (legacyUserId == null) {
    throw new TenantError(401, 'unauthenticated', 'No authenticated user on request.');
  }
  const orgId = await legacyTokenOrgId(legacyUserId);
  if (!orgId) {
    // §1.2.3: zero or multiple bindings are both fail-closed. Multiple is
    // impossible under the PK but checked anyway - never guess.
    throw new TenantError(
      401,
      'tenant_unbound',
      'Actor has no (exactly-one) org binding; refusing tenant-scoped access.',
    );
  }
  return orgId;
}

export class TenantDB {
  // Scope handed to the domain modules: exactly what methods used to
  // read via `this`. Built once; the helpers stay methods on this class
  // because tenant.ts is the sole module allowed to touch the raw client.
  private readonly scope: TenantScope;

  private constructor(public readonly orgId: string) {
    if (!orgId) throw new TenantError(500, 'tenant_context_missing', 'TenantDB requires orgId.');
    this.scope = {
      orgId,
      self: this,
      db,
      exec: <T = any>(query: SQL): Promise<T[]> => this.exec<T>(query),
      lockSiteInOrg: (tx: any, siteId: number): Promise<void> => this.lockSiteInOrg(tx, siteId),
      assertSiteInOrg: (siteId: number): Promise<void> => this.assertSiteInOrg(siteId),
    };
  }

  async listSiteLearnedRules(siteId: number) {
    return site_learned_rules_domain.listSiteLearnedRules(this.scope, siteId);
  }

  async createSiteLearnedRule(siteId: number, text: string, createdBy: string) {
    return site_learned_rules_domain.createSiteLearnedRule(this.scope, siteId, text, createdBy);
  }

  async deleteSiteLearnedRule(siteId: number, uid: string) {
    return site_learned_rules_domain.deleteSiteLearnedRule(this.scope, siteId, uid);
  }

  async listSiteShareLinks(siteId: number) {
    return site_share_links_domain.listSiteShareLinks(this.scope, siteId);
  }

  async createSiteShareLink(
    siteId: number,
    input: {
      label?: string | undefined;
      sections?: site_share_links_domain.ShareableAnalyticsSection[] | undefined;
      siteIds?: number[] | undefined;
      maskEmails?: boolean | undefined;
      defaultRange?: site_share_links_domain.SiteShareLinkRange | undefined;
      expiresAt?: string | null | undefined;
    },
  ) {
    return site_share_links_domain.createSiteShareLink(this.scope, siteId, input);
  }

  async updateSiteShareLink(
    siteId: number,
    input: {
      uid: string;
      label?: string | undefined;
      sections?: site_share_links_domain.ShareableAnalyticsSection[] | undefined;
      siteIds?: number[] | undefined;
      maskEmails?: boolean | undefined;
      defaultRange?: site_share_links_domain.SiteShareLinkRange | undefined;
      expiresAt?: string | null | undefined;
    },
  ) {
    return site_share_links_domain.updateSiteShareLink(this.scope, siteId, input);
  }

  async revokeSiteShareLink(siteId: number, uid: string) {
    return site_share_links_domain.revokeSiteShareLink(this.scope, siteId, uid);
  }

  seoAudit(siteId: number) {
    return {
      get: () => site_seo_audit_domain.getSiteSeoAuditSnapshot(this.scope, siteId),
      save: (snapshot: site_seo_audit_domain.SiteSeoAuditSnapshot) =>
        site_seo_audit_domain.upsertSiteSeoAuditSnapshot(this.scope, siteId, snapshot),
    };
  }

  async getSiteSocialState(siteId: number) {
    return site_social_domain.getSiteSocialState(this.scope, siteId);
  }

  async connectSiteSocialX(siteId: number, input?: { accessToken?: string | undefined }) {
    return site_social_domain.connectSiteSocialX(this.scope, siteId, input);
  }

  async startSiteSocialXOAuth(siteId: number, input: { redirectUri: string }) {
    return site_social_domain.startSiteSocialXOAuth(this.scope, siteId, input);
  }

  async completeSiteSocialXOAuth(siteId: number, input: { code: string; state: string }) {
    return site_social_domain.completeSiteSocialXOAuth(this.scope, siteId, input);
  }

  async disconnectSiteSocialX(siteId: number) {
    return site_social_domain.disconnectSiteSocialX(this.scope, siteId);
  }

  async createSiteSocialDraft(
    siteId: number,
    input: {
      tweets: string[];
      mediaUrls?: string[] | undefined;
      mediaAltTexts?: string[] | undefined;
      tweetMedia?: site_social_domain.SiteSocialTweetMediaItem[] | undefined;
      platform?: 'x' | 'youtube' | undefined;
      createdBy?: 'mika' | 'user' | undefined;
      replySettings?: site_social_domain.SiteSocialReplySettings | undefined;
      communityId?: string | null | undefined;
      scheduledFor?: string | null | undefined;
      kind?: site_social_domain.SiteSocialPostKind | undefined;
      article?: site_social_domain.SiteSocialArticle | undefined;
      quoteTweetId?: string | null | undefined;
      campaignSlug?: string | null | undefined;
      autoPlug?: site_social_domain.SiteSocialAutoPlugInput | null | undefined;
    },
  ) {
    return site_social_domain.createSiteSocialDraft(this.scope, siteId, input);
  }

  async updateSiteSocialDraft(
    siteId: number,
    postUid: string,
    tweets: string[],
    options?: {
      mediaUrls?: string[] | undefined;
      mediaAltTexts?: string[] | undefined;
      tweetMedia?: site_social_domain.SiteSocialTweetMediaItem[] | undefined;
      replySettings?: site_social_domain.SiteSocialReplySettings | undefined;
      communityId?: string | null | undefined;
      scheduledFor?: string | null | undefined;
      kind?: site_social_domain.SiteSocialPostKind | undefined;
      article?: site_social_domain.SiteSocialArticle | undefined;
      quoteTweetId?: string | null | undefined;
      campaignSlug?: string | null | undefined;
      autoPlug?: site_social_domain.SiteSocialAutoPlugInput | null | undefined;
      callerCanSend?: boolean | undefined;
      expectedUpdatedAt?: string | undefined;
    },
  ) {
    return site_social_domain.updateSiteSocialDraft(this.scope, siteId, postUid, tweets, options);
  }

  async publishSiteSocialPost(
    siteId: number,
    postUid: string,
    deps?: site_social_domain.SocialPublishDeps,
  ) {
    return site_social_domain.publishSiteSocialPost(this.scope, siteId, postUid, deps);
  }

  async markSiteSocialPostPublished(
    siteId: number,
    postUid: string,
    input: { publishedUrl: string; callerCanSend?: boolean | undefined },
  ) {
    return site_social_domain.markSiteSocialPostPublished(this.scope, siteId, postUid, input);
  }

  async syncSiteSocialMetrics(
    siteId: number,
    opts?: {
      maxAgeDays?: number | undefined;
      concurrency?: number | undefined;
      nowMs?: number | undefined;
      fetchImpl?: typeof fetch | undefined;
    },
  ) {
    return site_social_domain.syncSiteSocialMetrics(this.scope, siteId, opts);
  }

  async deleteSiteSocialPost(
    siteId: number,
    postUid: string,
    options?: { draftsOnly?: boolean | undefined },
  ) {
    return site_social_domain.deleteSiteSocialPost(this.scope, siteId, postUid, options);
  }

  async getSitePaymentsState(siteId: number, baseUrl: string) {
    return site_payments_domain.getSitePaymentsState(this.scope, siteId, baseUrl);
  }

  async provisionSitePaymentsSecret(
    siteId: number,
    input: { provider?: PaymentProviderName; customSecret?: string; baseUrl: string },
  ) {
    return site_payments_domain.provisionSitePaymentsSecret(this.scope, siteId, input);
  }

  async disableSitePayments(siteId: number, baseUrl: string) {
    return site_payments_domain.disableSitePayments(this.scope, siteId, baseUrl);
  }

  async ingestSitePayments(siteId: number, events: NormalizedPaymentEvent[]) {
    return site_payments_domain.ingestSitePayments(this.scope, siteId, events);
  }

  async mintTelegramLinkToken(siteId: number, input: Omit<MintTelegramLinkTokenInput, 'siteId'>) {
    await this.scope.assertSiteInOrg(siteId);
    return mintTelegramLinkTokenImpl(db, { siteId, ...input });
  }

  async ingestServerEvents(
    siteId: number,
    events: NormalizedServerEvent[],
    opts: { apiKeyId: string | null },
  ) {
    return server_events_domain.ingestServerEvents(this.scope, siteId, events, opts);
  }

  static forOrg(orgId: string): TenantDB {
    return new TenantDB(orgId);
  }

  static async forRequest(req: AuthedRequest): Promise<TenantDB> {
    return new TenantDB(await resolveOrgId(req));
  }

  // Signed Arcops billing webhooks arrive before tenant identity can be
  // trusted. These narrowly-scoped static verbs are the only platform-wide
  // billing ledger access; subscription metadata must resolve to a TenantDB
  // before any Product entitlement is mutated.
  static async reservePlatformBillingEvent(input: {
    stripeEventId: string;
    eventType: string;
    eventCreatedAt: Date;
    livemode: boolean;
    payload: unknown;
  }): Promise<{
    status: 'processing' | 'processed' | 'ignored' | 'rejected';
    duplicate: boolean;
  }> {
    return platform_billing_domain.reservePlatformBillingEvent(db, input);
  }

  static async finalizePlatformBillingEvent(
    stripeEventId: string,
    update: {
      status: 'processed' | 'ignored' | 'failed' | 'rejected';
      orgId?: string;
      siteId?: number;
      stripeSubscriptionId?: string;
      errorCode?: string;
    },
  ): Promise<void> {
    return platform_billing_domain.finalizePlatformBillingEvent(db, stripeEventId, update);
  }

  static async listPlatformSubscriptionIds(limit: number): Promise<string[]> {
    return platform_billing_domain.listPlatformSubscriptionIds(db, limit);
  }

  static async platformTrialEndReadState(
    siteId: number,
  ): Promise<platform_billing_domain.PlatformTrialEndReadState | null> {
    return platform_billing_domain.platformTrialEndReadState(db, siteId);
  }

  // Central executor: schema-drift errors become an explicit 503 instead of a
  // bare 500 (still fail-closed — never a silent wide-open read).
  private async exec<T = any>(query: SQL): Promise<T[]> {
    try {
      return (await db.execute(query)) as T[];
    } catch (err: any) {
      translateSchemaDrift(err);
    }
  }

  // ── sites (direct org_id filter, §6.2.1) ──────────────────────────────────

  async listSitesWithSignals(opts: { includeArchived: boolean }) {
    return sites_domain.listSitesWithSignals(this.scope, opts);
  }

  async siteWithSignals(siteId: number) {
    return sites_domain.siteWithSignals(this.scope, siteId);
  }

  async overviewSites() {
    return sites_domain.overviewSites(this.scope);
  }

  async inboxSummary() {
    return inbox_domain.inboxSummary(this.scope);
  }

  async inboxQueue(opts: {
    siteId?: number;
    siteIds?: number[];
    channel?: 'all' | 'email' | 'telegram' | 'discord' | 'web_widget';
    status?: 'open' | 'waiting' | 'snoozed' | 'closed' | 'spam' | 'all';
    unread?: boolean;
    search?: string;
    limit: number;
    cursor?: { lastMessageAt: Date; id: number };
  }) {
    return inbox_domain.inboxQueue(this.scope, opts);
  }

  async inboxThreadSiteId(threadId: number): Promise<number | null> {
    return inbox_domain.inboxThreadSiteId(this.scope, threadId);
  }

  async inboundMessageNotificationSource(messageId: number) {
    return inbox_domain.inboundMessageNotificationSource(this.scope, messageId);
  }

  // Write-side stamping: org_id comes from the request context, never from
  // caller input (§6.2.2). userId keeps the legacy owner column filled until
  // M9 retires it.
  async createSite(input: {
    domain: string;
    name: string;
    userId: number | null;
    maxProducts?: number;
    limitErrorMessage?: string;
  }) {
    return sites_domain.createSite(this.scope, input);
  }

  async upsertInspectedSiteProfile(
    siteId: number,
    productName: string,
    inspection: import('@/lib/site-inspector').InspectedSiteProfile,
  ): Promise<void> {
    return sites_domain.upsertInspectedSiteProfile(this.scope, siteId, productName, inspection);
  }

  // ── mcp_tool_calls (KEH-163 verb telemetry) ──────────────────────────────
  // One row per /api/mcp tools/call. org_id is stamped from the request
  // context (§6.2.2), never from caller input. Callers MUST treat this as
  // best-effort and swallow failures (the /api/mcp route catches + logs) — a
  // telemetry glitch or a pre-migration deploy window (42P01 here ->
  // translateSchemaDrift) must never break the tool call itself.
  async recordMcpToolCall(input: {
    apiKeyId: string | null;
    actor: string | null;
    tool: string;
    siteId: number | null;
  }): Promise<void> {
    return sites_domain.recordMcpToolCall(this.scope, input);
  }

  // ── single-site assertion (§6.2.2 core primitive) ─────────────────────────
  // The seam every single-site route (sites/$id/**) uses in the follow-up
  // slices: assert membership first, then `WHERE site_id = $siteId`.
  // Cross-org => 404, so existence is not leaked.
  async assertSiteInOrg(siteId: number): Promise<void> {
    const rows = await this.exec<{ org_id: string | null }>(
      sql`SELECT org_id FROM sites WHERE id = ${siteId} LIMIT 1`,
    );
    if (rows.length === 0 || rows[0].org_id !== this.orgId) {
      throw new TenantError(404, 'not_found', 'Site not found.');
    }
  }

  async readStageAutomationPolicy(siteId: number): Promise<unknown> {
    await this.assertSiteInOrg(siteId);
    const rows = await this.exec<{ stage_automation_json: unknown }>(sql`
      SELECT stage_automation_json
      FROM site_agent_policies
      WHERE site_id = ${siteId}
      LIMIT 1
    `);
    return rows[0]?.stage_automation_json;
  }

  // ── Arcops platform billing ─────────────────────────────────────────────

  async platformBillingEntitlement(siteId: number): Promise<PlatformBillingEntitlementRow | null> {
    return platform_billing_domain.platformBillingEntitlement(this.scope, siteId);
  }

  async platformActiveAccessGrant(
    siteId: number,
    now: Date = new Date(),
  ): Promise<PlatformAccessGrantRow | null> {
    return platform_billing_domain.platformActiveAccessGrant(this.scope, siteId, now);
  }

  async createPlatformCheckout(
    siteId: number,
    billingEmail: string,
    provider: PlatformCheckoutProvider,
  ): Promise<{ id: string; url: string; expiresAt: Date; reused: boolean }> {
    return platform_billing_domain.createPlatformCheckout(
      this.scope,
      siteId,
      billingEmail,
      provider,
    );
  }

  async platformBillingPortalContext(siteId: number): Promise<{
    customerId: string;
    subscriptionId: string | null;
    workspaceSlug: string;
  } | null> {
    return platform_billing_domain.platformBillingPortalContext(this.scope, siteId);
  }

  async persistPlatformSubscription(input: PlatformSubscriptionPersistenceInput) {
    return platform_billing_domain.persistPlatformSubscription(this.scope, input);
  }

  async platformPaymentFailedNotificationContext(siteId: number) {
    return platform_billing_domain.platformPaymentFailedNotificationContext(this.scope, siteId);
  }

  // ── Git-owned Site source mapping ────────────────────────────────────────

  async getSiteGitSource(siteId: number) {
    return source_mapping_domain.getSiteGitSource(this.scope, siteId);
  }

  // ── V1 §7/§9 (S15): paid-access state for the Site-facing surfaces ──────

  async readSiteAccessSurface(siteId: number) {
    return site_access_domain.readSiteAccessSurface(
      { execute: (query) => this.scope.exec(query) },
      siteId,
    );
  }

  async approvalMetrics(siteId: number, abandonAfterDays = 7) {
    return computeApprovalMetrics(this.scope, { orgId: this.orgId, siteId, abandonAfterDays });
  }

  async replaceSiteGitSource(siteId: number, input: SiteGitSourceInput) {
    return source_mapping_domain.replaceSiteGitSource(this.scope, siteId, input);
  }

  async archiveOrphanedSiteGitSource(siteId: number, reason: string) {
    return source_mapping_domain.archiveOrphanedSiteGitSource(this.scope, siteId, reason);
  }

  async setSiteGitReleaseContract(siteId: number, input: ReleaseContractInput) {
    return source_mapping_domain.setSiteGitReleaseContract(this.scope, siteId, input);
  }

  private async lockSiteInOrg(tx: any, siteId: number): Promise<void> {
    const rows = (await tx.execute(sql`
      SELECT id FROM sites
      WHERE id = ${siteId} AND org_id = ${this.orgId}
      FOR UPDATE
    `)) as Array<{ id: number }>;
    if (rows.length !== 1) {
      throw new TenantError(404, 'not_found', 'Site not found.');
    }
  }

  // ── PLG growth identity (P0 G1) ──────────────────────────────────────────

  async upsertGrowthIdentity(siteId: number, input: IdentityUpsertInput) {
    return growth_ledger_domain.upsertGrowthIdentity(this.scope, siteId, input);
  }

  async growthIdentityOverview(siteId: number) {
    return growth_ledger_domain.growthIdentityOverview(this.scope, siteId);
  }

  // ── Organic search opportunity → Work compatibility record ──────────────

  async listWorkspaceOrganicOpportunities(limit: number) {
    return growth_signals_domain.listWorkspaceOrganicOpportunities(this.scope, limit);
  }

  async listOrganicOpportunities(
    siteId: number,
    status: 'open' | 'selected' | 'dismissed' | 'resolved' | 'active' = 'active',
  ) {
    return growth_signals_domain.listOrganicOpportunities(this.scope, siteId, status);
  }

  // ── Durable attention/decision records (DELIVERABLE 1) ────────────────
  async listAttentionRecords(filter: attention_records_domain.ListAttentionRecordsFilter) {
    return attention_records_domain.listAttentionRecords(this.scope, filter);
  }

  async resolveAttentionRecord(input: {
    recordUid: string;
    resolution: string;
    resolvedBy: string;
    now?: Date;
  }) {
    return attention_records_domain.resolveAttentionRecord(this.scope, input);
  }

  // ── Append-only durable audit log (DELIVERABLE 2) ─────────────────────
  async listAuditEvents(filter: audit_events_domain.ListAuditEventsFilter) {
    return audit_events_domain.listAuditEvents(this.scope, filter);
  }

  async listAuditEventActions(filter: { siteId?: number } = {}) {
    return audit_events_domain.listAuditEventActions(this.scope, filter);
  }

  // ── org-level aggregates (§6.2.1: INNER JOIN sites with org constraint) ───
  // Each statement is self-sufficiently org-scoped — the JOIN carries the
  // tenant boundary, so a caller-supplied site-id list can never widen it.

  async sessionAggregates14d(siteIds: number[]) {
    return sites_domain.sessionAggregates14d(this.scope, siteIds);
  }

  // Range-bounded counterpart of sessionAggregates14d used by the evidence
  // overview product_usage block so additive totals share the per-day trend's
  // UTC calendar-day window. summary.ts / sites/index.ts keep the rolling-168h
  // helper above (they expose only distinct-count visitors).
  async sessionAggregatesByRange(
    siteIds: number[],
    range: { from: string; toExclusive: string; previousFrom: string; previousToExclusive: string },
  ) {
    return sites_domain.sessionAggregatesByRange(this.scope, siteIds, range);
  }

  /** Tier behind the live list: visitors in the last `hours`, one row each. */
  async recentVisitorsByWindow(siteId: number, hours: number) {
    return sites_domain.recentVisitorsByWindow(this.scope, siteId, hours);
  }

  async pageviews7dBySite(siteIds: number[]) {
    return sites_domain.pageviews7dBySite(this.scope, siteIds);
  }

  async conversionAggregates14d(siteIds: number[]) {
    return sites_domain.conversionAggregates14d(this.scope, siteIds);
  }

  async lastChargeBySite(siteIds: number[]) {
    return sites_domain.lastChargeBySite(this.scope, siteIds);
  }

  async visitorSparkline7d(siteIds: number[]) {
    return sites_domain.visitorSparkline7d(this.scope, siteIds);
  }

  // Range-bounded counterpart of visitorSparkline7d: buckets are restricted to
  // [range.from, range.toExclusive) so every returned date aligns 1:1 with a
  // utcCalendarWindow label (no orphan D-(N) bucket dropped by the label join).
  async visitorSparklineByRange(siteIds: number[], range: { from: string; toExclusive: string }) {
    return sites_domain.visitorSparklineByRange(this.scope, siteIds, range);
  }

  async gscEvidenceOverview30d(
    siteId: number,
    range: {
      from: string;
      toExclusive: string;
      previousFrom: string;
      previousToExclusive: string;
    },
  ) {
    return sites_domain.gscEvidenceOverview30d(this.scope, siteId, range);
  }

  async mrrBySite(siteIds: number[]) {
    return sites_domain.mrrBySite(this.scope, siteIds);
  }

  async mtdChargesBySite(siteIds: number[], from: string, to: string) {
    return sites_domain.mtdChargesBySite(this.scope, siteIds, from, to);
  }

  async mtdRefundsBySite(siteIds: number[], from: string, to: string) {
    return sites_domain.mtdRefundsBySite(this.scope, siteIds, from, to);
  }

  async churnBySite(siteIds: number[], from: string, to: string) {
    return sites_domain.churnBySite(this.scope, siteIds, from, to);
  }

  async unclassifiedChargesBySite(siteIds: number[]) {
    return sites_domain.unclassifiedChargesBySite(this.scope, siteIds);
  }

  async activeCustomerKeys(siteIds: number[]) {
    return sites_domain.activeCustomerKeys(this.scope, siteIds);
  }

  authoritySnapshot(siteId: number) {
    return {
      upsert: (input: AuthoritySnapshotInput) =>
        site_authority_domain.upsertAuthoritySnapshot(this.scope, siteId, input),
      latest: () => site_authority_domain.latestAuthoritySnapshot(this.scope, siteId),
      list: (limit?: number) =>
        site_authority_domain.listAuthoritySnapshots(this.scope, siteId, limit),
    };
  }

  authorityPlacements(siteId: number) {
    return {
      list: (options?: Parameters<typeof site_authority_domain.listSiteAuthorityPlacements>[2]) =>
        site_authority_domain.listSiteAuthorityPlacements(this.scope, siteId, options),
      upsert: (
        inputs: readonly site_authority_domain.AuthorityPlacementUpsertInput[],
        options?: Parameters<typeof site_authority_domain.upsertSiteAuthorityPlacements>[3],
      ) => site_authority_domain.upsertSiteAuthorityPlacements(this.scope, siteId, inputs, options),
      retire: (placementKeys: readonly string[]) =>
        site_authority_domain.retireSiteAuthorityPlacements(this.scope, siteId, placementKeys),
      verifyLive: (
        options?: Parameters<typeof site_authority_domain.verifySiteAuthorityPlacementsLive>[2],
      ) => site_authority_domain.verifySiteAuthorityPlacementsLive(this.scope, siteId, options),
    };
  }

  async listSiteAuthorityPlacements(
    siteId: number,
    options?: Parameters<typeof site_authority_domain.listSiteAuthorityPlacements>[2],
  ) {
    return site_authority_domain.listSiteAuthorityPlacements(this.scope, siteId, options);
  }

  async upsertSiteAuthorityPlacements(
    siteId: number,
    inputs: readonly site_authority_domain.AuthorityPlacementUpsertInput[],
    options?: Parameters<typeof site_authority_domain.upsertSiteAuthorityPlacements>[3],
  ) {
    return site_authority_domain.upsertSiteAuthorityPlacements(this.scope, siteId, inputs, options);
  }

  async retireSiteAuthorityPlacements(siteId: number, placementKeys: readonly string[]) {
    return site_authority_domain.retireSiteAuthorityPlacements(this.scope, siteId, placementKeys);
  }

  async verifySiteAuthorityPlacementsLive(
    siteId: number,
    options?: Parameters<typeof site_authority_domain.verifySiteAuthorityPlacementsLive>[2],
  ) {
    return site_authority_domain.verifySiteAuthorityPlacementsLive(this.scope, siteId, options);
  }

  // ── site move between orgs (KEH-161 / spec §8.3.3-①) ─────────────────────
  // A move is the ONE sanctioned cross-org operation. It originates from this
  // org's context (the route asserts site membership first), and crosses into
  // the target only through the actor's owner/admin membership there — never
  // through a caller-supplied org claim (same rule as §1: the tenant is a
  // property of the caller, and so is the move's destination authority).

  // Assert the actor holds an owner/admin membership in THIS org (the source
  // side of a move). Membership is checked against `member`, never inferred.
  async assertOrgAdmin(baUserId: string): Promise<void> {
    return site_move_domain.assertOrgAdmin(this.scope, baUserId);
  }

  // Resolve the org an actor may move sites INTO, matched by id OR slug. One
  // null covers both "no such org" and "not an owner/admin member", so the
  // route cannot leak org existence to non-members.
  async adminOrgTarget(
    baUserId: string,
    slugOrId: string,
  ): Promise<{ id: string; slug: string; name: string } | null> {
    return site_move_domain.adminOrgTarget(this.scope, baUserId, slugOrId);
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
  // attributed to the org that emitted them as append-only audit history.
  async moveSiteToOrg(siteId: number, targetOrgId: string) {
    return site_move_domain.moveSiteToOrg(this.scope, siteId, targetOrgId);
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
  async countSiteConstrainedKeys(siteId: number): Promise<number> {
    return site_move_domain.countSiteConstrainedKeys(this.scope, siteId);
  }

  // ── S8d events & webhooks (org-level product surface, design §8) ────────
  // notification_endpoints / outbound_events / event_deliveries are org-scoped
  // by their own org_id column (endpoints, events) or via the owning endpoint
  // (deliveries). org_id on writes is stamped from the request context. The
  // ciphertext (encrypted_config) may leave these verbs but plaintext secrets
  // never do — projection is the route's job (events/endpoint-config.ts).

  async listNotificationEndpoints() {
    return events_webhooks_domain.listNotificationEndpoints(this.scope);
  }

  async getNotificationEndpoint(endpointUid: string) {
    return events_webhooks_domain.getNotificationEndpoint(this.scope, endpointUid);
  }

  async createNotificationEndpoint(input: {
    endpointUid: string;
    transport: string;
    name: string;
    encryptedConfig: string;
    ciphertextKeyId?: string | null;
    credentialVersion?: number;
    enabledEvents: string[];
    siteFilter: number[] | null;
  }) {
    return events_webhooks_domain.createNotificationEndpoint(this.scope, input);
  }

  async updateNotificationEndpoint(
    endpointUid: string,
    patch: Partial<{
      name: string;
      encryptedConfig: string;
      ciphertextKeyId?: string | null;
      /** Required when rewriting encryptedConfig from a prior read. */
      expectedCredentialVersion: number;
      enabledEvents: string[];
      siteFilter: number[] | null;
      status: string;
      consecutiveFailures: number;
    }>,
  ) {
    return events_webhooks_domain.updateNotificationEndpoint(this.scope, endpointUid, patch);
  }

  async deleteNotificationEndpoint(endpointUid: string) {
    return events_webhooks_domain.deleteNotificationEndpoint(this.scope, endpointUid);
  }

  // Test ping (design §7): a real `ping` event + a single delivery row for
  // exactly this endpoint (subscription matching deliberately bypassed — the
  // test must exercise THE endpoint), so the runner delivers it for real.
  async createTestPingDelivery(
    endpointUid: string,
  ): Promise<{ eventUid: string; deliveryId: number } | null> {
    return events_webhooks_domain.createTestPingDelivery(this.scope, endpointUid);
  }

  async listOutboundEvents(opts: {
    type?: string;
    siteId?: number;
    since?: Date;
    beforeId?: number;
    limit: number;
  }) {
    return events_webhooks_domain.listOutboundEvents(this.scope, opts);
  }

  async getOutboundEventByUid(eventUid: string) {
    return events_webhooks_domain.getOutboundEventByUid(this.scope, eventUid);
  }

  // Callers must have already asserted the event belongs to this org
  // (getOutboundEventByUid) — deliveries hang off the event, so org
  // containment is inherited from it.
  async listDeliveriesForEvent(eventId: number) {
    return events_webhooks_domain.listDeliveriesForEvent(this.scope, eventId);
  }

  // Per-endpoint delivery log (backs `arcops webhook deliveries` + the F3
  // per-endpoint log screen). Callers assert the endpoint belongs to this org
  // (getNotificationEndpoint) first; newest first, cursor = numeric row id.
  async listDeliveriesForEndpoint(
    endpointId: number,
    opts: { status?: string; beforeId?: number; limit: number },
  ) {
    return events_webhooks_domain.listDeliveriesForEndpoint(this.scope, endpointId, opts);
  }

  // ── inbox outbound deliveries (KEH-322) ─────────────────────────────────

  async getInboxOutboundDelivery(siteId: number, deliveryUid: string) {
    return events_webhooks_domain.getInboxOutboundDelivery(this.scope, siteId, deliveryUid);
  }

  async retryInboxOutboundDelivery(
    siteId: number,
    deliveryUid: string,
    options: { allowUnknown?: boolean } = {},
  ) {
    return events_webhooks_domain.retryInboxOutboundDelivery(
      this.scope,
      siteId,
      deliveryUid,
      options,
    );
  }

  // Org boundary rides on the owning endpoint (cross-org => null => 404).
  async getDeliveryForOrg(deliveryId: number) {
    return events_webhooks_domain.getDeliveryForOrg(this.scope, deliveryId);
  }

  // ── Portfolio Overview & Ops Issues (Phase 1) ───────────────────────────

  async getWorkspacePortfolioOverview(now?: Date) {
    return portfolio_overview_domain.getWorkspacePortfolioOverview(this.scope, now);
  }

  async resolveSiteInOrgByIdOrDomain(siteInput: number | string) {
    return ops_issues_domain.resolveSiteInOrgByIdOrDomain(this.scope, siteInput);
  }

  async listOpsIssues(opts: Parameters<typeof ops_issues_domain.listOpsIssues>[1] = {}) {
    return ops_issues_domain.listOpsIssues(this.scope, opts);
  }

  async createOpsIssue(input: Parameters<typeof ops_issues_domain.createOpsIssue>[1]) {
    return ops_issues_domain.createOpsIssue(this.scope, input);
  }

  async getOpsIssue(issueIdOrUid: string | number) {
    return ops_issues_domain.getOpsIssue(this.scope, issueIdOrUid);
  }

  async claimOpsIssue(
    issueIdOrUid: string | number,
    input: Parameters<typeof ops_issues_domain.claimOpsIssue>[2],
  ) {
    return ops_issues_domain.claimOpsIssue(this.scope, issueIdOrUid, input);
  }

  async submitOpsIssue(
    issueIdOrUid: string | number,
    input: Parameters<typeof ops_issues_domain.submitOpsIssue>[2],
  ) {
    return ops_issues_domain.submitOpsIssue(this.scope, issueIdOrUid, input);
  }

  async verifyOpsIssue(
    issueIdOrUid: string | number,
    opts: Parameters<typeof ops_issues_domain.verifyOpsIssue>[2] = {},
  ) {
    return ops_issues_domain.verifyOpsIssue(this.scope, issueIdOrUid, opts);
  }

  async dismissOpsIssue(
    issueIdOrUid: string | number,
    input: Parameters<typeof ops_issues_domain.dismissOpsIssue>[2],
  ) {
    return ops_issues_domain.dismissOpsIssue(this.scope, issueIdOrUid, input);
  }
}

// Route-level fail-closed boundary (P1 §6.2). Resolves the TenantDB for the
// request AND runs every repository call inside `fn` under ONE TenantError
// catch, so a schema-missing error (42P01/42703 -> 503 tenant_bootstrap_pending)
// raised by ANY verb - not just TenantDB construction - is returned as a
// structured error instead of escaping to the shim's bare 500
// (src/server/next-shim.ts runNextHandler converts an uncaught throw to 500).
// Non-TenantError throws propagate: an unexpected internal failure surfacing as
// 500 is correct, and it must NOT be masked as a tenant error.
//
// This is the seam every tenant-scoped route uses; sites/overview are the
// pattern template for the remaining verbs migrating slice by slice.
export async function withTenant(
  req: AuthedRequest,
  res: any,
  fn: (tdb: TenantDB) => Promise<unknown>,
): Promise<unknown> {
  try {
    const tdb = await TenantDB.forRequest(req);
    return await fn(tdb);
  } catch (err) {
    if (err instanceof TenantError) {
      jsonError(res, { code: err.code, message: err.message, httpStatus: err.httpStatus });
      return;
    }
    throw err;
  }
}

// §8.3.2 ① - cross-org site-access guard for site-scoped routes still on the
// legacy read path (not yet migrated to withTenant + assertSiteInOrg). Returns
// true when access is allowed, false when the site is outside the request's org
// (caller -> 404, existence not leaked). Better Auth sessions and API-key
// requests both arrive with req.org pinned by their auth wrapper. Missing org
// context fails closed; there is no legacy browser bypass.
// Migrated routes should use withTenant + assertSiteInOrg instead; this is the
// minimal cross-org deny for the unmigrated surface so the §8.3.2 suite is green.
export async function siteInRequestOrg(req: AuthedRequest, siteId: number): Promise<boolean> {
  const orgId = req.org?.orgId;
  if (!orgId) return false;
  const rows = (await db.execute(sql`SELECT org_id FROM sites WHERE id = ${siteId} LIMIT 1`)) as {
    org_id: string | null;
  }[];
  const row = rows[0];
  return !!row && row.org_id === orgId;
}

// Workspace feature entitlement check for the auth-layer gate
// (src/lib/features/gate.ts). Same shape as siteInRequestOrg: a narrowly
// scoped static read on the raw client because the caller is the auth wrapper
// itself, which runs before any TenantDB is constructed. Fails closed on a
// missing org — callers must resolve the org first.
export async function workspaceFeatureGrantActive(
  orgId: string | null | undefined,
  feature: FeatureKey,
): Promise<boolean> {
  if (!orgId) return false;
  for (const grantKey of featureGrantKeys(feature)) {
    if (await workspace_features_domain.hasActiveWorkspaceFeatureGrant(db, orgId, grantKey)) {
      return true;
    }
  }
  return false;
}

export async function resolvePublicShareLink(
  token: string,
): Promise<site_share_links_domain.ResolvedShareLink | null> {
  return site_share_links_domain.resolvePublicSiteShareLink(db, token);
}

export async function recordPublicShareLinkView(token: string): Promise<void> {
  return site_share_links_domain.recordPublicSiteShareLinkView(db, token);
}

export async function listPublicShareLinkShippedCards(siteId: number) {
  return site_share_links_domain.listPublicShareLinkShippedCards(db, siteId);
}

// ── System contexts (no request, no org context) ───────────────────────────
// Request handlers must NEVER use this — they resolve a TenantDB via
// withTenant / TenantDB.forRequest. System-level modules (nitro cron jobs,
// the S8d event delivery runner, Stripe webhook dispatch tails) have no
// request to bind an org from; they take the raw pool from here so the raw
// client still has exactly one import site (§6.2.3). Anything org-scoped a
// system module writes carries an explicit orgId resolved from the row it
// works on (e.g. sites.org_id), never from ambient state.
export { db as systemDb };
