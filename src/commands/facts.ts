import { readFileSync } from 'node:fs';
import { basename, extname } from 'node:path';
import { resolveAuth } from '../config';
import { apiGet, apiPost } from '../api';
import { detectOutputFormat, error, info, printJson, printTable, success, warn } from '../output';
import { resolveSiteOrExit } from '../lib/site-resolve';

export type DerivedFactEntry = {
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

export type PolicyFactEntry = {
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
  derived: DerivedFactEntry[];
  policies: PolicyFactEntry[];
  has_stale_policies: boolean;
};

export type PushFactInput = {
  slug: string;
  title: string;
  body_md?: string;
  frontmatter?: Record<string, unknown>;
  stale_after?: string;
  source_commit_sha?: string;
};

function slugifyFileStem(filePath: string): string {
  const ext = extname(filePath);
  const stem = basename(filePath, ext).toLowerCase();
  const clean = stem.replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '');
  return clean || 'fact';
}

export function parseFactsPushFile(filePath: string, commitOverride?: string): {
  source_commit_sha?: string;
  facts: PushFactInput[];
} {
  const raw = readFileSync(filePath, 'utf8');
  const trimmed = raw.trim();
  const ext = extname(filePath).toLowerCase();

  if (
    ext === '.json' ||
    (ext !== '.md' && ext !== '.markdown' && (trimmed.startsWith('{') || trimmed.startsWith('[')))
  ) {
    const parsed = JSON.parse(raw) as unknown;
    if (Array.isArray(parsed)) {
      return {
        ...(commitOverride ? { source_commit_sha: commitOverride } : {}),
        facts: parsed as PushFactInput[],
      };
    }
    if (parsed && typeof parsed === 'object') {
      const obj = parsed as { source_commit_sha?: unknown; facts?: unknown; slug?: unknown; title?: unknown };
      if (Array.isArray(obj.facts)) {
        const sha =
          commitOverride ??
          (typeof obj.source_commit_sha === 'string' && obj.source_commit_sha.trim()
            ? obj.source_commit_sha.trim()
            : undefined);
        return {
          ...(sha ? { source_commit_sha: sha } : {}),
          facts: obj.facts as PushFactInput[],
        };
      }
      if (typeof obj.slug === 'string' && typeof obj.title === 'string') {
        return {
          ...(commitOverride ? { source_commit_sha: commitOverride } : {}),
          facts: [obj as PushFactInput],
        };
      }
    }
    throw new Error('JSON file must contain { facts: [...] }, a fact array, or { slug, title }.');
  }

  // Markdown fallback: derive slug from filename, title from first `# Heading` or slug.
  const headingMatch = raw.match(/^#\s+(.+)$/m);
  const slug = slugifyFileStem(filePath);
  const title = headingMatch?.[1]?.trim() || slug;
  return {
    ...(commitOverride ? { source_commit_sha: commitOverride } : {}),
    facts: [
      {
        slug,
        title,
        body_md: raw,
      },
    ],
  };
}

export async function show(args: {
  site?: string;
  token?: string;
  api?: string;
  output?: string;
}) {
  const auth = resolveAuth(args);
  const site = await resolveSiteOrExit(args.site ?? '', auth);
  const sheet = await apiGet<SiteFactSheetPayload>(`/api/sites/${site.id}/facts`, {
    api: auth.api,
    token: auth.token,
  });

  const fmt = detectOutputFormat(args.output);
  if (fmt === 'json') return printJson(sheet);

  if (sheet.has_stale_policies) {
    warn(`Site ${site.domain} has stale policy cards — review and update stale_after dates.`);
  }
  info(
    `Product Fact Sheet (${site.domain}): ${sheet.derived.length} derived fact(s), ${sheet.policies.length} policy card(s)`,
  );

  if (sheet.derived.length > 0) {
    printTable(
      sheet.derived.map((d) => ({
        slug: d.slug,
        title: d.title,
        commit: d.source_commit_sha ? d.source_commit_sha.slice(0, 8) : '—',
        stale: d.is_stale ? 'STALE' : 'ok',
        updated_at: d.updated_at,
      })),
      ['slug', 'title', 'commit', 'stale', 'updated_at'],
    );
  }
  if (sheet.policies.length > 0) {
    printTable(
      sheet.policies.map((p) => ({
        slug: p.slug,
        title: p.title,
        stale_after: p.stale_after ?? '—',
        status: p.is_stale ? 'STALE' : 'fresh',
        updated_by: p.updated_by_email ?? '—',
      })),
      ['slug', 'title', 'stale_after', 'status', 'updated_by'],
    );
  }
}

export async function push(args: {
  site?: string;
  file?: string;
  commit?: string;
  token?: string;
  api?: string;
  output?: string;
}) {
  const auth = resolveAuth(args);
  const site = await resolveSiteOrExit(args.site ?? '', auth);
  const filePath = args.file?.trim();
  if (!filePath) {
    error('--file <path> is required: arcops facts push <site> --file <path>');
    process.exit(2);
  }

  let payload: { source_commit_sha?: string; facts: PushFactInput[] };
  try {
    payload = parseFactsPushFile(filePath, args.commit?.trim() || undefined);
  } catch (err) {
    error(`Could not parse facts file ${filePath}: ${(err as Error).message}`);
    process.exit(2);
  }
  if (payload.facts.length === 0) {
    error(`No facts found in ${filePath}.`);
    process.exit(2);
  }

  const result = await apiPost<{
    pushed: number;
    created: number;
    updated: number;
    unchanged: number;
    fact_sheet: SiteFactSheetPayload;
  }>(`/api/sites/${site.id}/facts/push`, {
    api: auth.api,
    token: auth.token,
    body: payload,
  });

  const fmt = detectOutputFormat(args.output);
  if (fmt === 'json') return printJson(result);
  success(
    `Pushed ${result.pushed} fact(s) to ${site.domain} (created=${result.created}, updated=${result.updated}, unchanged=${result.unchanged}).`,
  );
}
