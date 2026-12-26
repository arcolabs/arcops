import { describe, expect, it } from 'bun:test';
import { readFileSync, readdirSync } from 'node:fs';
import { join, relative, sep } from 'node:path';

const ROOT = join(import.meta.dir, '../..');
const SCAN_DIRS = ['src/routes', 'src/ui'];
const EXCLUDE_REL_PREFIXES = ['src/routes/api'];
const MARKETING_FILES = [
  join(ROOT, 'src', 'routes', 'index.tsx'),
  join(ROOT, 'src', 'routes', 'pricing.tsx'),
  ...sourceFiles(join(ROOT, 'src', 'ui', 'marketing')),
];

// Exact primary user-facing labels/headings from the product/workspace
// language migration (KEH-382). This is a finite list of named labels, not a
// blanket ban on the word "site": provider/domain terminology, internal
// identifiers (siteId, /sites), and comments are intentionally out of scope.
const FORBIDDEN_PRIMARY_LABELS = [
  'Portfolio overview',
  'Portfolio data is unavailable',
  'Portfolio metrics',
  'All sites',
  'Add site',
  'Site settings',
  'Site identity',
  'Site name',
  'Data setup',
  'Operate every SaaS',
  'Multi-site analytics',
  'Manage sites',
  'Active sites',
  'Archived sites',
  'Site access',
  'Site overview',
  'Site unavailable',
  'Open all sites',
  'Sending site',
  'Example site',
  'No active sites',
  'Switch portfolio',
  'Add your first site',
  'Add another site',
  'Loading sites',
  'Loading site',
  'Site growth overview',
  'Organic growth employee',
  'SEO Growth Engineer',
  'Employee Inbox',
  'Employee-owned',
  'ask the Employee',
  'The Employee',
  'Untitled thread',
  'Talk to employee',
  'Pause employee',
  'Resume employee',
];

// Marketing must not claim integrations that are not implemented. Slack is
// supported by Workspace Event Delivery; Vercel is not yet a provider.
const FORBIDDEN_MARKETING_ENTRIES = ['Vercel'];

// Primary labels frozen by the Arcops workspace/product navigation contract.
const REQUIRED_APP_SHELL_LABELS = [
  'Overview',
  'Inbox',
  'Analytics',
  'Social',
  'Products',
  'Settings',
  'Integrations',
  'Workspace',
  'Workspace details',
  'Product details',
];

function isExcluded(relPath: string): boolean {
  return EXCLUDE_REL_PREFIXES.some((prefix) => relPath.startsWith(`${prefix}${sep}`));
}

function sourceFiles(directory: string): string[] {
  const files: string[] = [];
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) {
      files.push(...sourceFiles(path));
    } else if (
      (entry.name.endsWith('.ts') || entry.name.endsWith('.tsx')) &&
      !entry.name.endsWith('.test.ts') &&
      !entry.name.endsWith('.test.tsx')
    ) {
      files.push(path);
    }
  }
  return files;
}

describe('Arcops product/workspace UI language', () => {
  it('ships no site-centric primary labels/headings in routes and UI', () => {
    const violations: string[] = [];
    for (const dir of SCAN_DIRS) {
      for (const file of sourceFiles(join(ROOT, dir))) {
        const relPath = relative(ROOT, file);
        if (isExcluded(relPath)) continue;
        const source = readFileSync(file, 'utf8');
        for (const marker of FORBIDDEN_PRIMARY_LABELS) {
          if (source.includes(marker)) {
            violations.push(`${relPath}: ${marker}`);
          }
        }
      }
    }
    expect(violations).toEqual([]);
  });

  it('keeps the primary product/workspace labels in the app shell', () => {
    const shell = readFileSync(join(ROOT, 'src', 'routes', '_app.tsx'), 'utf8');
    for (const label of REQUIRED_APP_SHELL_LABELS) {
      expect(shell).toContain(label);
    }
    expect(shell).not.toContain("title: 'Connections'");
    expect(shell).not.toContain("label: 'Connections'");
    expect(shell).not.toContain('Workspace connections');
  });

  it('does not claim unimplemented integrations on the marketing page', () => {
    const marketing = MARKETING_FILES.map((file) => readFileSync(file, 'utf8')).join('\n');
    for (const entry of FORBIDDEN_MARKETING_ENTRIES) {
      expect(marketing).not.toContain(entry);
    }
  });

  it('keeps PostHog removed from the Product catalog and direct routes', () => {
    const integrations = readFileSync(
      join(ROOT, 'src', 'ui', 'site-dashboard', 'settings-views.tsx'),
      'utf8',
    );
    const catalog = integrations.slice(
      integrations.indexOf('const catalogItems'),
      integrations.indexOf('const catalogGroups'),
    );
    expect(catalog).not.toContain("id: 'posthog'");
    expect(integrations).not.toContain("if (provider === 'posthog')");
  });
});
