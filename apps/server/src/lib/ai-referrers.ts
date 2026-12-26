import { sql, type SQL } from 'drizzle-orm';

export type AiEngineKey =
  | 'chatgpt'
  | 'perplexity'
  | 'claude'
  | 'gemini'
  | 'copilot'
  | 'deepseek'
  | 'grok'
  | 'other_ai';

export interface AiReferrerCatalogEntry {
  engine: AiEngineKey;
  label: string;
  exactHosts: readonly string[];
  suffixHosts: readonly string[];
  utmSources: readonly string[];
}

export const AI_REFERRER_CATALOG: readonly AiReferrerCatalogEntry[] = [
  {
    engine: 'chatgpt',
    label: 'ChatGPT',
    exactHosts: ['chatgpt.com', 'chat.openai.com', 'oaistatic.com'],
    suffixHosts: ['.chatgpt.com'],
    utmSources: ['chatgpt.com', 'chatgpt', 'openai'],
  },
  {
    engine: 'perplexity',
    label: 'Perplexity',
    exactHosts: ['perplexity.ai', 'labs.perplexity.ai', 'www.perplexity.ai'],
    suffixHosts: ['.perplexity.ai'],
    utmSources: ['perplexity', 'perplexity.ai'],
  },
  {
    engine: 'claude',
    label: 'Claude',
    exactHosts: ['claude.ai', 'www.claude.ai'],
    suffixHosts: ['.claude.ai'],
    utmSources: ['claude', 'claude.ai', 'anthropic'],
  },
  {
    engine: 'gemini',
    label: 'Gemini',
    exactHosts: ['gemini.google.com', 'bard.google.com', 'aistudio.google.com'],
    suffixHosts: [],
    utmSources: ['gemini', 'gemini.google.com', 'bard.google.com'],
  },
  {
    engine: 'copilot',
    label: 'Copilot',
    exactHosts: ['copilot.microsoft.com', 'edgeservices.bing.com'],
    suffixHosts: [],
    utmSources: ['copilot', 'copilot.microsoft.com'],
  },
  {
    engine: 'deepseek',
    label: 'DeepSeek',
    exactHosts: ['chat.deepseek.com', 'deepseek.com', 'www.deepseek.com'],
    suffixHosts: ['.deepseek.com'],
    utmSources: ['deepseek', 'chat.deepseek.com'],
  },
  {
    engine: 'grok',
    label: 'Grok',
    exactHosts: ['grok.com', 'www.grok.com', 'x.ai'],
    suffixHosts: ['.grok.com'],
    utmSources: ['grok', 'grok.com'],
  },
  {
    engine: 'other_ai',
    label: 'Other AI',
    exactHosts: [
      'you.com',
      'www.you.com',
      'phind.com',
      'www.phind.com',
      'poe.com',
      'www.poe.com',
      'meta.ai',
      'www.meta.ai',
      'kimi.moonshot.cn',
      'doubao.com',
      'www.doubao.com',
      'yuanbao.tencent.com',
      'kagi.com',
      'assistant.kagi.com',
    ],
    suffixHosts: [],
    utmSources: ['you.com', 'phind', 'poe', 'meta.ai', 'kimi', 'doubao', 'yuanbao'],
  },
] as const;

export const AI_ENGINE_LABELS: Record<AiEngineKey, string> = Object.fromEntries(
  AI_REFERRER_CATALOG.map((entry) => [entry.engine, entry.label]),
) as Record<AiEngineKey, string>;

function normalizeToken(raw: string | null | undefined): string | null {
  if (!raw || typeof raw !== 'string') return null;
  let value = raw.trim().toLowerCase();
  if (!value) return null;
  if (/^https?:\/\//i.test(value)) {
    try {
      value = new URL(value).hostname.toLowerCase();
    } catch {
      return null;
    }
  }
  value = value.replace(/\/.*$/, '').replace(/:\d+$/, '').replace(/\.+$/, '');
  return value || null;
}

/**
 * Deterministic classifier mapping either `referrer_domain` or `utm_source`
 * into a canonical AI answer engine key (deduplicated: utm_source takes
 * precedence only when it explicitly identifies an engine; otherwise falls
 * back to referrer_domain).
 */
export function classifyAiReferrer(
  referrerDomain: string | null | undefined,
  utmSource?: string | null | undefined,
): AiEngineKey | null {
  const utm = normalizeToken(utmSource);
  if (utm) {
    for (const entry of AI_REFERRER_CATALOG) {
      if (entry.utmSources.includes(utm)) return entry.engine;
    }
  }
  const host = normalizeToken(referrerDomain);
  if (host) {
    for (const entry of AI_REFERRER_CATALOG) {
      if (entry.exactHosts.includes(host)) return entry.engine;
      if (entry.suffixHosts.some((suffix) => host.endsWith(suffix))) return entry.engine;
    }
  }
  return null;
}

/**
 * Returns a parameterized SQL `CASE WHEN ... THEN '<engine>' ... ELSE NULL END`
 * expression classifying each row's (referrer_domain, utm_source) into an AI
 * engine key, checking `utm_source` across all engines before `referrer_domain`
 * to match `classifyAiReferrer()`.
 */
export function buildAiEngineCaseSql(referrerColSql: SQL, utmColSql: SQL): SQL {
  const utmBranches = AI_REFERRER_CATALOG.filter((e) => e.utmSources.length > 0).map((entry) => {
    const utms = entry.utmSources.map((u) => sql`${u}`);
    return sql`WHEN LOWER(COALESCE(${utmColSql}, '')) IN (${sql.join(utms, sql`, `)}) THEN ${entry.engine}`;
  });
  const hostBranches = AI_REFERRER_CATALOG.map((entry) => {
    const parts: SQL[] = [];
    if (entry.exactHosts.length > 0) {
      const hosts = entry.exactHosts.map((h) => sql`${h}`);
      parts.push(sql`LOWER(COALESCE(${referrerColSql}, '')) IN (${sql.join(hosts, sql`, `)})`);
    }
    for (const suffix of entry.suffixHosts) {
      parts.push(sql`LOWER(COALESCE(${referrerColSql}, '')) LIKE ${`%${suffix}`}`);
    }
    return sql`WHEN (${sql.join(parts, sql` OR `)}) THEN ${entry.engine}`;
  });
  return sql`(CASE ${sql.join([...utmBranches, ...hostBranches], sql` `)} ELSE NULL END)`;
}

/**
 * Returns a parameterized SQL boolean expression matching any row whose
 * `referrer_domain` or `utm_source` belongs to `AI_REFERRER_CATALOG`.
 */
export function buildAiMatchConditionSql(referrerColSql: SQL, utmColSql: SQL): SQL {
  return sql`(${buildAiEngineCaseSql(referrerColSql, utmColSql)} IS NOT NULL)`;
}
