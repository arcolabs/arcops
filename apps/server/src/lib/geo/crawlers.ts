import { sql } from 'drizzle-orm';
import {
  siteAiCrawlerDaily,
  type GeoBotPurpose,
  type GeoBotVerification,
  type GeoCrawlerSource,
} from '@/db/schema';
import { systemDb } from '@/lib/db/tenant';

export interface ClassifiedAiBot {
  botName: string;
  purpose: GeoBotPurpose;
}

const BOT_PATTERNS: readonly { pattern: RegExp; botName: string; purpose: GeoBotPurpose }[] = [
  { pattern: /oai-searchbot/i, botName: 'OAI-SearchBot', purpose: 'ai_search' },
  { pattern: /chatgpt-user/i, botName: 'ChatGPT-User', purpose: 'user_fetch' },
  { pattern: /gptbot/i, botName: 'GPTBot', purpose: 'training' },
  { pattern: /perplexity-user/i, botName: 'Perplexity-User', purpose: 'user_fetch' },
  { pattern: /perplexitybot/i, botName: 'PerplexityBot', purpose: 'ai_search' },
  { pattern: /claude-searchbot/i, botName: 'Claude-SearchBot', purpose: 'ai_search' },
  { pattern: /claude-user/i, botName: 'Claude-User', purpose: 'user_fetch' },
  { pattern: /claudebot|anthropic-ai/i, botName: 'ClaudeBot', purpose: 'training' },
  { pattern: /google-extended/i, botName: 'Google-Extended', purpose: 'training' },
  { pattern: /applebot-extended/i, botName: 'Applebot-Extended', purpose: 'training' },
  { pattern: /bytespider/i, botName: 'Bytespider', purpose: 'training' },
  { pattern: /ccbot/i, botName: 'CCBot', purpose: 'training' },
  { pattern: /deepseekbot/i, botName: 'DeepSeekBot', purpose: 'ai_search' },
  { pattern: /meta-externalagent/i, botName: 'Meta-ExternalAgent', purpose: 'training' },
];

export function classifyAiBotUserAgent(userAgentOrName: string): ClassifiedAiBot | null {
  if (!userAgentOrName) return null;
  for (const entry of BOT_PATTERNS) {
    if (entry.pattern.test(userAgentOrName)) {
      return { botName: entry.botName, purpose: entry.purpose };
    }
  }
  return null;
}

export function normalizePathPrefix(rawPath: string | null | undefined): string {
  if (!rawPath || typeof rawPath !== 'string') return '/';
  const cleaned = rawPath.split('?')[0]?.split('#')[0]?.trim() || '/';
  if (!cleaned.startsWith('/')) return '/';
  const segments = cleaned.split('/').filter(Boolean);
  if (segments.length === 0) return '/';
  const first = segments[0]!.toLowerCase().slice(0, 64);
  return `/${first}`;
}

function ipv4ToInt(ip: string): number | null {
  const parts = ip.trim().split('.');
  if (parts.length !== 4) return null;
  let num = 0;
  for (const part of parts) {
    if (!/^\d+$/.test(part)) return null;
    const octet = Number(part);
    if (octet < 0 || octet > 255) return null;
    num = (num << 8) + octet;
  }
  return num >>> 0;
}

export function isIpv4InCidr(ip: string, cidr: string): boolean {
  const [net, prefixStr] = cidr.split('/');
  if (!net || !prefixStr) return false;
  const ipNum = ipv4ToInt(ip);
  const netNum = ipv4ToInt(net);
  const prefix = Number(prefixStr);
  if (ipNum === null || netNum === null || !Number.isInteger(prefix) || prefix < 0 || prefix > 32) {
    return false;
  }
  if (prefix === 0) return true;
  const mask = (~0 << (32 - prefix)) >>> 0;
  return (ipNum & mask) === (netNum & mask);
}

const OFFICIAL_IP_FEEDS: Record<string, string> = {
  'OAI-SearchBot': 'https://openai.com/searchbot.json',
  'ChatGPT-User': 'https://openai.com/chatgpt-user.json',
  GPTBot: 'https://openai.com/gptbot.json',
  PerplexityBot: 'https://www.perplexity.ai/perplexitybot.json',
  'Perplexity-User': 'https://www.perplexity.ai/perplexity-user.json',
};

const ipFeedCache = new Map<string, { cidrs: string[]; expiresAt: number }>();
const IP_CACHE_TTL_MS = 24 * 60 * 60 * 1000;

async function fetchOfficialCidrs(botName: string): Promise<string[]> {
  const feedUrl = OFFICIAL_IP_FEEDS[botName];
  if (!feedUrl) return [];
  const cached = ipFeedCache.get(botName);
  if (cached && cached.expiresAt > Date.now()) return cached.cidrs;

  try {
    const res = await fetch(feedUrl, { signal: AbortSignal.timeout(4_000) });
    if (!res.ok) return cached?.cidrs ?? [];
    const json = (await res.json()) as {
      prefixes?: Array<{ ipv4Prefix?: string; ipv6Prefix?: string }>;
    };
    const cidrs = (json.prefixes ?? [])
      .map((p) => p.ipv4Prefix)
      .filter((c): c is string => typeof c === 'string' && c.includes('/'));
    ipFeedCache.set(botName, { cidrs, expiresAt: Date.now() + IP_CACHE_TTL_MS });
    return cidrs;
  } catch {
    return cached?.cidrs ?? [];
  }
}

export async function verifyBotIp(
  botName: string,
  ip: string | null | undefined,
  edgeVerifiedFlag?: boolean,
): Promise<GeoBotVerification> {
  if (edgeVerifiedFlag) return 'edge_verified';
  if (!ip) return 'ua_only';
  if (ip.includes(':')) return 'ua_only'; // IPv6 CIDR matching kept fail-soft as ua_only
  const cidrs = await fetchOfficialCidrs(botName);
  if (cidrs.length === 0) return 'ua_only';
  return cidrs.some((cidr) => isIpv4InCidr(ip, cidr)) ? 'official_ip' : 'ua_only';
}

export interface CrawlerHitInput {
  date: string; // YYYY-MM-DD
  userAgent: string;
  path?: string | null;
  statusCode: number;
  bytes?: number;
  ip?: string | null;
  edgeVerified?: boolean;
  count?: number;
}

export async function ingestAiCrawlerHits(
  orgId: string,
  siteId: number,
  hits: readonly CrawlerHitInput[],
  source: GeoCrawlerSource = 'edge_ingest',
): Promise<{ accepted: number; ignored: number; upsertedRows: number }> {
  type Bucket = {
    date: string;
    botName: string;
    botPurpose: GeoBotPurpose;
    verification: GeoBotVerification;
    pathPrefix: string;
    requests: number;
    status2xx: number;
    status3xx: number;
    status4xx: number;
    status5xx: number;
    bytesServed: number;
  };
  const buckets = new Map<string, Bucket>();
  let accepted = 0;
  let ignored = 0;

  for (const hit of hits) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(hit.date)) {
      ignored += 1;
      continue;
    }
    const bot = classifyAiBotUserAgent(hit.userAgent);
    if (!bot) {
      ignored += 1;
      continue;
    }
    const count =
      typeof hit.count === 'number' && Number.isFinite(hit.count) && hit.count > 0
        ? Math.min(Math.floor(hit.count), 1_000_000)
        : 1;
    const verification = await verifyBotIp(bot.botName, hit.ip, hit.edgeVerified);
    const pathPrefix = normalizePathPrefix(hit.path);
    const status = Number(hit.statusCode) || 0;
    const bytes =
      typeof hit.bytes === 'number' && Number.isFinite(hit.bytes) && hit.bytes > 0
        ? Math.floor(hit.bytes)
        : 0;
    const key = `${hit.date}|${bot.botName}|${verification}|${pathPrefix}`;
    let b = buckets.get(key);
    if (!b) {
      b = {
        date: hit.date,
        botName: bot.botName,
        botPurpose: bot.purpose,
        verification,
        pathPrefix,
        requests: 0,
        status2xx: 0,
        status3xx: 0,
        status4xx: 0,
        status5xx: 0,
        bytesServed: 0,
      };
      buckets.set(key, b);
    }
    b.requests += count;
    if (status >= 200 && status < 300) b.status2xx += count;
    else if (status >= 300 && status < 400) b.status3xx += count;
    else if (status >= 400 && status < 500) b.status4xx += count;
    else if (status >= 500 && status < 600) b.status5xx += count;
    b.bytesServed += bytes;
    accepted += 1;
  }

  const upsertedRows = await systemDb.transaction(async (tx) => {
    const ownerCheck = await tx.execute(
      sql`SELECT id FROM sites WHERE id = ${siteId} AND org_id = ${orgId} FOR SHARE`,
    );
    if ((ownerCheck as unknown as Array<{ id: number }>).length === 0) {
      return 0;
    }
    let count = 0;
    for (const b of buckets.values()) {
      const updated = await tx
        .insert(siteAiCrawlerDaily)
        .values({
          orgId,
          siteId,
          date: b.date,
          botName: b.botName,
          botPurpose: b.botPurpose,
          verification: b.verification,
          source,
          pathPrefix: b.pathPrefix,
          requests: b.requests,
          status2xx: b.status2xx,
          status3xx: b.status3xx,
          status4xx: b.status4xx,
          status5xx: b.status5xx,
          bytesServed: b.bytesServed,
          updatedAt: new Date(),
        })
        .onConflictDoUpdate({
          target: [
            siteAiCrawlerDaily.siteId,
            siteAiCrawlerDaily.date,
            siteAiCrawlerDaily.botName,
            siteAiCrawlerDaily.verification,
            siteAiCrawlerDaily.source,
            siteAiCrawlerDaily.pathPrefix,
          ],
          setWhere: sql`${siteAiCrawlerDaily.orgId} = ${orgId}`,
          set: {
            requests: sql`${siteAiCrawlerDaily.requests} + ${b.requests}`,
            status2xx: sql`${siteAiCrawlerDaily.status2xx} + ${b.status2xx}`,
            status3xx: sql`${siteAiCrawlerDaily.status3xx} + ${b.status3xx}`,
            status4xx: sql`${siteAiCrawlerDaily.status4xx} + ${b.status4xx}`,
            status5xx: sql`${siteAiCrawlerDaily.status5xx} + ${b.status5xx}`,
            bytesServed: sql`${siteAiCrawlerDaily.bytesServed} + ${b.bytesServed}`,
            updatedAt: new Date(),
          },
        })
        .returning({ id: siteAiCrawlerDaily.id });
      if (updated.length > 0) count += 1;
    }
    return count;
  });

  return { accepted, ignored, upsertedRows };
}
