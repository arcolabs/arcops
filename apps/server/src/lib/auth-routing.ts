import { workspacePath } from '@/lib/workspace-path';
import type { ShareAttributionParams } from '@/lib/share-attribution';
import { SHARE_ATTRIBUTION_KEYS } from '@/lib/share-attribution';

const AUTH_RETURN_BASE = 'https://arcops.local';
const MAX_RETURN_TO_LENGTH = 2_048;
const AUTH_CONTROL_PATHS = new Set(['/auth/continue', '/login', '/select-workspace']);

type WorkspaceReference = {
  slug: string;
};

export function normalizeAuthReturnTo(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const candidate = value.trim();
  if (
    !candidate ||
    candidate.length > MAX_RETURN_TO_LENGTH ||
    !candidate.startsWith('/') ||
    candidate.includes('\\')
  ) {
    return undefined;
  }

  try {
    const url = new URL(candidate, AUTH_RETURN_BASE);
    if (url.origin !== AUTH_RETURN_BASE) return undefined;
    if (!url.pathname.startsWith('/') || url.pathname.startsWith('//')) return undefined;
    const isAuthControlPath = [...AUTH_CONTROL_PATHS].some(
      (path) => url.pathname === path || url.pathname.startsWith(`${path}/`),
    );
    if (isAuthControlPath || url.pathname === '/api' || url.pathname.startsWith('/api/')) {
      return undefined;
    }
    return `${url.pathname}${url.search}${url.hash}`;
  } catch {
    return undefined;
  }
}

export function authContinueHref(
  input: {
    returnTo?: unknown;
    orgInvite?: string;
    share?: ShareAttributionParams | null;
  } = {},
): string {
  const search = new URLSearchParams();
  const returnTo = normalizeAuthReturnTo(input.returnTo);
  if (returnTo) search.set('returnTo', returnTo);
  if (input.orgInvite) search.set('orgInvite', input.orgInvite);
  if (input.share) {
    for (const key of SHARE_ATTRIBUTION_KEYS) {
      const value = input.share[key];
      if (value) search.set(key, value);
    }
  }
  const query = search.toString();
  return `/auth/continue${query ? `?${query}` : ''}`;
}

export function loginHref(returnTo?: unknown): string {
  const normalized = normalizeAuthReturnTo(returnTo);
  if (!normalized) return '/login';
  return `/login?returnTo=${encodeURIComponent(normalized)}`;
}

export function readyWorkspaceDestination(input: {
  activeWorkspace: WorkspaceReference;
  workspaces: readonly WorkspaceReference[];
  returnTo?: unknown;
}): string {
  const fallback = workspacePath(input.activeWorkspace.slug, '/overview');
  const returnTo = normalizeAuthReturnTo(input.returnTo);
  if (!returnTo) return fallback;

  const targetWorkspaceSlug = workspaceSlugFromReturnTo(returnTo);
  if (
    targetWorkspaceSlug &&
    !input.workspaces.some((workspace) => workspace.slug === targetWorkspaceSlug)
  ) {
    return fallback;
  }
  return returnTo;
}

export function selectedWorkspaceReturnTo(input: {
  selectedWorkspace: WorkspaceReference;
  returnTo?: unknown;
}): string | undefined {
  const returnTo = normalizeAuthReturnTo(input.returnTo);
  if (!returnTo) return undefined;

  const targetWorkspaceSlug = workspaceSlugFromReturnTo(returnTo);
  if (targetWorkspaceSlug && targetWorkspaceSlug !== input.selectedWorkspace.slug) {
    return undefined;
  }
  return returnTo;
}

function workspaceSlugFromReturnTo(returnTo: string): string | null {
  const pathname = new URL(returnTo, AUTH_RETURN_BASE).pathname;
  const encodedSlug = pathname.match(/^\/w\/([^/]+)(?:\/|$)/)?.[1];
  if (!encodedSlug) return null;
  try {
    return decodeURIComponent(encodedSlug);
  } catch {
    return null;
  }
}
