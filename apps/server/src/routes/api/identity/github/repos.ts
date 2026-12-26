// Identity-level GitHub capability probe for onboarding (S6b).
//
// "Continue with GitHub" links a classic-OAuth account whose token carries
// the `repo` scope. Before any GitHub App installation exists, this route
// lets the release-setup step answer two questions: is a GitHub identity
// linked, and which of the user's repositories (private included) might
// deploy this website — so the App install step opens with the match
// pre-framed instead of a bare install button.
//
// The token is read-only here; every write in the product goes through the
// GitHub App installation path. Tokens issued before the `repo` scope was
// added surface as scope_upgrade_required so the UI can offer a re-link.

import { createFileRoute } from '@tanstack/react-router';
import { and, eq } from 'drizzle-orm';

import { account } from '@/db/schema/auth';
import { jsonError } from '@/lib/api-error';
import { withBaSession } from '@/lib/ba-session';
import { systemDb } from '@/lib/db/tenant';
import { allMethods } from '@/server/next-shim';

const GITHUB_API = 'https://api.github.com';

interface GithubIdentityRepo {
  id: number;
  name: string;
  full_name: string;
  private: boolean;
  archived: boolean;
  html_url: string;
  clone_url: string;
  default_branch: string;
  homepage: string | null;
  pushed_at: string | null;
}

async function githubGet<T>(path: string, token: string): Promise<{ ok: boolean; data?: T }> {
  const response = await fetch(`${GITHUB_API}${path}`, {
    headers: {
      authorization: `Bearer ${token}`,
      accept: 'application/vnd.github+json',
      'user-agent': 'arcops-identity-probe',
    },
  });
  if (!response.ok) return { ok: false };
  return { ok: true, data: (await response.json()) as T };
}

async function identityGithubReposHandler(req: any, res: any) {
  if (req.method !== 'GET') {
    res.setHeader('Allow', 'GET');
    return jsonError(res, {
      code: 'method_not_allowed',
      message: 'Method not allowed.',
      httpStatus: 405,
    });
  }

  const [linked] = await systemDb
    .select({ accessToken: account.accessToken, scope: account.scope })
    .from(account)
    .where(and(eq(account.userId, req.user.baUserId), eq(account.providerId, 'github')))
    .limit(1);
  if (!linked?.accessToken) {
    return res.status(200).json({ linked: false });
  }

  const profile = await githubGet<{ login: string }>('/user', linked.accessToken);
  if (!profile.ok || !profile.data) {
    // The token no longer works at all (revoked on GitHub's side, or a
    // pre-accountLinking remnant). Treat as not linked rather than failing.
    return res.status(200).json({ linked: false });
  }

  const repos = await githubGet<GithubIdentityRepo[]>(
    '/user/repos?per_page=100&sort=updated&affiliation=owner,collaborator,organization_member',
    linked.accessToken,
  );
  if (!repos.ok || !repos.data) {
    // Linked before the `repo` scope was added: identity is known, but the
    // repository list needs a fresh consent.
    return res.status(200).json({
      linked: true,
      account: { login: profile.data.login },
      scope_upgrade_required: true,
      repositories: [],
    });
  }

  return res.status(200).json({
    linked: true,
    account: { login: profile.data.login },
    scope_upgrade_required: false,
    repositories: repos.data.map((repository) => ({
      id: String(repository.id),
      name: repository.name,
      full_name: repository.full_name,
      private: repository.private,
      archived: repository.archived,
      html_url: repository.html_url,
      clone_url: repository.clone_url,
      default_branch: repository.default_branch,
      homepage: repository.homepage || null,
      pushed_at: repository.pushed_at,
    })),
  });
}

export const Route = createFileRoute('/api/identity/github/repos')({
  server: { handlers: allMethods(withBaSession(identityGithubReposHandler)) },
});
