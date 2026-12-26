import { z } from 'zod';

import type { SiteGitPageMappingProvenance, SiteGitPageMappingRecord } from '@/db/schema';
import { deriveNewPageSourcePath } from '@/lib/github-repo-detect';

const GITHUB_OWNER_OR_REPOSITORY = /^[A-Za-z0-9_.-]+$/;
const GIT_REF = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,199}$/;

export type RepositoryAuthority =
  | 'binding'
  | 'durable_approval'
  | 'binding_inactive'
  | 'denied'
  | 'archived';

export function repositoryAuthority(input: {
  durableApproval: boolean;
  bindingActive: boolean;
  archived: boolean;
}): RepositoryAuthority {
  if (input.archived) return 'archived';
  if (!input.bindingActive) return 'binding_inactive';
  return input.durableApproval ? 'durable_approval' : 'denied';
}

export function isRepositoryAuthorityAllowed(authority: RepositoryAuthority): boolean {
  return authority === 'binding' || authority === 'durable_approval';
}

export function normalizeGithubRepository(value: string): string {
  const url = new URL(value);
  if (
    url.protocol !== 'https:' ||
    url.hostname !== 'github.com' ||
    url.username ||
    url.password ||
    url.search ||
    url.hash
  ) {
    throw new Error('Repository must be a credential-free HTTPS GitHub URL.');
  }
  const segments = url.pathname.split('/').filter(Boolean);
  if (segments.length !== 2)
    throw new Error('Repository URL must contain one owner and repository.');
  const owner = segments[0];
  const repository = segments[1].replace(/\.git$/, '');
  if (!GITHUB_OWNER_OR_REPOSITORY.test(owner) || !GITHUB_OWNER_OR_REPOSITORY.test(repository)) {
    throw new Error('Repository owner or name contains unsupported characters.');
  }
  return `https://github.com/${owner}/${repository}.git`;
}

function normalizePageUrl(value: string): string {
  const url = new URL(value);
  if (
    url.protocol !== 'https:' ||
    url.username ||
    url.password ||
    url.port ||
    url.search ||
    url.hash
  ) {
    throw new Error('Page URL must use standard HTTPS without credentials, query, or fragment.');
  }
  url.hostname = url.hostname.toLowerCase();
  if (url.pathname !== '/') url.pathname = url.pathname.replace(/\/+$/, '');
  return url.toString();
}

const repositoryUrlSchema = z
  .string()
  .trim()
  .min(1)
  .max(500)
  .transform((value, context) => {
    try {
      return normalizeGithubRepository(value);
    } catch (error) {
      context.addIssue({
        code: 'custom',
        message: error instanceof Error ? error.message : 'Invalid GitHub repository URL.',
      });
      return z.NEVER;
    }
  });

const pageUrlSchema = z
  .string()
  .trim()
  .min(1)
  .max(2_000)
  .transform((value, context) => {
    try {
      return normalizePageUrl(value);
    } catch (error) {
      context.addIssue({
        code: 'custom',
        message: error instanceof Error ? error.message : 'Invalid page URL.',
      });
      return z.NEVER;
    }
  });

const pageMappingProvenanceSchema = z.enum(['probe', 'derived', 'user']);

const sourcePathSchema = z
  .string()
  .trim()
  .min(1)
  .max(240)
  .refine(
    (value) =>
      !value.startsWith('/') &&
      !value.startsWith('./') &&
      !value.includes('..') &&
      !value.includes('\\') &&
      !value.includes('\n') &&
      !value.includes('//') &&
      (!value.includes('*') || (value.endsWith('/**') && !value.slice(0, -3).includes('*'))),
    'Source paths must be repository-relative files or directory/** patterns.',
  );

const verificationCommandSchema = z
  .string()
  .trim()
  .min(1)
  .max(500)
  .refine(
    (value) => !value.includes('\n') && !value.includes('\r') && !value.includes('\0'),
    'Verification commands must contain one line.',
  );

const commitHeaderSchema = z
  .string()
  .trim()
  .toLowerCase()
  .regex(/^[a-z0-9][a-z0-9-]{0,99}$/, 'Commit header must be a lowercase HTTP header name.');

export const releaseContractInputSchema = z
  .object({
    schema_version: z.literal(1).default(1),
    mode: z.literal('github_merge').default('github_merge'),
    production_url: pageUrlSchema,
    commit_header: commitHeaderSchema,
  })
  .strict();

export type ReleaseContractInput = z.infer<typeof releaseContractInputSchema>;

export const siteGitSourceInputSchema = z
  .object({
    repository_url: repositoryUrlSchema,
    ref: z.string().trim().regex(GIT_REF, 'Ref contains unsupported characters.'),
    ref_type: z.enum(['branch', 'commit']).default('branch'),
    verification_commands: z.array(verificationCommandSchema).min(1).max(10),
    page_mappings: z
      .array(
        z
          .object({
            page_url: pageUrlSchema,
            source_paths: z.array(sourcePathSchema).min(1).max(20),
            provenance: pageMappingProvenanceSchema.optional(),
          })
          .strict(),
      )
      .max(100),
    release_contract: releaseContractInputSchema.nullable().default(null),
  })
  .strict()
  .superRefine((value, context) => {
    if (value.ref_type === 'commit' && !/^[a-f0-9]{40}([a-f0-9]{24})?$/.test(value.ref)) {
      context.addIssue({
        code: 'custom',
        path: ['ref'],
        message: 'Commit refs must be a full 40 or 64 character hexadecimal object ID.',
      });
    }
    if (
      value.ref_type === 'branch' &&
      (value.ref.includes('..') ||
        value.ref.includes('//') ||
        value.ref.includes('@{') ||
        value.ref.endsWith('/') ||
        value.ref.endsWith('.') ||
        value.ref.endsWith('.lock'))
    ) {
      context.addIssue({
        code: 'custom',
        path: ['ref'],
        message: 'Branch ref is not a valid frozen Git reference.',
      });
    }
    const pages = new Set<string>();
    value.page_mappings.forEach((mapping, index) => {
      if (pages.has(mapping.page_url)) {
        context.addIssue({
          code: 'custom',
          path: ['page_mappings', index, 'page_url'],
          message: 'Each page URL can be mapped only once.',
        });
      }
      pages.add(mapping.page_url);
    });
  });

export type SiteGitSourceInput = z.infer<typeof siteGitSourceInputSchema>;

export function pageUrlBelongsToDomain(pageUrl: string, domain: string): boolean {
  try {
    const pageHost = new URL(pageUrl).hostname.toLowerCase().replace(/^www\./, '');
    const siteHost = domain
      .trim()
      .toLowerCase()
      .replace(/^www\./, '');
    return pageHost === siteHost;
  } catch {
    return false;
  }
}

export function sourceMappingForPage(
  mappings: SiteGitSourceInput['page_mappings'],
  pageUrl: string,
): SiteGitSourceInput['page_mappings'][number] | null {
  let normalized: string;
  try {
    normalized = normalizePageUrl(pageUrl);
  } catch {
    return null;
  }
  return mappings.find((mapping) => mapping.page_url === normalized) ?? null;
}

export function isExactFileSourceMapping(
  mapping: SiteGitSourceInput['page_mappings'][number],
): boolean {
  return mapping.source_paths.length === 1 && !mapping.source_paths[0]!.endsWith('/**');
}

export function pageMappingProvenance(
  mapping: SiteGitPageMappingRecord,
): SiteGitPageMappingProvenance {
  return mapping.provenance ?? 'probe';
}

function pageMappingIdentity(value: string): string {
  try {
    const url = new URL(value);
    const hostname = url.hostname.toLowerCase().replace(/^www\./, '');
    const pathname = url.pathname === '/' ? '/' : url.pathname.replace(/\/+$/, '');
    return `${hostname}${pathname}`;
  } catch {
    return value.trim().toLowerCase();
  }
}

export type AgentMappingPersistError =
  | { code: 'page_mapping_already_exists'; pageUrl: string }
  | { code: 'derived_mapping_must_be_exact_file'; pageUrl: string }
  | { code: 'derived_mapping_provenance_required'; pageUrl: string };

export function agentMappingPersistViolation(
  existing: SiteGitPageMappingRecord[],
  candidate: SiteGitPageMappingRecord,
): AgentMappingPersistError | null {
  const targetIdentity = pageMappingIdentity(candidate.pageUrl);
  if (existing.some((mapping) => pageMappingIdentity(mapping.pageUrl) === targetIdentity)) {
    return { code: 'page_mapping_already_exists', pageUrl: candidate.pageUrl };
  }
  if (pageMappingProvenance(candidate) !== 'derived') {
    return { code: 'derived_mapping_provenance_required', pageUrl: candidate.pageUrl };
  }
  if (
    candidate.sourcePaths.length !== 1 ||
    candidate.sourcePaths[0]!.endsWith('/**') ||
    candidate.sourcePaths[0]!.includes('*')
  ) {
    return { code: 'derived_mapping_must_be_exact_file', pageUrl: candidate.pageUrl };
  }
  return null;
}

export function deriveNewPageMapping(
  mappings: SiteGitSourceInput['page_mappings'],
  pageUrl: string,
): SiteGitSourceInput['page_mappings'][number] | null {
  let normalized: string;
  try {
    normalized = normalizePageUrl(pageUrl);
  } catch {
    return null;
  }
  const homepage = mappings.find((mapping) => {
    try {
      return new URL(mapping.page_url).pathname === '/';
    } catch {
      return false;
    }
  });
  const template = homepage?.source_paths.length === 1 ? homepage.source_paths[0] : null;
  if (!template) return null;
  let pathname: string;
  try {
    pathname = new URL(normalized).pathname;
  } catch {
    return null;
  }
  const sourcePath = deriveNewPageSourcePath(template, pathname);
  if (!sourcePath || sourcePath.length > 240) return null;
  return { page_url: normalized, source_paths: [sourcePath], provenance: 'derived' };
}

const PROBE_MESSAGE_DIRS = ['messages', 'locales', 'i18n', 'lang'];
const PROBE_FORBIDDEN =
  /(^|\/)(\.github\/|\.env|bun\.lockb?$|package-lock\.json$|pnpm-lock\.yaml$|yarn\.lock$)/;

export function probeExistingPageMapping(input: {
  mappings: SiteGitSourceInput['page_mappings'];
  treePaths: string[];
  pageUrl: string;
  languageCode?: string | null;
}): SiteGitSourceInput['page_mappings'][number] | null {
  let normalized: string;
  let pathname: string;
  try {
    normalized = normalizePageUrl(input.pageUrl);
    pathname = new URL(normalized).pathname;
  } catch {
    return null;
  }
  const homepage = input.mappings.find((mapping) => {
    try {
      return new URL(mapping.page_url).pathname === '/';
    } catch {
      return false;
    }
  });
  const template = homepage?.source_paths.length === 1 ? homepage.source_paths[0] : null;
  if (!template) return null;
  const routeFile = deriveNewPageSourcePath(template, pathname);
  const tree = new Set(input.treePaths);
  if (!routeFile || !tree.has(routeFile) || PROBE_FORBIDDEN.test(routeFile)) return null;

  const slug = pathname.split('/').filter(Boolean).join('-');
  const language = (input.languageCode ?? 'en').trim().toLowerCase().split('-')[0] || 'en';
  const routerIndex = template.search(/(^|\/)(app|pages|src)\//);
  const appRoot = routerIndex > 0 ? template.slice(0, routerIndex + 1) : '';
  const companions = input.treePaths.filter((path) => {
    if (!path.startsWith(appRoot) || PROBE_FORBIDDEN.test(path)) return false;
    const segments = path.slice(appRoot.length).split('/');
    const file = segments.at(-1) ?? '';
    const dir = segments.at(-2) ?? '';
    const parent = segments.at(-3) ?? '';
    if (dir.toLowerCase() !== language || !PROBE_MESSAGE_DIRS.includes(parent.toLowerCase())) {
      return false;
    }
    const base = file.replace(/\.(json|ya?ml|ts|js)$/, '');
    return base !== file && slug.length > 0 && (base === slug || base.endsWith(`-${slug}`));
  });
  const sourcePaths = [routeFile, ...(companions.length <= 2 ? companions.sort() : [])];
  return { page_url: normalized, source_paths: sourcePaths, provenance: 'probe' };
}
