// Smart repository suggestion for the post-install binding step. Ranking:
// 1. The repository's GitHub homepage setting matches the site domain
//    (strongest, near-certain signal);
// 2. Repository name matches the domain stem;
// 3. No suggestion — a neutral picker is safer than a wrong guess.

import type { GithubRepository } from '@/ui/query-options';

export type RepositorySuggestion = {
  repository: GithubRepository;
  reason: 'homepage' | 'name';
};

function normalizeDomain(value: string): string {
  return value
    .trim()
    .toLowerCase()
    .replace(/^[a-z][a-z0-9+.-]*:\/\//, '')
    .replace(/^www\./, '')
    .replace(/\/.*$/, '');
}

function normalizeToken(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9]/g, '');
}

export function suggestRepository(
  repositories: GithubRepository[],
  domain: string,
): RepositorySuggestion | null {
  const normalizedDomain = normalizeDomain(domain);
  const stem = normalizeToken(normalizedDomain.split('.')[0] ?? '');
  if (!normalizedDomain || !stem) return null;

  let nameMatch: GithubRepository | null = null;
  let nameScore = 0;
  for (const repository of repositories) {
    if (repository.archived) continue;

    const homepage = repository.homepage ? normalizeDomain(repository.homepage) : '';
    if (homepage && homepage === normalizedDomain) {
      return { repository, reason: 'homepage' };
    }

    const name = normalizeToken(repository.name);
    if (!name) continue;
    let score = 0;
    if (name === stem) score = 60;
    else if (name.includes(stem) || stem.includes(name)) score = 40;
    if (score > nameScore) {
      nameScore = score;
      nameMatch = repository;
    }
  }
  return nameMatch ? { repository: nameMatch, reason: 'name' } : null;
}
