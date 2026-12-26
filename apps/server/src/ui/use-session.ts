import { useQuery } from '@tanstack/react-query';

import {
  sessionQueryOptions,
  workspaceQueryOptions,
  type Session,
  type Workspace,
} from '@/ui/query-options';
import type { FeatureKey } from '@/lib/features/contracts';

export type { Session, Workspace };

export type SessionState =
  | { status: 'loading'; session: null }
  | { status: 'anon'; session: null }
  | { status: 'authed'; session: NonNullable<Session> };

export const SESSION_HINT_COOKIE_NAME = 'arcops_logged_in';

/**
 * Lightweight client-only check for the non-HttpOnly session hint cookie.
 * Anonymous marketing visitors lack this cookie, allowing public pages to skip
 * the `/api/auth/get-session` XHR entirely while signed-in users hydrate immediately.
 */
export function hasSessionCookieHint(): boolean {
  if (typeof document === 'undefined') return false;
  return new RegExp(`(?:^|;\\s*)${SESSION_HINT_COOKIE_NAME}=1(?:;|$)`).test(document.cookie || '');
}

export function useSession(options?: { optional?: boolean }): SessionState {
  const enabled = options?.optional ? hasSessionCookieHint() : true;
  const query = useQuery({
    ...sessionQueryOptions(),
    enabled,
  });
  if (!enabled) return { status: 'anon', session: null };
  if (query.isPending) return { status: 'loading', session: null };
  if (query.isError || !query.data?.user) return { status: 'anon', session: null };
  return { status: 'authed', session: query.data };
}

export async function signOut(): Promise<void> {
  // Better Auth's sign-out requires a JSON content type and body; without it
  // the endpoint answers 415, the session cookie is never cleared, and the
  // post-signout redirect to /login bounces straight back into onboarding.
  await fetch('/api/auth/sign-out', {
    method: 'POST',
    credentials: 'include',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({}),
  }).catch(() => {});
  if (typeof document !== 'undefined') {
    document.cookie = `${SESSION_HINT_COOKIE_NAME}=; Path=/; Max-Age=0; SameSite=Lax`;
  }
}

export type WorkspaceState =
  | { status: 'idle'; workspace: null; flags: null }
  | { status: 'loading'; workspace: null; flags: null }
  | {
      status: 'ready';
      workspace: Workspace;
      workspaces: Workspace[];
      flags: Partial<Record<FeatureKey, boolean>>;
    }
  | { status: 'onboarding'; workspace: null; flags: null }
  | { status: 'selection_required'; workspace: null; workspaces: Workspace[]; flags: null }
  | { status: 'error'; workspace: null; message: string; flags: null };

export function useWorkspace(enabled: boolean): WorkspaceState {
  const query = useQuery({
    ...workspaceQueryOptions(),
    enabled,
  });
  if (!enabled) return { status: 'idle', workspace: null, flags: null };
  if (query.isPending) return { status: 'loading', workspace: null, flags: null };
  if (query.isError) {
    return {
      status: 'error',
      workspace: null,
      message: query.error instanceof Error ? query.error.message : 'Workspace lookup failed.',
      flags: null,
    };
  }
  if (query.data.status === 'ready') {
    return {
      status: 'ready',
      workspace: query.data.workspace,
      workspaces: query.data.workspaces ?? [query.data.workspace],
      flags: query.data.flags ?? {},
    };
  }
  if (query.data.status === 'selection_required') {
    return {
      status: 'selection_required',
      workspace: null,
      workspaces: query.data.workspaces,
      flags: null,
    };
  }
  return { status: 'onboarding', workspace: null, flags: null };
}
