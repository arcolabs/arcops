import { and, desc, eq, inArray, isNotNull, isNull, like, lte, ne } from 'drizzle-orm';
import {
  agentRuntimes,
  appSettings,
  emailProviderConnections,
  emailSiteChannels,
  gscSiteConnections,
  gscSiteLinks,
  gscWorkspaceConnections,
  opsIssues,
  siteAgentPolicies,
  siteAuthoritySnapshots,
  siteContextNodes,
  sites,
  telegramBots,
  yandexProviderConnections,
  yandexSiteBindings,
} from '@/db/schema';
import type { DBOrTx } from '@/db/types';
import { isAutoDraftEnabledByPolicy } from '@/lib/agent-jobs';
import { verifyBrokenTargetsLive } from '@/lib/dataforseo/client';
import { systemDb } from '@/lib/db/tenant';
import { evaluateSiteRevenueAnomalyCondition } from '@/lib/events/revenue-anomaly';
import { isFactStale } from '@/lib/facts';
import { parseSiteGa4Binding, type SiteGa4Binding } from '@/lib/gsc';
import { inspectSiteGscAnomalies } from '@/lib/gsc-anomalies';
import { sanitizeTelegramError } from '@/lib/ops-expected-events';
import {
  isRuntimeEligibleForSite,
  OPS_ISSUE_ACTIVE_STATUSES,
  resolveDetectedOpsIssue,
  upsertDetectedOpsIssue,
} from '@/lib/ops-issues';
import {
  parseBrokenTargetRows,
  syncAuthorityBrokenBacklinkIssuesForSite,
} from '@/lib/site-authority-refresh';
import { reconcileStaleToolReservations } from '@/lib/tool-gateway/service';
import {
  fetchLiveYandexSnapshotForRoute,
  resolveYandexCalendarWindows,
  syncYandexSiteProblemsForOpsIssues,
  yandexIntegrationEnabled,
} from '@/lib/yandex';

const DAEMON_OFFLINE_THRESHOLD_MS = 15 * 60 * 1000;
const YANDEX_SWEEP_STALE_MS = 12 * 60 * 60 * 1000;
const YANDEX_SWEEP_MAX_REFRESHES = 10;

function isUnhealthyStatus(status: string | null | undefined): boolean {
  return status === 'fail' || status === 'error';
}

export type OpsIssueSweepResult = {
  sitesChecked: number;
  upserted: number;
  autoResolved: number;
  verifyingResolved: number;
  verifyingReopened: number;
};

export async function runOpsIssueHealthSweep(
  opts: {
    db?: DBOrTx;
    now?: Date;
    upsertIssueFn?: typeof upsertDetectedOpsIssue;
    resolveIssueFn?: typeof resolveDetectedOpsIssue;
    inspectGscFn?: typeof inspectSiteGscAnomalies;
    evalRevenueFn?: typeof evaluateSiteRevenueAnomalyCondition;
    verifyBrokenTargetsFn?: typeof verifyBrokenTargetsLive;
  } = {},
): Promise<OpsIssueSweepResult> {
  const db = opts.db ?? systemDb;
  const now = opts.now ?? new Date();
  const upsertIssue = opts.upsertIssueFn ?? upsertDetectedOpsIssue;
  const resolveIssue = opts.resolveIssueFn ?? resolveDetectedOpsIssue;
  const inspectGsc = opts.inspectGscFn ?? inspectSiteGscAnomalies;
  const evalRevenue = opts.evalRevenueFn ?? evaluateSiteRevenueAnomalyCondition;
  const verifyBrokenTargets = opts.verifyBrokenTargetsFn ?? verifyBrokenTargetsLive;

  const result: OpsIssueSweepResult = {
    sitesChecked: 0,
    upserted: 0,
    autoResolved: 0,
    verifyingResolved: 0,
    verifyingReopened: 0,
  };

  const activeSites = await db
    .select({
      id: sites.id,
      orgId: sites.orgId,
      domain: sites.domain,
      name: sites.name,
    })
    .from(sites)
    .where(and(isNull(sites.archivedAt), isNotNull(sites.orgId)));

  result.sitesChecked = activeSites.length;

  const siteIds = activeSites.map((s) => s.id);
  const orgIds = [...new Set(activeSites.map((s) => s.orgId))];

  if (siteIds.length > 0 && orgIds.length > 0) {
    const [
      factRows,
      gscLinks,
      ga4Rows,
      gscWsConns,
      gscLegacyConns,
      emailChannels,
      tgBots,
      policies,
      runtimes,
      authoritySnapshots,
      activeBrokenIssues,
      yandexBindings,
    ] = await Promise.all([
      db
        .select({
          siteId: siteContextNodes.siteId,
          path: siteContextNodes.path,
          status: siteContextNodes.status,
          staleAfter: siteContextNodes.staleAfter,
        })
        .from(siteContextNodes)
        .where(
          and(
            inArray(siteContextNodes.siteId, siteIds),
            inArray(siteContextNodes.factKind, ['auto_derived', 'policy']),
            ne(siteContextNodes.status, 'archived'),
          ),
        ),
      db
        .select({
          siteId: gscSiteLinks.siteId,
          status: gscSiteLinks.status,
          workspaceConnectionId: gscSiteLinks.workspaceConnectionId,
          lastError: gscSiteLinks.lastError,
        })
        .from(gscSiteLinks)
        .where(inArray(gscSiteLinks.siteId, siteIds)),
      db
        .select({ key: appSettings.key, value: appSettings.value })
        .from(appSettings)
        .where(like(appSettings.key, 'ga4_site_%')),
      db
        .select({
          id: gscWorkspaceConnections.id,
          orgId: gscWorkspaceConnections.orgId,
          connectionUid: gscWorkspaceConnections.connectionUid,
          googleEmail: gscWorkspaceConnections.googleEmail,
          status: gscWorkspaceConnections.status,
          lastHealthStatus: gscWorkspaceConnections.lastHealthStatus,
          lastHealthError: gscWorkspaceConnections.lastHealthError,
        })
        .from(gscWorkspaceConnections)
        .where(inArray(gscWorkspaceConnections.orgId, orgIds)),
      db
        .select({
          siteId: gscSiteConnections.siteId,
          status: gscSiteConnections.status,
          lastError: gscSiteConnections.lastError,
        })
        .from(gscSiteConnections)
        .where(inArray(gscSiteConnections.siteId, siteIds)),
      db
        .select({
          siteId: emailSiteChannels.siteId,
          direction: emailSiteChannels.direction,
          channelStatus: emailSiteChannels.status,
          channelHealth: emailSiteChannels.lastHealthStatus,
          channelError: emailSiteChannels.lastHealthError,
          connProvider: emailProviderConnections.provider,
          connStatus: emailProviderConnections.status,
          connHealth: emailProviderConnections.lastHealthStatus,
          connError: emailProviderConnections.lastHealthError,
        })
        .from(emailSiteChannels)
        .innerJoin(
          emailProviderConnections,
          eq(emailProviderConnections.id, emailSiteChannels.connectionId),
        )
        .where(
          and(inArray(emailSiteChannels.siteId, siteIds), ne(emailSiteChannels.status, 'disabled')),
        ),
      db
        .select({
          id: telegramBots.id,
          siteId: telegramBots.siteId,
          botUsername: telegramBots.botUsername,
          status: telegramBots.status,
          lastError: telegramBots.lastError,
        })
        .from(telegramBots)
        .where(inArray(telegramBots.siteId, siteIds)),
      db
        .select({
          siteId: siteAgentPolicies.siteId,
          enabledWorkflowsJson: siteAgentPolicies.enabledWorkflowsJson,
        })
        .from(siteAgentPolicies)
        .where(inArray(siteAgentPolicies.siteId, siteIds)),
      db
        .select({
          id: agentRuntimes.id,
          orgId: agentRuntimes.orgId,
          siteId: agentRuntimes.siteId,
          siteIdsJson: agentRuntimes.siteIdsJson,
          status: agentRuntimes.status,
          lastHeartbeatAt: agentRuntimes.lastHeartbeatAt,
        })
        .from(agentRuntimes)
        .where(inArray(agentRuntimes.orgId, orgIds)),
      db
        .select({
          siteId: siteAuthoritySnapshots.siteId,
          summary: siteAuthoritySnapshots.summary,
          weekStart: siteAuthoritySnapshots.weekStart,
          fetchedAt: siteAuthoritySnapshots.fetchedAt,
        })
        .from(siteAuthoritySnapshots)
        .where(inArray(siteAuthoritySnapshots.siteId, siteIds))
        .orderBy(desc(siteAuthoritySnapshots.weekStart), desc(siteAuthoritySnapshots.fetchedAt)),
      db
        .select({
          siteId: opsIssues.siteId,
          kind: opsIssues.kind,
          fingerprint: opsIssues.fingerprint,
        })
        .from(opsIssues)
        .where(
          and(
            inArray(opsIssues.siteId, siteIds),
            eq(opsIssues.kind, 'authority_broken_backlink'),
            inArray(opsIssues.status, [...OPS_ISSUE_ACTIVE_STATUSES]),
          ),
        ),
      db
        .select({
          siteId: yandexSiteBindings.siteId,
          orgId: yandexSiteBindings.orgId,
          bindingId: yandexSiteBindings.id,
          bindingVersion: yandexSiteBindings.bindingVersion,
          yandexHostId: yandexSiteBindings.yandexHostId,
          yandexHostUrl: yandexSiteBindings.yandexHostUrl,
          snapshotJson: yandexSiteBindings.snapshotJson,
          lastSyncAt: yandexSiteBindings.lastSyncAt,
          connectionId: yandexProviderConnections.id,
          connectionUid: yandexProviderConnections.connectionUid,
          encryptedCredentials: yandexProviderConnections.encryptedCredentials,
          ciphertextKeyId: yandexProviderConnections.ciphertextKeyId,
          credentialVersion: yandexProviderConnections.credentialVersion,
          connectionStatus: yandexProviderConnections.status,
        })
        .from(yandexSiteBindings)
        .innerJoin(
          yandexProviderConnections,
          and(
            eq(yandexProviderConnections.id, yandexSiteBindings.connectionId),
            eq(yandexProviderConnections.orgId, yandexSiteBindings.orgId),
          ),
        )
        .where(
          and(
            inArray(yandexSiteBindings.siteId, siteIds),
            eq(yandexSiteBindings.status, 'active'),
            eq(yandexProviderConnections.status, 'active'),
          ),
        ),
    ]);

    const factsBySite = new Map<number, typeof factRows>();
    for (const r of factRows) {
      const list = factsBySite.get(r.siteId) ?? [];
      list.push(r);
      factsBySite.set(r.siteId, list);
    }

    const gscLinkBySite = new Map(gscLinks.map((l) => [l.siteId, l]));
    const ga4BindingBySite = new Map<number, SiteGa4Binding>();
    for (const row of ga4Rows) {
      const binding = parseSiteGa4Binding(row.value);
      if (!binding) continue;
      const m = /^ga4_site_(\d+)$/.exec(row.key);
      if (m) ga4BindingBySite.set(Number(m[1]), binding);
    }
    const gscWsById = new Map(gscWsConns.map((c) => [c.id, c]));
    const gscWsByOrgUid = new Map<string, (typeof gscWsConns)[number]>();
    const gscWsByOrgEmail = new Map<string, (typeof gscWsConns)[number]>();
    const gscWsListByOrg = new Map<string, typeof gscWsConns>();
    for (const c of gscWsConns) {
      if (c.connectionUid) gscWsByOrgUid.set(`${c.orgId}:${c.connectionUid}`, c);
      if (c.status === 'disconnected') continue;
      if (c.googleEmail) {
        const key = `${c.orgId}:${c.googleEmail.toLowerCase()}`;
        const prev = gscWsByOrgEmail.get(key);
        if (!prev || (prev.status !== 'active' && c.status === 'active')) {
          gscWsByOrgEmail.set(key, c);
        }
      }
      const list = gscWsListByOrg.get(c.orgId) ?? [];
      list.push(c);
      gscWsListByOrg.set(c.orgId, list);
    }
    const gscLegacyBySite = new Map(gscLegacyConns.map((c) => [c.siteId, c]));

    const emailBySite = new Map<number, typeof emailChannels>();
    for (const c of emailChannels) {
      const list = emailBySite.get(c.siteId) ?? [];
      list.push(c);
      emailBySite.set(c.siteId, list);
    }

    const tgBySite = new Map<number, typeof tgBots>();
    for (const b of tgBots) {
      const list = tgBySite.get(b.siteId) ?? [];
      list.push(b);
      tgBySite.set(b.siteId, list);
    }

    const policyBySite = new Map(policies.map((p) => [p.siteId, p]));
    const runtimesByOrg = new Map<string, typeof runtimes>();
    for (const rt of runtimes) {
      const list = runtimesByOrg.get(rt.orgId) ?? [];
      list.push(rt);
      runtimesByOrg.set(rt.orgId, list);
    }

    const latestAuthorityBySite = new Map<number, (typeof authoritySnapshots)[number]>();
    for (const snap of authoritySnapshots) {
      if (!latestAuthorityBySite.has(snap.siteId)) {
        latestAuthorityBySite.set(snap.siteId, snap);
      }
    }

    const activeBrokenFingerprintsBySite = new Map<number, string[]>();
    for (const row of activeBrokenIssues) {
      if (row.kind !== 'authority_broken_backlink') continue;
      const list = activeBrokenFingerprintsBySite.get(row.siteId) ?? [];
      list.push(row.fingerprint);
      activeBrokenFingerprintsBySite.set(row.siteId, list);
    }

    const yandexBindingBySite = new Map(yandexBindings.map((row) => [row.siteId, row]));
    let yandexRefreshesThisSweep = 0;

    const trackUpsert = async (res: Awaited<ReturnType<typeof upsertDetectedOpsIssue>>) => {
      if (res.action === 'created' || res.action === 'updated') result.upserted += 1;
    };

    const trackResolve = async (res: Awaited<ReturnType<typeof resolveDetectedOpsIssue>>) => {
      if (res) result.autoResolved += 1;
    };

    const daemonCutoffMs = now.getTime() - DAEMON_OFFLINE_THRESHOLD_MS;

    for (const site of activeSites) {
      // 1. fact_sheet_stale
      const siteFacts = factsBySite.get(site.id) ?? [];
      if (siteFacts.length > 0) {
        const stalePaths = siteFacts
          .filter((f) => isFactStale(f.staleAfter ?? null, now) || f.status === 'stale')
          .map((f) => f.path);

        if (stalePaths.length > 0) {
          await trackUpsert(
            await upsertIssue(
              {
                orgId: site.orgId,
                siteId: site.id,
                kind: 'fact_sheet_stale',
                severity: 'warning',
                fingerprint: 'fact_sheet_stale',
                title: `Fact Sheet has ${stalePaths.length} stale item(s) (${site.domain})`,
                summary: `${stalePaths.length} Fact Sheet node(s) passed stale_after or are marked stale: ${stalePaths.slice(0, 5).join(', ')}.`,
                evidenceJson: {
                  metric: 'fact_sheet_stale_nodes',
                  threshold: 'stale_after >= now',
                  window: 'live',
                  observed: `${stalePaths.length} stale node(s)`,
                  stale_paths: stalePaths.slice(0, 20),
                  detail: `Refresh stale Fact Sheet policies/facts for ${site.domain}.`,
                },
                verificationMode: 'instant_probe',
                now,
              },
              db,
            ),
          );
        } else {
          await trackResolve(
            await resolveIssue(
              site.orgId,
              site.id,
              'fact_sheet_stale',
              {
                passed: true,
                checked_at: now.toISOString(),
                detail: 'All Fact Sheet nodes are fresh.',
              },
              db,
              now,
            ),
          );
        }
      }

      // 2a. integration_health: GSC / GA4 workspace Google connection
      const gscLink = gscLinkBySite.get(site.id);
      const hasGsc = Boolean(gscLink && gscLink.status !== 'disabled');
      const ga4Binding = ga4BindingBySite.get(site.id);
      const hasGa4 = Boolean(ga4Binding);
      if (hasGsc || hasGa4) {
        const legacyConn = gscLegacyBySite.get(site.id);
        const reasons: string[] = [];

        if (hasGsc) {
          const gscWsConn =
            gscLink?.workspaceConnectionId != null
              ? gscWsById.get(gscLink.workspaceConnectionId)
              : undefined;
          if (gscWsConn) {
            if (gscWsConn.status !== 'active' || isUnhealthyStatus(gscWsConn.lastHealthStatus)) {
              reasons.push(
                `Google connection status=${gscWsConn.status}, health=${gscWsConn.lastHealthStatus ?? 'unknown'}${gscWsConn.lastHealthError ? ` (${gscWsConn.lastHealthError})` : ''}`,
              );
            }
          } else if (gscLink?.workspaceConnectionId == null && legacyConn) {
            if (legacyConn.status !== 'active' || Boolean(legacyConn.lastError?.trim())) {
              reasons.push(`Legacy Google connection status=${legacyConn.status}`);
            }
          } else {
            reasons.push('Bound GSC site has no active Google connection');
          }
        }

        if (hasGa4 && ga4Binding) {
          const orgWsConns = gscWsListByOrg.get(site.orgId) ?? [];
          const ga4WsConn =
            ga4Binding.workspaceConnectionId != null
              ? gscWsById.get(ga4Binding.workspaceConnectionId)
              : ga4Binding.connectionUid
                ? gscWsByOrgUid.get(`${site.orgId}:${ga4Binding.connectionUid}`)
                : ga4Binding.googleEmail
                  ? gscWsByOrgEmail.get(`${site.orgId}:${ga4Binding.googleEmail.toLowerCase()}`)
                  : gscLink?.workspaceConnectionId != null
                    ? gscWsById.get(gscLink.workspaceConnectionId)
                    : orgWsConns.length === 1
                      ? orgWsConns[0]
                      : undefined;
          if (ga4WsConn) {
            if (ga4WsConn.status !== 'active' || isUnhealthyStatus(ga4WsConn.lastHealthStatus)) {
              const reason = `Google connection status=${ga4WsConn.status}, health=${ga4WsConn.lastHealthStatus ?? 'unknown'}${ga4WsConn.lastHealthError ? ` (${ga4WsConn.lastHealthError})` : ''}`;
              if (!reasons.includes(reason)) reasons.push(reason);
            }
          } else if (
            ga4Binding.workspaceConnectionId == null &&
            !ga4Binding.connectionUid &&
            legacyConn
          ) {
            if (legacyConn.status !== 'active' || Boolean(legacyConn.lastError?.trim())) {
              const reason = `Legacy Google connection status=${legacyConn.status}`;
              if (!reasons.includes(reason)) reasons.push(reason);
            }
          } else {
            reasons.push('Bound GA4 site has no active Google connection');
          }
        }

        const googleUnhealthyReason = reasons.length > 0 ? reasons.join('; ') : null;

        if (googleUnhealthyReason) {
          await trackUpsert(
            await upsertIssue(
              {
                orgId: site.orgId,
                siteId: site.id,
                kind: 'integration_health',
                severity: 'warning',
                fingerprint: 'integration_health:google_gsc',
                title: `Google Search / Analytics connection unhealthy (${site.domain})`,
                summary: `${googleUnhealthyReason}.`,
                evidenceJson: {
                  metric: 'google_connection_health',
                  provider: 'google_gsc',
                  threshold: 'status=active AND last_health_status!=fail',
                  window: 'live',
                  observed: googleUnhealthyReason,
                  detail: `Reconnect or re-verify Google OAuth for ${site.domain}.`,
                },
                verificationMode: 'instant_probe',
                now,
              },
              db,
            ),
          );
        } else {
          await trackResolve(
            await resolveIssue(
              site.orgId,
              site.id,
              'integration_health:google_gsc',
              {
                passed: true,
                checked_at: now.toISOString(),
                detail: 'Google connection is active and healthy.',
              },
              db,
              now,
            ),
          );
        }
      } else {
        await trackResolve(
          await resolveIssue(
            site.orgId,
            site.id,
            'integration_health:google_gsc',
            {
              passed: true,
              checked_at: now.toISOString(),
              detail: 'No active GSC or GA4 binding.',
            },
            db,
            now,
          ),
        );
      }

      // 2b. integration_health: bound email channel / Cloudflare or Resend connection
      const siteEmailChannels = emailBySite.get(site.id) ?? [];
      if (siteEmailChannels.length > 0) {
        const unhealthyEmail = siteEmailChannels.filter(
          (c) =>
            c.channelStatus === 'error' ||
            isUnhealthyStatus(c.channelHealth) ||
            c.connStatus !== 'active' ||
            isUnhealthyStatus(c.connHealth),
        );
        if (unhealthyEmail.length > 0) {
          const observed = unhealthyEmail
            .map(
              (c) =>
                `${c.connProvider}/${c.direction}: channel=${c.channelStatus}(${c.channelHealth ?? 'ok'}) conn=${c.connStatus}(${c.connHealth ?? 'ok'})`,
            )
            .join('; ');
          await trackUpsert(
            await upsertIssue(
              {
                orgId: site.orgId,
                siteId: site.id,
                kind: 'integration_health',
                severity: 'warning',
                fingerprint: 'integration_health:email',
                title: `Email integration unhealthy (${site.domain})`,
                summary: `Bound email channel/connection needs attention: ${observed}.`,
                evidenceJson: {
                  metric: 'email_integration_health',
                  provider: unhealthyEmail[0].connProvider,
                  threshold: 'channel=active AND connection=active',
                  window: 'live',
                  observed,
                  detail: `Check email provider credentials and DNS health for ${site.domain}.`,
                },
                verificationMode: 'instant_probe',
                now,
              },
              db,
            ),
          );
        } else {
          await trackResolve(
            await resolveIssue(
              site.orgId,
              site.id,
              'integration_health:email',
              {
                passed: true,
                checked_at: now.toISOString(),
                detail: 'Bound email channels and connections are healthy.',
              },
              db,
              now,
            ),
          );
        }
      } else {
        await trackResolve(
          await resolveIssue(
            site.orgId,
            site.id,
            'integration_health:email',
            {
              passed: true,
              checked_at: now.toISOString(),
              detail: 'No active email channel bindings.',
            },
            db,
            now,
          ),
        );
      }

      // 2c. integration_health: Telegram bot in error state
      const siteBots = tgBySite.get(site.id) ?? [];
      for (const bot of siteBots) {
        const fp = `integration_health:telegram:${bot.id}`;
        const botLabel = bot.botUsername ? `@${bot.botUsername}` : `#${bot.id}`;
        if (bot.status === 'error') {
          const cleanErr = sanitizeTelegramError(bot.lastError);
          await trackUpsert(
            await upsertIssue(
              {
                orgId: site.orgId,
                siteId: site.id,
                kind: 'integration_health',
                severity: 'warning',
                fingerprint: fp,
                title: `Telegram bot ${botLabel} in error state (${site.domain})`,
                summary: `Telegram bot ${botLabel} reported error: ${cleanErr}.`,
                evidenceJson: {
                  metric: 'telegram_bot_health',
                  provider: 'telegram',
                  bot_id: bot.id,
                  threshold: 'status != error',
                  window: 'live',
                  observed: `status=error (${cleanErr})`,
                  detail: `Re-verify or re-activate Telegram bot ${botLabel}.`,
                },
                verificationMode: 'instant_probe',
                now,
              },
              db,
            ),
          );
        } else {
          await trackResolve(
            await resolveIssue(
              site.orgId,
              site.id,
              fp,
              {
                passed: true,
                checked_at: now.toISOString(),
                detail: `Telegram bot ${botLabel} status=${bot.status}.`,
              },
              db,
              now,
            ),
          );
        }
      }

      // 2d. integration_health: Support Daemon offline (only for sites with auto_draft_on_inbound = true AND >=1 eligible runtime ever connected)
      const sitePolicy = policyBySite.get(site.id);
      const autoDraftEnabled = isAutoDraftEnabledByPolicy(sitePolicy?.enabledWorkflowsJson);
      const siteRuntimes = (runtimesByOrg.get(site.orgId) ?? []).filter((r) =>
        isRuntimeEligibleForSite(r, site.id),
      );
      const hasOnlineRuntime = siteRuntimes.some(
        (r) => r.status === 'online' && r.lastHeartbeatAt.getTime() >= daemonCutoffMs,
      );

      if (autoDraftEnabled && siteRuntimes.length > 0 && !hasOnlineRuntime) {
        await trackUpsert(
          await upsertIssue(
            {
              orgId: site.orgId,
              siteId: site.id,
              kind: 'integration_health',
              severity: 'warning',
              fingerprint: 'integration_health:agent_daemon',
              title: `Local Support Daemon offline (${site.domain})`,
              summary: `Auto-draft is enabled for ${site.domain}, but no local agent daemon has heartbeated in the last 15 minutes.`,
              evidenceJson: {
                metric: 'agent_daemon_heartbeat',
                provider: 'agent_runtime',
                threshold: 'last_heartbeat_at >= now - 15m',
                window: '15m',
                observed: `0/${siteRuntimes.length} runtime(s) online in last 15m`,
                detail: 'Restart `arcops daemon` on the host machine.',
              },
              verificationMode: 'instant_probe',
              now,
            },
            db,
          ),
        );
      } else {
        await trackResolve(
          await resolveIssue(
            site.orgId,
            site.id,
            'integration_health:agent_daemon',
            {
              passed: true,
              checked_at: now.toISOString(),
              detail: hasOnlineRuntime
                ? 'Local Support Daemon is online.'
                : 'Auto-draft disabled or no daemon configured.',
            },
            db,
            now,
          ),
        );
      }

      // 2e. authority_broken_backlink: inspect latest authority snapshot brokenTargets & live-probe
      const latestAuthority = latestAuthorityBySite.get(site.id);
      const existingBrokenFingerprints = activeBrokenFingerprintsBySite.get(site.id) ?? [];
      if (latestAuthority) {
        const snapSummary =
          latestAuthority.summary &&
          typeof latestAuthority.summary === 'object' &&
          !Array.isArray(latestAuthority.summary)
            ? (latestAuthority.summary as Record<string, unknown>)
            : {};
        const snapshotBrokenRows = parseBrokenTargetRows(snapSummary.brokenTargets);
        if (snapshotBrokenRows.length > 0 || existingBrokenFingerprints.length > 0) {
          const verifiedBroken =
            snapshotBrokenRows.length > 0
              ? await verifyBrokenTargets(snapshotBrokenRows, site.domain)
              : { activeRows: [], resolvedRows: [] };
          const syncRes = await syncAuthorityBrokenBacklinkIssuesForSite({
            orgId: site.orgId,
            siteId: site.id,
            siteDomain: site.domain,
            activeRows: verifiedBroken.activeRows,
            resolvedRows: verifiedBroken.resolvedRows,
            activeIssueFingerprints: existingBrokenFingerprints,
            snapshotComplete: snapSummary.brokenTargetsComplete === true,
            db,
            now,
            upsertIssueFn: upsertIssue,
            resolveIssueFn: resolveIssue,
          });
          result.upserted += syncRes.upserted;
          result.autoResolved += syncRes.resolved;
        }
      } else if (existingBrokenFingerprints.length > 0) {
        for (const fp of existingBrokenFingerprints) {
          await trackResolve(
            await resolveIssue(
              site.orgId,
              site.id,
              fp,
              {
                passed: true,
                checked_at: now.toISOString(),
                detail: 'No authority snapshot broken targets remain.',
              },
              db,
              now,
            ),
          );
        }
      }

      // 2f. yandex_site_problem: refresh stale Yandex Webmaster diagnostics & sync active FATAL/CRITICAL issues
      const yandexBinding = yandexBindingBySite.get(site.id);
      if (yandexBinding && yandexIntegrationEnabled()) {
        const snapFetchedMs = yandexBinding.snapshotJson?.fetchedAt
          ? Date.parse(yandexBinding.snapshotJson.fetchedAt)
          : NaN;
        const isStaleOrMissing =
          !Number.isFinite(snapFetchedMs) || now.getTime() - snapFetchedMs > YANDEX_SWEEP_STALE_MS;
        if (!opts.db && isStaleOrMissing && yandexRefreshesThisSweep < YANDEX_SWEEP_MAX_REFRESHES) {
          yandexRefreshesThisSweep += 1;
          const window = resolveYandexCalendarWindows({ period: '30d' }, now);
          try {
            const refreshed = await fetchLiveYandexSnapshotForRoute(
              { ...yandexBinding, siteDomain: site.domain },
              window,
              { db },
            );
            if (refreshed.diagnosticsSync) {
              result.upserted += refreshed.diagnosticsSync.upserted;
              result.autoResolved += refreshed.diagnosticsSync.resolved;
            }
          } catch (err) {
            console.error(
              `[ops-issues-sweep] yandex sync failed site=${site.id}: ${(err as Error).message}`,
            );
          }
        } else if (
          yandexBinding.snapshotJson &&
          yandexBinding.snapshotJson.diagnosticsAvailable !== false
        ) {
          const syncRes = await syncYandexSiteProblemsForOpsIssues({
            siteId: site.id,
            orgId: site.orgId,
            siteDomain: site.domain,
            problems: yandexBinding.snapshotJson.problems,
            db,
            now,
            upsertIssueFn: upsertIssue,
            resolveIssueFn: resolveIssue,
          });
          result.upserted += syncRes.upserted;
          result.autoResolved += syncRes.resolved;
        }
      }
    }
  }

  // 3. Evaluate verifying metric_window_7d issues whose verify_after <= now
  const dueVerifying = await db
    .select({
      id: opsIssues.id,
      siteId: opsIssues.siteId,
      kind: opsIssues.kind,
      fingerprint: opsIssues.fingerprint,
      siteDomain: sites.domain,
    })
    .from(opsIssues)
    .innerJoin(sites, eq(sites.id, opsIssues.siteId))
    .where(
      and(
        eq(opsIssues.status, 'verifying'),
        eq(opsIssues.verificationMode, 'metric_window_7d'),
        isNotNull(opsIssues.verifyAfter),
        lte(opsIssues.verifyAfter, now),
        isNull(sites.archivedAt),
      ),
    );

  for (const issue of dueVerifying) {
    try {
      let passed: boolean | null = null;
      let verificationResult: Record<string, unknown> | null = null;

      if (issue.kind === 'gsc_drop') {
        const report = await inspectGsc(
          { id: issue.siteId, domain: issue.siteDomain },
          { db: db as typeof systemDb, checkUrls: false, now },
        );
        const stillFiring = report.anomalies.find((a) => a.metric === issue.fingerprint);
        const hasBaseline = report.metrics.anchor_date != null && report.metrics.baseline_days >= 7;
        if (stillFiring) {
          passed = false;
          verificationResult = {
            passed: false,
            checked_at: now.toISOString(),
            detail: stillFiring.detail,
            probe: report.metrics,
          };
        } else if (hasBaseline) {
          passed = true;
          verificationResult = {
            passed: true,
            checked_at: now.toISOString(),
            detail: '7d verification window passed: GSC traffic drop cleared.',
            probe: report.metrics,
          };
        } else {
          // Insufficient GSC data / baseline missing — keep verifying rather than falsely resolving.
          passed = null;
          verificationResult = {
            passed: null,
            checked_at: now.toISOString(),
            pending_window: true,
            detail: 'Waiting for sufficient GSC baseline data before concluding 7d verification.',
            probe: report.metrics,
          };
        }
      } else if (
        issue.kind === 'revenue_anomaly' &&
        (issue.fingerprint === 'revenue_zero_24h' || issue.fingerprint === 'refund_spike_24h')
      ) {
        const evalRes = await evalRevenue(issue.siteId, issue.fingerprint, now, db);
        passed = evalRes.cleared;
        verificationResult = {
          passed,
          checked_at: now.toISOString(),
          detail: evalRes.detail,
          probe: { threshold: evalRes.threshold, observed: evalRes.observed },
        };
      }

      if (passed === true && verificationResult) {
        await db
          .update(opsIssues)
          .set({
            status: 'resolved',
            resolvedAt: now,
            updatedAt: now,
            verificationResultJson: verificationResult,
          })
          .where(and(eq(opsIssues.id, issue.id), eq(opsIssues.status, 'verifying')));
        result.verifyingResolved += 1;
      } else if (passed === false && verificationResult) {
        await db
          .update(opsIssues)
          .set({
            status: 'open',
            verifyingSince: null,
            verifyAfter: null,
            updatedAt: now,
            verificationResultJson: verificationResult,
          })
          .where(and(eq(opsIssues.id, issue.id), eq(opsIssues.status, 'verifying')));
        result.verifyingReopened += 1;
      }
    } catch (err) {
      console.error(
        `[ops-issues-sweep] failed evaluating verifying issue=${issue.id}: ${(err as Error).message}`,
      );
    }
  }

  if (!opts.db) {
    await reconcileStaleToolReservations(systemDb, { now }).catch((err) => {
      console.error(
        `[ops-issues-sweep] failed reconciling stale tool reservations: ${(err as Error).message}`,
      );
    });
  }

  return result;
}
