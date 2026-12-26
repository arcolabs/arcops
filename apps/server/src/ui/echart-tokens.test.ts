import { describe, expect, it } from 'bun:test';
import { readFileSync, readdirSync } from 'node:fs';
import { relative, resolve } from 'node:path';

import { TOKEN_FALLBACKS } from './echart';

/**
 * The canvas boundary has one job: hand ECharts a color, never a CSS expression.
 *
 * ECharts draws to canvas and computes derived states from the colors it is
 * given, so anything that is not a concrete color at that point fails silently —
 * a series simply does not render. That is not hypothetical: on 2026-09-12 a
 * `color-mix()` series token drew fine at rest (canvas resolves CSS color forms)
 * and then erased the whole series the moment the hover state asked for a lifted
 * copy, because zrender's parser rejects `color-mix()` and `oklab()` alike.
 *
 * `resolveCssVars` closes that hole by rasterizing every token through canvas,
 * but it can only do that for tokens it knows: a `var(--x)` it has never seen is
 * passed through verbatim and reaches the canvas as the string `var(--x)`, which
 * is not a color. These checks keep the known set honest, which is the part a
 * browser cannot tell us at build time.
 */

const UI_ROOT = resolve(import.meta.dir);
const APP_CSS = readFileSync(resolve(UI_ROOT, 'app.css'), 'utf8');

function declaredTokens(css: string): Set<string> {
  return new Set([...css.matchAll(/^\s*(--[a-z0-9-]+)\s*:/gim)].map((match) => match[1]));
}

const SKIPPED_DIRS = new Set(['node_modules', 'dist', '.output', '.turbo']);

// Prose describes the boundary; only code can cross it.
function withoutComments(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '');
}

function optionFiles(dir = UI_ROOT, out: string[] = []): string[] {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (!SKIPPED_DIRS.has(entry.name)) optionFiles(resolve(dir, entry.name), out);
      continue;
    }
    if (/\.tsx?$/.test(entry.name) && !entry.name.includes('.test.')) {
      out.push(resolve(dir, entry.name));
    }
  }
  return out;
}

const chartTokensInCss = [...declaredTokens(APP_CSS)].filter((token) =>
  token.startsWith('--chart-'),
);
const fallbackKeys = Object.keys(TOKEN_FALLBACKS);

describe('canvas color boundary', () => {
  it('carries a fallback for every chart token the stylesheet defines', () => {
    const missing = chartTokensInCss.filter((token) => !fallbackKeys.includes(token));
    expect(missing).toEqual([]);
    // Guard the guard: a broken parse would make the check above vacuous.
    expect(chartTokensInCss.length).toBeGreaterThanOrEqual(10);
    expect(fallbackKeys.length).toBeGreaterThanOrEqual(15);
  });

  it('keeps no fallback for a token the stylesheet no longer defines', () => {
    // A stale fallback is the quiet half of the same bug: the chart keeps
    // drawing the old hard-coded color while the stylesheet says something else.
    const declared = declaredTokens(APP_CSS);
    const stale = fallbackKeys.filter((token) => !declared.has(token));
    expect(stale).toEqual([]);
  });

  it('knows every token the option code hands it, including the ones it is not named after', () => {
    // The chart tokens are the ones this map was written for, but the canvas does
    // not care where a token came from: a `var(--something-else)` in an option
    // object is passed through verbatim and draws nothing. This walks the option
    // code for literal references, so a new one cannot be added unnoticed.
    const referenced = new Map<string, string>();
    for (const file of optionFiles()) {
      for (const match of withoutComments(readFileSync(file, 'utf8')).matchAll(
        /var\((--[a-z0-9-]+)\)/g,
      )) {
        if (!referenced.has(match[1])) referenced.set(match[1], relative(UI_ROOT, file));
      }
    }
    const unknown = [...referenced].filter(([token]) => !fallbackKeys.includes(token));
    expect(unknown.map(([token, file]) => `${token} (${file})`)).toEqual([]);
    // Guard the guard: the walk has to see the option code, not an empty set.
    expect(referenced.size).toBeGreaterThanOrEqual(8);
  });

  it('states every fallback as a literal color, since it renders before any style resolves', () => {
    const fancier = /color-mix|oklch|oklab|lab\(|lch\(|light-dark|var\(/;
    const offenders = Object.entries(TOKEN_FALLBACKS).filter(([, value]) => fancier.test(value));
    expect(offenders).toEqual([]);
  });
});
