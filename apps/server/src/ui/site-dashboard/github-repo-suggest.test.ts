import { describe, expect, it } from 'bun:test';

import { suggestRepository } from './github-repo-suggest';
import type { GithubRepository } from '@/ui/query-options';

function repo(overrides: Partial<GithubRepository>): GithubRepository {
  return {
    id: '1',
    name: 'repo',
    full_name: 'acme/repo',
    private: true,
    archived: false,
    html_url: 'https://github.com/acme/repo',
    clone_url: 'https://github.com/acme/repo.git',
    default_branch: 'main',
    homepage: null,
    pushed_at: null,
    ...overrides,
  };
}

describe('suggestRepository', () => {
  it('prefers a repository whose homepage matches the site domain', () => {
    const suggestion = suggestRepository(
      [
        repo({ id: '1', name: 'zzz-other', homepage: 'https://example.com' }),
        repo({ id: '2', name: 'other', homepage: 'https://partner.example.com/' }),
      ],
      'partner.example.com',
    );
    expect(suggestion?.repository.id).toBe('2');
    expect(suggestion?.reason).toBe('homepage');
  });

  it('normalizes scheme, www, and paths when matching homepages', () => {
    const suggestion = suggestRepository(
      [repo({ id: '3', name: 'x', homepage: 'https://www.partner.example.com/en' })],
      'partner.example.com',
    );
    expect(suggestion?.reason).toBe('homepage');
  });

  it('falls back to a repository name matching the domain stem', () => {
    const suggestion = suggestRepository(
      [repo({ id: '4', name: 'partner-web' }), repo({ id: '5', name: 'unrelated' })],
      'partner.example.com',
    );
    expect(suggestion?.repository.id).toBe('4');
    expect(suggestion?.reason).toBe('name');
  });

  it('skips archived repositories and returns null without any signal', () => {
    expect(
      suggestRepository(
        [repo({ id: '6', name: 'partner', archived: true })],
        'partner.example.com',
      ),
    ).toBeNull();
    expect(
      suggestRepository([repo({ id: '7', name: 'nothing-alike' })], 'partner.example.com'),
    ).toBeNull();
  });

  it('prefers the homepage signal over a name match', () => {
    const suggestion = suggestRepository(
      [
        repo({ id: '8', name: 'partner' }),
        repo({ id: '9', name: 'zzz', homepage: 'https://partner.example.com' }),
      ],
      'partner.example.com',
    );
    expect(suggestion?.repository.id).toBe('9');
  });
});
