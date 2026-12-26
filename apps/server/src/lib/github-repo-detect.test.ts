import { describe, expect, it } from 'bun:test';

import {
  deriveNewPageSourcePath,
  detectFramework,
  detectPackageManager,
  pickCommitHeader,
  suggestVerificationCommands,
} from './github-repo-detect';

describe('detectPackageManager', () => {
  it('detects from lockfiles in priority order', () => {
    expect(detectPackageManager(['bun.lock', 'package.json'])).toBe('bun');
    expect(detectPackageManager(['bun.lockb'])).toBe('bun');
    expect(detectPackageManager(['pnpm-lock.yaml'])).toBe('pnpm');
    expect(detectPackageManager(['yarn.lock'])).toBe('yarn');
    expect(detectPackageManager(['package-lock.json'])).toBe('npm');
    expect(detectPackageManager(['package.json'])).toBeNull();
  });
});

describe('detectFramework', () => {
  it('detects Next.js app router with its homepage file', () => {
    const result = detectFramework(['package.json', 'src/app/page.tsx', 'src/app/layout.tsx'], {
      dependencies: { next: '15.0.0' },
    });
    expect(result.framework).toBe('next_app');
    expect(result.homepageSourcePath).toBe('src/app/page.tsx');
  });

  it('detects Next.js pages router', () => {
    const result = detectFramework(['pages/index.tsx'], { dependencies: { next: '15.0.0' } });
    expect(result.framework).toBe('next_pages');
    expect(result.homepageSourcePath).toBe('pages/index.tsx');
  });

  it('detects Astro and Hugo without package.json dependency on shape', () => {
    expect(
      detectFramework(['src/pages/index.astro'], { dependencies: { astro: '5.0.0' } }),
    ).toEqual({ framework: 'astro', homepageSourcePath: 'src/pages/index.astro', appRoot: null });
    expect(detectFramework(['hugo.toml', 'content/_index.md'], null).framework).toBe('hugo');
  });

  it('falls back to generic for unknown shapes', () => {
    expect(detectFramework(['main.go'], null).framework).toBe('generic');
  });

  it('detects a Next.js app router inside a workspace monorepo', () => {
    const result = detectFramework(
      [
        'package.json',
        'bun.lock',
        'apps/web/package.json',
        'apps/web/next.config.ts',
        'apps/web/src/app/page.tsx',
        'apps/web/src/app/layout.tsx',
      ],
      { scripts: { build: 'bun run --cwd apps/web build' } },
    );
    expect(result.framework).toBe('next_app');
    expect(result.homepageSourcePath).toBe('apps/web/src/app/page.tsx');
    expect(result.appRoot).toBe('apps/web');
  });

  it('prefers hint-named workspace apps over sibling packages', () => {
    const result = detectFramework(
      [
        'apps/admin/next.config.js',
        'apps/admin/src/app/page.tsx',
        'apps/web/next.config.ts',
        'apps/web/app/page.tsx',
      ],
      null,
    );
    expect(result.appRoot).toBe('apps/web');
    expect(result.homepageSourcePath).toBe('apps/web/app/page.tsx');
  });

  it('detects pages router and astro sites inside workspaces', () => {
    const pages = detectFramework(
      ['apps/site/next.config.mjs', 'apps/site/src/pages/index.tsx'],
      null,
    );
    expect(pages.framework).toBe('next_pages');
    expect(pages.homepageSourcePath).toBe('apps/site/src/pages/index.tsx');
    expect(pages.appRoot).toBe('apps/site');

    const astro = detectFramework(
      ['apps/marketing/astro.config.mjs', 'apps/marketing/src/pages/index.astro'],
      null,
    );
    expect(astro.framework).toBe('astro');
    expect(astro.appRoot).toBe('apps/marketing');
  });

  it('ignores workspace shapes without framework markers', () => {
    expect(
      detectFramework(['packages/ui/package.json', 'packages/ui/src/index.ts'], null).framework,
    ).toBe('generic');
  });

  it('finds homepages behind i18n dynamic segments and route groups', () => {
    const localized = detectFramework(
      ['apps/web/next.config.ts', 'apps/web/app/[locale]/(main)/page.tsx'],
      null,
    );
    expect(localized.framework).toBe('next_app');
    expect(localized.homepageSourcePath).toBe('apps/web/app/[locale]/(main)/page.tsx');
    expect(localized.appRoot).toBe('apps/web');

    const rootLevel = detectFramework(['app/(marketing)/page.tsx'], {
      dependencies: { next: '15.0.0' },
    });
    expect(rootLevel.homepageSourcePath).toBe('app/(marketing)/page.tsx');

    // A nested non-homepage route must not be picked as the homepage.
    const nested = detectFramework(['app/[locale]/pricing/page.tsx'], {
      dependencies: { next: '15.0.0' },
    });
    expect(nested.homepageSourcePath).toBeNull();
  });

  it('does not mistake a content dynamic segment for the homepage', () => {
    const next = { dependencies: { next: '15.0.0' } };

    // The reported trigger shape: `/` is served by pages/index.tsx while the
    // app router only contains a content dynamic route. The too-broad
    // predicate used to return 'app/[slug]/page.tsx' here, persisting a wrong
    // homepage mapping.
    const slug = detectFramework(
      ['pages/index.tsx', 'app/layout.tsx', 'app/[slug]/page.tsx', 'package.json', 'bun.lock'],
      next,
    );
    expect(slug.framework).toBe('next_app');
    expect(slug.homepageSourcePath).toBeNull();
    expect(slug.appRoot).toBeNull();

    // A content segment alone (no pages router) still does not serve `/` and
    // must not be selected: the i18n allowlist excludes it.
    const pureAppSlug = detectFramework(['app/[slug]/page.tsx', 'package.json'], next);
    expect(pureAppSlug.homepageSourcePath).toBeNull();
    const pureAppCategory = detectFramework(['app/[category]/page.tsx', 'package.json'], next);
    expect(pureAppCategory.homepageSourcePath).toBeNull();
    // Required catch-all [...slug] does not serve `/` either.
    const catchAll = detectFramework(['app/[...slug]/page.tsx', 'package.json'], next);
    expect(catchAll.homepageSourcePath).toBeNull();
  });

  it('keeps route-group homepages and suppresses i18n segments when a pages index exists', () => {
    const next = { dependencies: { next: '15.0.0' } };

    // Route groups are pure organization: app/(main)/page.tsx serves `/`, so it
    // stays the homepage even when a pages index coexists (the app router
    // takes precedence in Next.js).
    const groupWithPages = detectFramework(
      ['pages/index.tsx', 'app/(main)/page.tsx', 'package.json'],
      next,
    );
    expect(groupWithPages.framework).toBe('next_app');
    expect(groupWithPages.homepageSourcePath).toBe('app/(main)/page.tsx');

    // A plain app/page.tsx exact match is always kept.
    const exactWithPages = detectFramework(
      ['pages/index.tsx', 'app/page.tsx', 'package.json'],
      next,
    );
    expect(exactWithPages.homepageSourcePath).toBe('app/page.tsx');

    // An i18n dynamic segment does not serve `/` by Next.js routing (middleware
    // rewrites it). When a pages index also exists, it serves `/`, so the
    // dynamic app candidate is dropped to force a manual mapping rather than
    // persist a wrong boundary.
    const localeWithPages = detectFramework(
      ['pages/index.tsx', 'app/[locale]/page.tsx', 'package.json'],
      next,
    );
    expect(localeWithPages.framework).toBe('next_app');
    expect(localeWithPages.homepageSourcePath).toBeNull();

    // Without a competing pages index, the i18n convention is still trusted.
    const localeOnly = detectFramework(['app/[locale]/page.tsx', 'package.json'], next);
    expect(localeOnly.homepageSourcePath).toBe('app/[locale]/page.tsx');
  });

  it('does not mistake a content dynamic segment for the homepage in a workspace', () => {
    // Workspace mirror of the trigger shape.
    const slug = detectFramework(
      [
        'apps/web/next.config.ts',
        'apps/web/pages/index.tsx',
        'apps/web/app/layout.tsx',
        'apps/web/app/[slug]/page.tsx',
        'package.json',
        'bun.lock',
      ],
      { scripts: { build: 'bun run --cwd apps/web build' } },
    );
    expect(slug.framework).toBe('next_app');
    expect(slug.homepageSourcePath).toBeNull();
    expect(slug.appRoot).toBe('apps/web');

    // The intended i18n convention in a workspace still resolves.
    const i18n = detectFramework(
      ['apps/web/next.config.ts', 'apps/web/app/[locale]/(main)/page.tsx', 'package.json'],
      null,
    );
    expect(i18n.homepageSourcePath).toBe('apps/web/app/[locale]/(main)/page.tsx');
    expect(i18n.appRoot).toBe('apps/web');
  });
});

describe('suggestVerificationCommands', () => {
  it('proposes build and test with the detected package manager', () => {
    expect(
      suggestVerificationCommands({ scripts: { build: 'x', test: 'y', dev: 'z' } }, 'bun'),
    ).toEqual(['bun run build', 'bun run test']);
    expect(suggestVerificationCommands({ scripts: { build: 'x' } }, 'npm')).toEqual([
      'npm run build',
    ]);
  });

  it('returns nothing without scripts or a package manager', () => {
    expect(suggestVerificationCommands(null, 'bun')).toEqual([]);
    expect(suggestVerificationCommands({ scripts: { build: 'x' } }, null)).toEqual([]);
  });
});

describe('pickCommitHeader', () => {
  const sha = 'a'.repeat(40);
  it('picks a header whose value contains a full commit sha', () => {
    expect(
      pickCommitHeader([
        ['content-type', 'text/html'],
        ['x-commit-sha', sha],
      ]),
    ).toBe('x-commit-sha');
  });

  it('ignores non-sha values and invalid header names', () => {
    expect(pickCommitHeader([['cf-ray', '8abc123-SJC']])).toBeNull();
    expect(pickCommitHeader([['X-Bad_Name', sha]])).toBeNull();
  });
});

describe('deriveNewPageSourcePath', () => {
  it('inserts the slug under an app-router homepage with i18n/group segments', () => {
    expect(
      deriveNewPageSourcePath('apps/web/app/[locale]/(main)/page.tsx', '/clipforge-commissions/'),
    ).toBe('apps/web/app/[locale]/(main)/clipforge-commissions/page.tsx');
  });

  it('inserts multi-segment slugs as nested directories', () => {
    expect(deriveNewPageSourcePath('app/page.tsx', '/docs/getting-started/')).toBe(
      'app/docs/getting-started/page.tsx',
    );
  });

  it('derives pages-router and astro siblings from index files', () => {
    expect(deriveNewPageSourcePath('pages/index.tsx', '/pricing/')).toBe('pages/pricing.tsx');
    expect(deriveNewPageSourcePath('src/pages/index.astro', '/about/')).toBe(
      'src/pages/about.astro',
    );
    expect(deriveNewPageSourcePath('src/pages/index.md', '/blog/hello/')).toBe(
      'src/pages/blog/hello.md',
    );
  });

  it('returns null for the homepage itself, unsafe slugs, and unknown conventions', () => {
    expect(deriveNewPageSourcePath('app/page.tsx', '/')).toBeNull();
    expect(deriveNewPageSourcePath('app/page.tsx', '/../etc/')).toBeNull();
    expect(deriveNewPageSourcePath('app/page.tsx', '/foo bar/')).toBeNull();
    expect(deriveNewPageSourcePath('app/page.tsx', '/.hidden/')).toBeNull();
    expect(deriveNewPageSourcePath('content/_index.md', '/post/')).toBeNull();
    expect(deriveNewPageSourcePath('index.html', '/about/')).toBeNull();
  });
});
