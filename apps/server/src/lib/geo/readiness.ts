import http from 'node:http';
import https from 'node:https';
import { and, eq, isNull, sql } from 'drizzle-orm';
import {
  siteGeoReadinessChecks,
  sites,
  type GeoBotPurpose,
  type GeoCrawlerProbeItem,
  type GeoReadinessSummaryStatus,
} from '@/db/schema';
import { resolveValidatedDeliveryUrl, type LookupFn } from '@/lib/events/url-guard';
import { createPinnedLookup } from '@/lib/indexnow';
import { utcDayKey } from '@/lib/utc-day';

const PROBE_TIMEOUT_MS = 5_000;
const MAX_REDIRECTS = 5;
const MAX_HTML_BYTES = 128 * 1024;
const MAX_LLMS_BYTES = 512 * 1024;
const LLMS_TXT_MAX_RECOMMENDED_BYTES = 500 * 1024;

export interface AiBotProbeDef {
  name: string;
  purpose: GeoBotPurpose;
  critical: boolean;
  userAgent: string;
}

export const AI_BOT_PROBE_DEFS: readonly AiBotProbeDef[] = [
  // Live AI Search Indexers (critical: blocking drops citations immediately)
  {
    name: 'OAI-SearchBot',
    purpose: 'ai_search',
    critical: true,
    userAgent:
      'Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; OAI-SearchBot/1.0; +https://openai.com/searchbot)',
  },
  {
    name: 'PerplexityBot',
    purpose: 'ai_search',
    critical: true,
    userAgent:
      'Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; PerplexityBot/1.0; +https://perplexity.ai/perplexitybot)',
  },
  {
    name: 'Claude-SearchBot',
    purpose: 'ai_search',
    critical: true,
    userAgent:
      'Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; Claude-SearchBot/1.0; +https://support.anthropic.com/)',
  },
  // User-Triggered Real-Time Fetchers (critical: blocking breaks live citation checks)
  {
    name: 'ChatGPT-User',
    purpose: 'user_fetch',
    critical: true,
    userAgent:
      'Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; ChatGPT-User/1.0; +https://openai.com/bot)',
  },
  {
    name: 'Claude-User',
    purpose: 'user_fetch',
    critical: true,
    userAgent:
      'Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; Claude-User/1.0; +https://support.anthropic.com/)',
  },
  {
    name: 'Perplexity-User',
    purpose: 'user_fetch',
    critical: true,
    userAgent:
      'Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; Perplexity-User/1.0; +https://perplexity.ai/perplexity-user)',
  },
  // Training Crawlers (informational: sites may intentionally disallow training)
  {
    name: 'GPTBot',
    purpose: 'training',
    critical: false,
    userAgent:
      'Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; GPTBot/1.0; +https://openai.com/gptbot)',
  },
  {
    name: 'ClaudeBot',
    purpose: 'training',
    critical: false,
    userAgent:
      'Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; ClaudeBot/1.0; +https://anthropic.com/claudebot)',
  },
  {
    name: 'Google-Extended',
    purpose: 'training',
    critical: false,
    userAgent:
      'Mozilla/5.0 (compatible; Google-Extended/1.0; +https://developers.google.com/search/docs/crawling-indexing/overview-google-crawlers)',
  },
] as const;

export interface ProbeHttpResponse {
  status: number;
  location: string | null;
  contentType: string;
  cfMitigated: string;
  body: string;
}

export type GeoHttpRequester = (
  url: URL,
  opts: { userAgent: string; maxBytes: number; timeoutMs: number },
  lookup?: LookupFn,
) => Promise<ProbeHttpResponse>;

async function pinnedGet(
  url: URL,
  address: { address: string; family: number },
  opts: { userAgent: string; maxBytes: number; timeoutMs: number },
): Promise<ProbeHttpResponse> {
  const isHttp = url.protocol === 'http:';
  return new Promise((resolve, reject) => {
    const bareHost = url.hostname.toLowerCase().replace(/^\[|\]$/g, '');
    const isIp = /^\d+\.\d+\.\d+\.\d+$/.test(bareHost) || bareHost.includes(':');
    const port = url.port ? Number(url.port) : isHttp ? 80 : 443;
    const req = (isHttp ? http : https).request(
      {
        protocol: url.protocol,
        hostname: bareHost,
        port,
        path: `${url.pathname}${url.search}`,
        method: 'GET',
        timeout: opts.timeoutMs,
        lookup: createPinnedLookup(address),
        ...(!isHttp
          ? { rejectUnauthorized: true, ...(!isIp ? { servername: bareHost } : {}) }
          : {}),
        headers: {
          host: url.host,
          'user-agent': opts.userAgent,
          accept: 'text/html,text/plain,text/markdown,*/*;q=0.8',
        },
      },
      (res) => {
        const status = res.statusCode ?? 0;
        const rawLoc = res.headers.location;
        const location = (Array.isArray(rawLoc) ? rawLoc[0] : rawLoc)?.trim() || null;
        const rawCt = res.headers['content-type'];
        const contentType = (Array.isArray(rawCt) ? rawCt[0] : rawCt) ?? '';
        const rawCf = res.headers['cf-mitigated'];
        const cfMitigated = (Array.isArray(rawCf) ? rawCf[0] : rawCf) ?? '';

        if (status >= 300 && status < 400) {
          res.destroy();
          resolve({ status, location, contentType, cfMitigated, body: '' });
          return;
        }
        const chunks: Buffer[] = [];
        let total = 0;
        let settled = false;
        const done = () => {
          if (settled) return;
          settled = true;
          resolve({
            status,
            location,
            contentType,
            cfMitigated,
            body: Buffer.concat(chunks).toString('utf8'),
          });
        };
        res.on('data', (chunk: Buffer) => {
          if (settled) return;
          const remaining = opts.maxBytes - total;
          if (remaining <= 0) {
            res.destroy();
            done();
            return;
          }
          chunks.push(chunk.length > remaining ? chunk.subarray(0, remaining) : chunk);
          total += Math.min(chunk.length, remaining);
          if (total >= opts.maxBytes) {
            res.destroy();
            done();
          }
        });
        res.on('end', done);
        res.on('close', done);
        res.on('error', (err) => {
          if (!settled) {
            settled = true;
            reject(err);
          }
        });
      },
    );
    req.on('timeout', () => {
      req.destroy(new Error('probe_timeout'));
    });
    req.on('error', reject);
    req.end();
  });
}

async function defaultFollowPinnedRedirects(
  startUrl: URL,
  opts: { userAgent: string; maxBytes: number; timeoutMs: number },
  lookup?: LookupFn,
): Promise<ProbeHttpResponse> {
  let current = startUrl;
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    const validated = await resolveValidatedDeliveryUrl(current.toString(), {
      allowOwnDomain: true,
      lookup,
    });
    const targetAddress = validated.addresses[0];
    if (!targetAddress) throw new Error('dns_no_address');
    const res = await pinnedGet(validated.url, targetAddress, opts);
    if (res.status >= 300 && res.status < 400) {
      if (!res.location) throw new Error('redirect_missing_location');
      if (hop >= MAX_REDIRECTS) throw new Error('too_many_redirects');
      current = new URL(res.location, validated.url);
      continue;
    }
    return res;
  }
  throw new Error('too_many_redirects');
}

/**
 * Parses `robots.txt` deterministically to determine whether each AI bot is
 * permitted to fetch `/` (honoring exact user-agent group precedence over `*`
 * and longest-match Allow/Disallow rules).
 */
export function parseRobotsTxtForBots(
  robotsTxt: string,
  botNames: readonly string[],
): Record<string, boolean | null> {
  type Rule = { allow: boolean; path: string };
  const groups = new Map<string, Rule[]>();
  let currentAgents: string[] = [];
  let sawRuleInGroup = false;

  for (const rawLine of robotsTxt.split(/\r?\n/)) {
    const line = rawLine.replace(/#.*$/, '').trim();
    if (!line) continue;
    const colon = line.indexOf(':');
    if (colon <= 0) continue;
    const key = line.slice(0, colon).trim().toLowerCase();
    const val = line.slice(colon + 1).trim();
    if (key === 'user-agent') {
      const ua = val.toLowerCase();
      if (sawRuleInGroup) {
        currentAgents = [];
        sawRuleInGroup = false;
      }
      currentAgents.push(ua);
      if (!groups.has(ua)) groups.set(ua, []);
    } else if (key === 'allow' || key === 'disallow') {
      sawRuleInGroup = true;
      for (const ua of currentAgents) {
        groups.get(ua)?.push({ allow: key === 'allow', path: val });
      }
    }
  }

  const out: Record<string, boolean | null> = {};
  for (const name of botNames) {
    const lower = name.toLowerCase();
    let rules = groups.get(lower);
    if (!rules || rules.length === 0) {
      // Match prefix tokens (e.g., "oai-searchbot/1.0") if present
      for (const [ua, uaRules] of groups.entries()) {
        if (ua !== '*' && lower.startsWith(ua)) {
          rules = uaRules;
          break;
        }
      }
    }
    if (!rules || rules.length === 0) {
      rules = groups.get('*');
    }
    if (!rules || rules.length === 0) {
      out[name] = true;
      continue;
    }
    // Longest matching prefix for '/' wins; tie favors Allow (RFC 9309).
    let bestLen = -1;
    let bestAllow = true;
    for (const rule of rules) {
      if (!rule.path) {
        // Empty Disallow means allow all.
        if (!rule.allow && 0 >= bestLen) {
          bestLen = 0;
          bestAllow = true;
        }
        continue;
      }
      if (rule.path === '/' || rule.path === '/*') {
        const len = rule.path.length;
        if (len > bestLen || (len === bestLen && rule.allow)) {
          bestLen = len;
          bestAllow = rule.allow;
        }
      }
    }
    out[name] = bestAllow;
  }
  return out;
}

export function validateLlmsTxtResponse(res: ProbeHttpResponse): {
  valid: boolean;
  bytes: number;
  issue: string | null;
} {
  const bytes = Buffer.byteLength(res.body, 'utf8');
  if (res.status !== 200) {
    return { valid: false, bytes, issue: `http_${res.status}` };
  }
  const ct = res.contentType.toLowerCase();
  const trimmed = res.body.trimStart();
  if (
    ct.includes('text/html') ||
    /^<!doctype\s+html/i.test(trimmed) ||
    /^<html[\s>]/i.test(trimmed)
  ) {
    return { valid: false, bytes, issue: 'html_spa_fallback' };
  }
  if (!ct.includes('text/plain') && !ct.includes('text/markdown') && !ct.includes('markdown')) {
    return { valid: false, bytes, issue: 'unexpected_content_type' };
  }
  if (bytes > LLMS_TXT_MAX_RECOMMENDED_BYTES) {
    return { valid: false, bytes, issue: 'exceeds_500kb' };
  }
  if (!/^#\s+\S/m.test(res.body)) {
    return { valid: false, bytes, issue: 'missing_markdown_h1' };
  }
  return { valid: true, bytes, issue: null };
}

export function checkHtmlStaticReadiness(html: string): {
  staticHtmlOk: boolean;
  dateMetadataOk: boolean;
} {
  const stripped = html
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  const staticHtmlOk = stripped.length >= 120;
  const dateMetadataOk =
    /"datePublished"\s*:\s*"/i.test(html) ||
    /"dateModified"\s*:\s*"/i.test(html) ||
    /property=["']article:(published_time|modified_time)["']/i.test(html) ||
    /name=["'](date|last-modified|publish_date)["']/i.test(html);
  return { staticHtmlOk, dateMetadataOk };
}

export interface SiteGeoReadinessResult {
  checkedDate: string;
  summaryStatus: GeoReadinessSummaryStatus;
  robotsStatus: number | null;
  robotsAllows: Record<string, boolean | null>;
  wafMismatchBots: string[];
  crawlerProbes: GeoCrawlerProbeItem[];
  llmsTxtStatus: number | null;
  llmsTxtUrl: string;
  llmsTxtBytes: number;
  llmsTxtValid: boolean;
  llmsTxtIssue: string | null;
  staticHtmlOk: boolean;
  dateMetadataOk: boolean;
}

export async function runGeoReadinessProbeForDomain(
  domain: string,
  opts: {
    requester?: GeoHttpRequester;
    lookup?: LookupFn;
    now?: Date;
  } = {},
): Promise<SiteGeoReadinessResult> {
  const cleanHost = domain
    .trim()
    .toLowerCase()
    .replace(/^https?:\/\//, '')
    .replace(/\/.*$/, '');
  const baseUrl = `https://${cleanHost}`;
  const request = opts.requester ?? defaultFollowPinnedRedirects;
  const checkedDate = utcDayKey(opts.now ?? new Date());
  const botNames = AI_BOT_PROBE_DEFS.map((d) => d.name);

  // 1. /robots.txt
  let robotsStatus: number | null = null;
  let robotsAllows: Record<string, boolean | null> = Object.fromEntries(
    botNames.map((n) => [n, null]),
  );
  try {
    const robotsRes = await request(
      new URL(`${baseUrl}/robots.txt`),
      { userAgent: 'ArcopsGeoReadiness/1.0', maxBytes: 64 * 1024, timeoutMs: PROBE_TIMEOUT_MS },
      opts.lookup,
    );
    robotsStatus = robotsRes.status;
    if (robotsRes.status === 200 && !robotsRes.contentType.toLowerCase().includes('text/html')) {
      robotsAllows = parseRobotsTxtForBots(robotsRes.body, botNames);
    }
  } catch {
    robotsStatus = null;
  }

  // 2. 3-purpose AI bot probes + homepage static HTML inspection
  let staticHtmlOk = false;
  let dateMetadataOk = false;
  const crawlerProbes: GeoCrawlerProbeItem[] = [];
  const wafMismatchBots: string[] = [];

  for (const def of AI_BOT_PROBE_DEFS) {
    const robotsAllowed = robotsAllows[def.name] ?? null;
    try {
      const res = await request(
        new URL(`${baseUrl}/`),
        { userAgent: def.userAgent, maxBytes: MAX_HTML_BYTES, timeoutMs: PROBE_TIMEOUT_MS },
        opts.lookup,
      );
      const cfMitigated = res.cfMitigated.toLowerCase().includes('challenge');
      const blocked = res.status === 403 || cfMitigated;
      if (def.name === 'OAI-SearchBot' && res.status === 200 && res.body) {
        const htmlCheck = checkHtmlStaticReadiness(res.body);
        staticHtmlOk = htmlCheck.staticHtmlOk;
        dateMetadataOk = htmlCheck.dateMetadataOk;
      }
      if (blocked && robotsAllowed === true) {
        wafMismatchBots.push(def.name);
      }
      crawlerProbes.push({
        name: def.name,
        purpose: def.purpose,
        critical: def.critical,
        httpStatus: res.status,
        blocked,
        cfMitigated,
        error: null,
        robotsAllowed,
      });
    } catch (err) {
      crawlerProbes.push({
        name: def.name,
        purpose: def.purpose,
        critical: def.critical,
        httpStatus: null,
        blocked: false,
        cfMitigated: false,
        error: err instanceof Error ? err.message.slice(0, 64) : 'probe_error',
        robotsAllowed,
      });
    }
  }

  // 3. Optional /llms.txt validation
  const llmsTxtUrl = `${baseUrl}/llms.txt`;
  let llmsTxtStatus: number | null = null;
  let llmsTxtBytes = 0;
  let llmsTxtValid = false;
  let llmsTxtIssue: string | null = 'unreachable';
  try {
    const llmsRes = await request(
      new URL(llmsTxtUrl),
      {
        userAgent: 'ArcopsGeoReadiness/1.0',
        maxBytes: MAX_LLMS_BYTES,
        timeoutMs: PROBE_TIMEOUT_MS,
      },
      opts.lookup,
    );
    llmsTxtStatus = llmsRes.status;
    const check = validateLlmsTxtResponse(llmsRes);
    llmsTxtBytes = check.bytes;
    llmsTxtValid = check.valid;
    llmsTxtIssue = check.issue;
  } catch {
    llmsTxtStatus = null;
    llmsTxtIssue = 'unreachable';
  }

  const criticalBlocked = crawlerProbes.some(
    (p) => p.critical && (p.blocked || p.robotsAllowed === false),
  );
  const criticalMismatch = crawlerProbes.some(
    (p) => p.critical && wafMismatchBots.includes(p.name),
  );
  const summaryStatus: GeoReadinessSummaryStatus = criticalBlocked
    ? 'critical'
    : criticalMismatch || !staticHtmlOk || wafMismatchBots.length > 0
      ? 'warning'
      : 'ok';

  return {
    checkedDate,
    summaryStatus,
    robotsStatus,
    robotsAllows,
    wafMismatchBots,
    crawlerProbes,
    llmsTxtStatus,
    llmsTxtUrl,
    llmsTxtBytes,
    llmsTxtValid,
    llmsTxtIssue,
    staticHtmlOk,
    dateMetadataOk,
  };
}

export async function runAndPersistGeoReadinessCheck(
  orgId: string,
  siteId: number,
  domain: string,
  opts: {
    requester?: GeoHttpRequester;
    lookup?: LookupFn;
    now?: Date;
    emitIssues?: boolean;
  } = {},
): Promise<SiteGeoReadinessResult> {
  const result = await runGeoReadinessProbeForDomain(domain, opts);
  const now = opts.now ?? new Date();
  const [{ systemDb }, { resolveDetectedOpsIssue, upsertDetectedOpsIssue }] = await Promise.all([
    import('@/lib/db/tenant'),
    import('@/lib/ops-issues'),
  ]);

  const persisted = await systemDb.transaction(async (tx) => {
    const ownerCheck = await tx.execute(
      sql`SELECT id FROM sites WHERE id = ${siteId} AND org_id = ${orgId} FOR SHARE`,
    );
    if ((ownerCheck as unknown as Array<{ id: number }>).length === 0) {
      return false;
    }
    await tx
      .insert(siteGeoReadinessChecks)
      .values({
        orgId,
        siteId,
        checkedDate: result.checkedDate,
        summaryStatus: result.summaryStatus,
        robotsStatus: result.robotsStatus,
        robotsAllowsJson: result.robotsAllows,
        wafMismatchBotsJson: result.wafMismatchBots,
        crawlerProbesJson: result.crawlerProbes,
        llmsTxtStatus: result.llmsTxtStatus,
        llmsTxtUrl: result.llmsTxtUrl,
        llmsTxtBytes: result.llmsTxtBytes,
        llmsTxtValid: result.llmsTxtValid,
        llmsTxtIssue: result.llmsTxtIssue,
        staticHtmlOk: result.staticHtmlOk,
        dateMetadataOk: result.dateMetadataOk,
        checkedAt: now,
      })
      .onConflictDoUpdate({
        target: [siteGeoReadinessChecks.siteId, siteGeoReadinessChecks.checkedDate],
        setWhere: eq(siteGeoReadinessChecks.orgId, orgId),
        set: {
          summaryStatus: result.summaryStatus,
          robotsStatus: result.robotsStatus,
          robotsAllowsJson: result.robotsAllows,
          wafMismatchBotsJson: result.wafMismatchBots,
          crawlerProbesJson: result.crawlerProbes,
          llmsTxtStatus: result.llmsTxtStatus,
          llmsTxtUrl: result.llmsTxtUrl,
          llmsTxtBytes: result.llmsTxtBytes,
          llmsTxtValid: result.llmsTxtValid,
          llmsTxtIssue: result.llmsTxtIssue,
          staticHtmlOk: result.staticHtmlOk,
          dateMetadataOk: result.dateMetadataOk,
          checkedAt: now,
        },
      });
    return true;
  });
  if (!persisted) return result;

  if (opts.emitIssues !== false) {
    const blockedCritical = result.crawlerProbes
      .filter((p) => p.critical && (p.blocked || p.robotsAllowed === false))
      .map((p) => p.name);
    const criticalProbes = result.crawlerProbes.filter((p) => p.critical);
    const isConfirmedHealthyProbe = (p: GeoCrawlerProbeItem) =>
      p.httpStatus !== null &&
      p.httpStatus >= 200 &&
      p.httpStatus < 300 &&
      p.error === null &&
      !p.blocked &&
      p.robotsAllowed === true;

    if (blockedCritical.length > 0) {
      await upsertDetectedOpsIssue({
        orgId,
        siteId,
        kind: 'url_probe',
        severity: 'critical',
        fingerprint: `geo:ai_search_bot_blocked:${siteId}`,
        title: `AI search crawler(s) blocked on ${domain}`,
        summary: `Critical AI search/user-fetch bots blocked or disallowed: ${blockedCritical.join(', ')}.`,
        evidenceJson: {
          metric: 'geo_ai_search_bot_blocked',
          blockedCritical,
          robotsStatus: result.robotsStatus,
        },
        verificationMode: 'instant_probe',
        now,
      });
    } else if (
      result.robotsStatus === 200 &&
      criticalProbes.length > 0 &&
      criticalProbes.every(isConfirmedHealthyProbe)
    ) {
      await resolveDetectedOpsIssue(
        orgId,
        siteId,
        `geo:ai_search_bot_blocked:${siteId}`,
        {
          ok: true,
          summary: 'All critical AI search/user-fetch crawlers confirmed HTTP 2xx and allowed.',
        },
        systemDb,
        now,
      );
    }

    const criticalMismatches = result.wafMismatchBots.filter((name) =>
      AI_BOT_PROBE_DEFS.some((d) => d.name === name && d.critical),
    );
    if (criticalMismatches.length > 0) {
      await upsertDetectedOpsIssue({
        orgId,
        siteId,
        kind: 'url_probe',
        severity: 'critical',
        fingerprint: `geo:robots_waf_mismatch:${siteId}`,
        title: `robots.txt vs WAF mismatch on ${domain}`,
        summary: `robots.txt allows ${criticalMismatches.join(', ')}, but edge WAF returned 403/challenge.`,
        evidenceJson: { metric: 'geo_robots_waf_mismatch', criticalMismatches },
        verificationMode: 'instant_probe',
        now,
      });
    } else if (
      result.robotsStatus === 200 &&
      criticalProbes.length > 0 &&
      criticalProbes.every(isConfirmedHealthyProbe)
    ) {
      await resolveDetectedOpsIssue(
        orgId,
        siteId,
        `geo:robots_waf_mismatch:${siteId}`,
        { ok: true, summary: 'No robots.txt vs WAF mismatches detected for critical AI bots.' },
        systemDb,
        now,
      );
    }
  }

  return result;
}

export async function runScheduledGeoReadinessChecks(): Promise<{
  sitesChecked: number;
  criticalCount: number;
  warningCount: number;
  failedCount: number;
}> {
  const { systemDb } = await import('@/lib/db/tenant');
  const activeSites = await systemDb
    .select({ id: sites.id, orgId: sites.orgId, domain: sites.domain })
    .from(sites)
    .where(isNull(sites.archivedAt));

  let sitesChecked = 0;
  let criticalCount = 0;
  let warningCount = 0;
  let failedCount = 0;

  for (const s of activeSites) {
    if (!s.domain || !s.domain.trim()) continue;
    try {
      const res = await runAndPersistGeoReadinessCheck(s.orgId, s.id, s.domain);
      sitesChecked += 1;
      if (res.summaryStatus === 'critical') criticalCount += 1;
      else if (res.summaryStatus === 'warning') warningCount += 1;
    } catch {
      failedCount += 1;
    }
  }
  return { sitesChecked, criticalCount, warningCount, failedCount };
}
