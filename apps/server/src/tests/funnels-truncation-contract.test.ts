import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const ROOT = join(import.meta.dir, '..');

function readSrc(relativePath: string): string {
  return readFileSync(join(ROOT, relativePath), 'utf8');
}

// Collapse whitespace before asserting: oxfmt owns line wrapping/re-flow, so
// pins are identifiers, call args, and copy compared against whitespace-
// collapsed source (AGENTS.md source-string contract rule, 2026-09-02).
function flat(value: string): string {
  return value.replace(/\s+/g, ' ');
}

function sliceBlock(source: string, fromMarker: string, toMarker: string): string {
  const start = source.indexOf(fromMarker);
  if (start === -1) throw new Error(`block marker not found: ${fromMarker}`);
  const end = source.indexOf(toMarker, start + fromMarker.length);
  return source.slice(start, end === -1 ? undefined : end);
}

describe('funnels truncation contract (mirrors flow endpoint)', () => {
  test('computeFunnel detects the row cap and returns { results, truncated }', () => {
    const f = flat(readSrc('lib/funnels.ts'));
    // The documented 500k ceiling stays — we surface truncation, we don't drop
    // the memory guard (AGENTS.md: don't "simplify" the caps away).
    expect(f).toContain('export const FUNNEL_ROW_CAP = 500_000;');
    expect(f).toContain('): Promise<{ results: FunnelResult[]; truncated: boolean }> {');
    // cap parameterized with the 500k default; routes call with 3 args, tests
    // may pass a small cap to exercise the boundary without seeding 500k rows.
    expect(f).toContain('cap: number = FUNNEL_ROW_CAP,');
    expect(f).toContain('LIMIT ${cap}');
    // Conservative `>=`: a result of exactly cap rows may still have a dropped
    // tail we can't distinguish from a complete set (mirrors flow).
    expect(f).toContain('const truncated = rows.length >= cap;');
    expect(f).toContain('return { results: buildResults(steps, stepCounts), truncated };');
  });

  test('funnels list route aggregates a top-level truncated flag and keeps per-funnel', () => {
    const f = flat(readSrc('routes/api/sites/$id/funnels/index.ts'));
    expect(f).toContain('const { results, truncated }');
    expect(f).toContain('const truncated = funnelResults.some((r) => r.truncated);');
    expect(f).toContain(
      "json({ funnels: funnelResults, period: req.query.period || '30d', truncated })",
    );
  });

  test('funnels detail route returns truncated alongside results', () => {
    const f = flat(readSrc('routes/api/sites/$id/funnels/$funnelId.ts'));
    expect(f).toContain('const { results, truncated }');
    expect(f).toContain('results,');
    expect(f).toContain('truncated,');
  });

  test('typed consumers declare truncated in both funnels payload types', () => {
    const source = readSrc('ui/query-options.ts');
    const funnelsBlock = sliceBlock(
      source,
      'export type FunnelsPayload = {',
      'export type FunnelDetailPayload = {',
    );
    // one per-funnel + one top-level occurrence.
    expect((funnelsBlock.match(/truncated: boolean/g) || []).length).toBe(2);
    const detailBlock = sliceBlock(
      source,
      'export type FunnelDetailPayload = {',
      'export type Campaign = {',
    );
    expect((detailBlock.match(/truncated: boolean/g) || []).length).toBe(1);
  });

  test('funnels dashboard renders an explicit warning when truncated (mirrors flow-view)', () => {
    const f = flat(readSrc('ui/site-dashboard/funnels-view.tsx'));
    expect(f).toContain('funnels.data.truncated &&');
    expect(f).toContain('detail.data.truncated &&');
    expect(f).toContain('className="funnel-warning"');
  });

  test('funnel-warning shares the flow-warning styling', () => {
    const f = flat(readSrc('ui/app.css'));
    expect(f).toContain('.flow-summary, .flow-warning, .funnel-warning {');
    expect(f).toContain('.flow-warning, .funnel-warning {');
  });
});
