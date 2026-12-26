// Repository setup detection (L2a): read a freshly bound repository and turn
// the remaining source-mapping decisions into confirmations. Pure functions;
// the route owns all IO (tree/package.json/production header probe).

export type RepoFramework = 'next_app' | 'next_pages' | 'astro' | 'hugo' | 'generic';
export type PackageManager = 'bun' | 'pnpm' | 'yarn' | 'npm';

export type RepoSetupSuggestion = {
  framework: RepoFramework;
  packageManager: PackageManager | null;
  verificationCommands: string[];
  homepageMapping: { pageUrl: string; sourcePaths: string[] } | null;
  productionUrl: string;
  commitHeader: string | null;
  // Workspace app root (e.g. 'apps/web') when the framework lives in a
  // monorepo package; null for root-level apps. Used to derive per-page
  // route paths for targets beyond the homepage.
  appRoot: string | null;
};

type PackageJsonShape = {
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
  scripts?: Record<string, string>;
} | null;

export function detectPackageManager(rootPaths: string[]): PackageManager | null {
  const root = new Set(rootPaths.filter((path) => !path.includes('/')));
  if (root.has('bun.lock') || root.has('bun.lockb')) return 'bun';
  if (root.has('pnpm-lock.yaml')) return 'pnpm';
  if (root.has('yarn.lock')) return 'yarn';
  if (root.has('package-lock.json')) return 'npm';
  return null;
}

// Homepage files can sit behind i18n dynamic segments or route groups
// (app/[locale]/page.tsx, app/(main)/page.tsx, app/[locale]/(main)/page.tsx).
// A page file counts as a homepage candidate when every segment between the
// app directory and the file is an i18n dynamic segment ([locale], [lang], …)
// or a route group ((main)); a content dynamic segment like [slug] or
// [category] serves a different route and must not be mistaken for the i18n
// homepage convention. Prefer the shallowest match. When a pages-router
// index file also exists, it is what actually serves `/`, so an app candidate
// behind a dynamic segment is dropped to force a manual mapping instead of
// persisting a wrong homepage boundary (the Employee would otherwise be bound
// to a file that renders a different route).
const I18N_SEGMENT = /^\[(locale|lang|language|i18n|lng)\]$/;
const DYNAMIC_SEGMENT = /^\[[^\]]+\]$/;

function hasDynamicSegment(sourcePath: string): boolean {
  return sourcePath.split('/').some((seg) => DYNAMIC_SEGMENT.test(seg));
}

function findAppHomepage(
  allPaths: string[],
  appDir: string,
  pagesHomeExists = false,
): string | null {
  const prefix = `${appDir}/`;
  const candidates = allPaths.filter((path) => {
    if (!path.startsWith(prefix) || !/page\.[jt]sx?$/.test(path)) return false;
    const segments = path.slice(prefix.length).split('/').slice(0, -1);
    return segments.every((seg) => /^\([^)]+\)$/.test(seg) || I18N_SEGMENT.test(seg));
  });
  const chosen =
    candidates.sort((a, b) => a.split('/').length - b.split('/').length || a.localeCompare(b))[0] ??
    null;
  // An app-router page behind a dynamic segment does not serve `/` by Next.js
  // routing alone (middleware rewrites i18n segments). When a pages-router
  // index file also exists, it serves `/`; persisting the dynamic app
  // candidate would bind the Employee to a file that renders a different
  // route. Route groups ((main)) do serve `/` and are kept.
  if (chosen && pagesHomeExists && hasDynamicSegment(chosen)) return null;
  return chosen;
}

export function detectFramework(
  allPaths: string[],
  packageJson: PackageJsonShape,
): { framework: RepoFramework; homepageSourcePath: string | null; appRoot: string | null } {
  const has = (prefix: string) => allPaths.some((path) => path.startsWith(prefix));
  const first = (candidates: string[]) =>
    candidates.find((path) => allPaths.includes(path)) ?? null;
  const deps = { ...packageJson?.dependencies, ...packageJson?.devDependencies };

  if (deps.next) {
    const pagesHome = first([
      'src/pages/index.tsx',
      'src/pages/index.jsx',
      'src/pages/index.js',
      'pages/index.tsx',
      'pages/index.jsx',
      'pages/index.js',
    ]);
    const appHome =
      first([
        'src/app/page.tsx',
        'src/app/page.jsx',
        'src/app/page.js',
        'app/page.tsx',
        'app/page.jsx',
        'app/page.js',
      ]) ??
      findAppHomepage(allPaths, 'src/app', pagesHome !== null) ??
      findAppHomepage(allPaths, 'app', pagesHome !== null);
    if (appHome || has('src/app/') || has('app/')) {
      return { framework: 'next_app', homepageSourcePath: appHome, appRoot: null };
    }
    return { framework: 'next_pages', homepageSourcePath: pagesHome, appRoot: null };
  }
  if (deps.astro) {
    return {
      framework: 'astro',
      homepageSourcePath: first(['src/pages/index.astro', 'src/pages/index.md']),
      appRoot: null,
    };
  }
  if (
    allPaths.some((path) => ['hugo.toml', 'hugo.yaml', 'config.toml', 'config.yaml'].includes(path))
  ) {
    return {
      framework: 'hugo',
      homepageSourcePath: first(['content/_index.md', 'content/index.md']),
      appRoot: null,
    };
  }

  // Workspace monorepos (bun/npm/pnpm workspaces): the customer-facing web app
  // typically lives in apps/<name> and the root package.json carries no
  // framework dependency, so root-level detection above sees nothing. Scan for
  // framework markers (config files or route files) one workspace level deep.
  for (const root of findWorkspaceAppRoots(allPaths)) {
    const pagesHome = first([
      `${root}/src/pages/index.tsx`,
      `${root}/src/pages/index.jsx`,
      `${root}/src/pages/index.js`,
      `${root}/pages/index.tsx`,
      `${root}/pages/index.jsx`,
      `${root}/pages/index.js`,
    ]);
    const appHome =
      first([
        `${root}/src/app/page.tsx`,
        `${root}/src/app/page.jsx`,
        `${root}/src/app/page.js`,
        `${root}/app/page.tsx`,
        `${root}/app/page.jsx`,
        `${root}/app/page.js`,
      ]) ??
      findAppHomepage(allPaths, `${root}/src/app`, pagesHome !== null) ??
      findAppHomepage(allPaths, `${root}/app`, pagesHome !== null);
    if (appHome || has(`${root}/src/app/`) || has(`${root}/app/`)) {
      return { framework: 'next_app', homepageSourcePath: appHome, appRoot: root };
    }
    if (pagesHome || has(`${root}/src/pages/`) || has(`${root}/pages/`)) {
      if (first([`${root}/src/pages/index.astro`, `${root}/src/pages/index.md`])) {
        return {
          framework: 'astro',
          homepageSourcePath: first([
            `${root}/src/pages/index.astro`,
            `${root}/src/pages/index.md`,
          ]),
          appRoot: root,
        };
      }
      return { framework: 'next_pages', homepageSourcePath: pagesHome, appRoot: root };
    }
  }
  return { framework: 'generic', homepageSourcePath: null, appRoot: null };
}

// Preferred workspace app directory names, best first. Founder marketing
// sites overwhelmingly name the customer-facing app one of these.
const WORKSPACE_APP_NAME_HINTS = [
  'web',
  'site',
  'www',
  'frontend',
  'marketing',
  'landing',
  'app',
  'website',
  'docs',
];

function workspaceAppRank(root: string): number {
  const name = root.split('/').pop() ?? '';
  const index = WORKSPACE_APP_NAME_HINTS.indexOf(name);
  return index === -1 ? WORKSPACE_APP_NAME_HINTS.length : index;
}

function findWorkspaceAppRoots(allPaths: string[]): string[] {
  const roots = new Set<string>();
  for (const path of allPaths) {
    const config = path.match(
      /^((?:apps|packages|sites)\/[^/]+)\/(?:next\.config\.[cm]?[jt]s|astro\.config\.[cm]?[jt]s)$/,
    );
    if (config?.[1]) roots.add(config[1]);
    const appRoute = path.match(/^((?:apps|packages|sites)\/[^/]+)\/(?:src\/)?app\/page\.[jt]sx?$/);
    if (appRoute?.[1]) roots.add(appRoute[1]);
    const pagesRoute = path.match(
      /^((?:apps|packages|sites)\/[^/]+)\/(?:src\/)?pages\/index\.[jt]sx?$/,
    );
    if (pagesRoute?.[1]) roots.add(pagesRoute[1]);
    const astroRoute = path.match(
      /^((?:apps|packages|sites)\/[^/]+)\/src\/pages\/index\.(?:astro|md)$/,
    );
    if (astroRoute?.[1]) roots.add(astroRoute[1]);
  }
  return [...roots].sort((a, b) => workspaceAppRank(a) - workspaceAppRank(b) || a.localeCompare(b));
}

export function suggestVerificationCommands(
  packageJson: PackageJsonShape,
  packageManager: PackageManager | null,
): string[] {
  if (!packageJson?.scripts || !packageManager) return [];
  // Uniform "<pm> run <script>": bare 'bun build' would collide with bun's
  // bundler command, and 'npm build' does not run the script at all.
  const run = `${packageManager} run`;
  const commands: string[] = [];
  if (packageJson.scripts.build) commands.push(`${run} build`);
  if (packageJson.scripts.test) commands.push(`${run} test`);
  if (packageJson.scripts.typecheck) commands.push(`${run} typecheck`);
  return commands.slice(0, 3);
}

// The release readback contract compares a production response header value
// against the deployed commit SHA. Probe candidates: any header whose value
// contains a full 40-char hex string (e.g. x-commit-sha, x-revision).
export function pickCommitHeader(headerEntries: Array<[string, string]>): string | null {
  for (const [name, value] of headerEntries) {
    if (!/^[a-z0-9][a-z0-9-]{0,99}$/.test(name)) continue;
    if (/[0-9a-f]{40}/.test(value.trim().toLowerCase())) return name;
  }
  return null;
}

// New-page source path derivation (2026-09-05 repo-work-lifecycle): the
// confirmed homepage mapping is the route-convention template, so a page the
// Employee has not built yet still gets its source ownership from probing
// instead of a user form. A new page under the same convention is the
// homepage file with the target's URL segments inserted:
//
//   app router  app/[locale]/(main)/page.tsx + /pricing/      -> app/[locale]/(main)/pricing/page.tsx
//   pages dir   pages/index.tsx             + /pricing/       -> pages/pricing.tsx
//   astro       src/pages/index.astro       + /docs/getting-started/ -> src/pages/docs/getting-started.astro
//
// Returns null when the convention is unrecognized (hugo, generic) or the
// target path is not a safe slug sequence — callers must leave that page
// unmapped rather than guess.
const SLUG_SEGMENT = /^[a-z0-9][a-z0-9._-]*$/i;

export function deriveNewPageSourcePath(
  homepageSourcePath: string,
  targetPathname: string,
): string | null {
  const segments = targetPathname.split('/').filter(Boolean);
  if (segments.length === 0) return null; // the homepage itself
  if (
    segments.some(
      (segment) => !SLUG_SEGMENT.test(segment) || segment.includes('..') || segment.startsWith('.'),
    )
  ) {
    return null;
  }
  const slugPath = segments.join('/');

  const appPage = homepageSourcePath.match(/^(.*\/)?(page\.[jt]sx?)$/);
  if (appPage) {
    return `${appPage[1] ?? ''}${slugPath}/${appPage[2]}`;
  }
  const indexFile = homepageSourcePath.match(/^(.*\/)?index\.([jt]sx?|astro|md|mdx)$/);
  if (indexFile) {
    return `${indexFile[1] ?? ''}${slugPath}.${indexFile[2]}`;
  }
  return null;
}
