import { describe, expect, it } from 'bun:test';
import { readFileSync, readdirSync } from 'node:fs';
import { relative, resolve } from 'node:path';

import { METRIC_DEFINITIONS, metricDefinition } from './definitions';

// registry paths are relative to apps/server/src, and this file sits two levels in
const SOURCE_ROOT = resolve(import.meta.dir, '../..');

// Source files a metric rule can hide in. Generated output, dependencies, tests
// and the registry itself (prose) are not surfaces.
function sourceFiles(dir = SOURCE_ROOT, out: string[] = []): string[] {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (!SKIPPED_DIRS.has(entry.name)) sourceFiles(resolve(dir, entry.name), out);
      continue;
    }
    if (!/\.(ts|tsx)$/.test(entry.name)) continue;
    if (entry.name.endsWith('.test.ts') || entry.name === 'definitions.ts') continue;
    out.push(resolve(dir, entry.name));
  }
  return out;
}

const SKIPPED_DIRS = new Set(['node_modules', 'dist', '.output', '.turbo']);

// Comments describe the rule; only code can violate it.
function withoutComments(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '');
}

describe('metric definitions', () => {
  it('states a rule, a window and a source for every metric a panel can show', () => {
    const entries = Object.entries(METRIC_DEFINITIONS);
    expect(entries.length).toBeGreaterThan(10);
    for (const [id, definition] of entries) {
      expect(definition.label.trim().length, `${id}.label`).toBeGreaterThan(1);
      // Catches a stub, not prose quality: ARR is legitimately "MRR multiplied by twelve."
      expect(definition.rule.trim().length, `${id}.rule`).toBeGreaterThan(15);
      expect(definition.rule.trim().endsWith('.'), `${id}.rule sentence`).toBe(true);
      expect(definition.window.trim().length, `${id}.window`).toBeGreaterThan(5);
      expect(definition.source.trim().length, `${id}.source`).toBeGreaterThan(2);
    }
  });

  it('never derives pageviews from sessions.page_count, anywhere', () => {
    // The divergence the registry used to record is settled: pageviews are
    // pageview events. The declared-surface check above only proves that a
    // registered place still matches its rule, so this one is exhaustive: it
    // walks every source file for the shape that would reintroduce the old
    // definition. A SUM over page_count is by construction a pageviews
    // aggregate (page_count also rises on custom events); reading or summing one
    // session's journey length is a different question and is not matched.
    const offenders = sourceFiles().filter((file) =>
      /sum\(\s*[A-Za-z_]*\.?page_count\s*\)/i.test(withoutComments(readFileSync(file, 'utf8'))),
    );
    expect(offenders.map((file) => relative(SOURCE_ROOT, file))).toEqual([]);
    // Guard the guard: the walker has to actually see the tree.
    expect(sourceFiles().length).toBeGreaterThan(50);
  });

  it('still settles the pageview rule in the definition a panel renders', () => {
    const pageviews = metricDefinition('pageviews');
    expect(pageviews.source).toContain('page_views');
    expect(pageviews.conflict).toBeUndefined();
  });

  it('names every place a metric is computed, and that place still computes it that way', () => {
    const declared = Object.entries(METRIC_DEFINITIONS).flatMap(([id, definition]) =>
      (definition.surfaces ?? []).map((surface) => ({ id, ...surface })),
    );
    // The pageview conflict is the reason this exists: if it is ever settled,
    // these are the files that move, and the guard fails until they are updated.
    expect(declared.length).toBeGreaterThan(3);

    for (const surface of declared) {
      const path = resolve(SOURCE_ROOT, surface.file);
      const source = readFileSync(path, 'utf8');
      expect(
        source.includes(surface.form),
        `${surface.id}: ${surface.file} no longer contains "${surface.form}" (${surface.definition}); update the registry if the definition moved`,
      ).toBe(true);
    }
  });
});
