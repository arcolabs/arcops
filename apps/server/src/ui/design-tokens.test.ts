import { describe, expect, it } from 'bun:test';
import { readFileSync, readdirSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';

/**
 * The token layer's two failure modes, both found by measurement on 2026-09-13
 * and neither by reading the stylesheet.
 *
 * A token that loses its value silently. `app.css` is the token home (design.md
 * §4) and the routes import it *before* `kumo.css`, which carries Tailwind's
 * theme, so any name Tailwind also defines resolves to Tailwind's value:
 * `--font-mono` handed the app Tailwind's mono stack and Geist Mono was never
 * fetched at all, and a `--radius-xs` step rendered at 0.125rem instead of the
 * 4px declared here. Nothing errors; the wrong value simply wins.
 *
 * A radius ramp that quietly becomes a dozen values again. Before this file the
 * product carried ~45 distinct radii, with `.btn` even declaring two of them, so
 * which applied depended on stylesheet order. The convergence is only worth
 * anything if new literals cannot slip back in.
 */

const UI_ROOT = resolve(import.meta.dir);
const APP_CSS = readFileSync(resolve(UI_ROOT, 'app.css'), 'utf8');
const WORKSPACE = resolve(UI_ROOT, '../../../..');
const SKIPPED_DIRS = new Set(['node_modules', 'dist', '.output', '.turbo']);

function cssFiles(dir = UI_ROOT, out: string[] = []): string[] {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (!SKIPPED_DIRS.has(entry.name)) cssFiles(join(dir, entry.name), out);
      continue;
    }
    if (entry.name.endsWith('.css')) out.push(join(dir, entry.name));
  }
  return out;
}

function withoutComments(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, '');
}

function declaredTokens(css: string): Set<string> {
  return new Set(
    [...withoutComments(css).matchAll(/(--[a-z][\w-]*)\s*:/g)].map((match) => match[1]),
  );
}

function frameworkTokens(): Map<string, string> {
  const origins = new Map<string, string>();
  const roots = [
    join(WORKSPACE, 'node_modules/tailwindcss'),
    join(WORKSPACE, 'node_modules/@cloudflare/kumo/dist/styles'),
  ];
  for (const root of roots) {
    for (const file of cssFiles(root)) {
      for (const token of declaredTokens(readFileSync(file, 'utf8'))) {
        if (!origins.has(token)) origins.set(token, relative(WORKSPACE, file));
      }
    }
  }
  return origins;
}

/**
 * Names we re-tone on purpose. `kumo.css` carries a `@theme` block whose whole
 * job is to restate Kumo's palette for Arcops, and the shell deliberately
 * redeclares Kumo's line variables to `transparent`; those are overrides, not
 * accidents, and they live in one file for exactly that reason.
 */
const DELIBERATE_OVERRIDES = new Set([
  // The app re-tones Tailwind's mono stack to Geist Mono on purpose; the doubled
  // selector in the token block is what makes that override actually win.
  '--font-mono',
  '--color-kumo-brand',
  '--color-kumo-canvas',
  '--color-kumo-elevated',
  '--color-kumo-focus',
  '--color-kumo-line',
  '--color-kumo-recessed',
  '--font-sans',
  '--text-color-kumo-brand',
  '--tw-ring-offset-shadow',
  '--tw-ring-shadow',
]);

const FRAMEWORK = frameworkTokens();

describe('app tokens own their names', () => {
  it.each(cssFiles().map((file) => [relative(UI_ROOT, file), file] as const))(
    '%s declares no token the framework already defines',
    (_name, file) => {
      const shadows = [...declaredTokens(readFileSync(file, 'utf8'))]
        .filter((token) => FRAMEWORK.has(token) && !DELIBERATE_OVERRIDES.has(token))
        .map((token) => `${token} (framework: ${FRAMEWORK.get(token)})`);
      expect(shadows).toEqual([]);
    },
  );

  it('keeps the precedence the token block needs to beat the framework', () => {
    // A plain `:root` here loses to Tailwind's theme on import order alone.
    // Matched from the line start, because the comment above the block names the
    // selector too.
    expect(APP_CSS).toContain('\n:root:root {');
    expect(withoutComments(APP_CSS)).not.toContain('\n:root {');
  });
});

describe('radius stays a ramp', () => {
  const RAMP = new Set([
    'var(--radius-chip)',
    'var(--radius-control)',
    'var(--radius-surface)',
    'var(--radius-overlay)',
    'var(--radius-pill)',
  ]);
  // Shapes are not steps; neither are the two values recorded as exceptions.
  const SHAPES = new Set(['0', '50%', 'inherit', 'auto', 'unset', '0.0625rem']);
  const SEGMENTED = new Set(['var(--segmented-track-radius)', 'var(--segmented-pill-radius)']);
  const EXCEPTIONS = new Set(['32px']); // `.lg-scene`, a decorative frame
  /** Marketing is a deferred, separate implementation (design.md §4). */
  const SEPARATE_SYSTEMS = new Set(['marketing.css', 'marketing-status.css']);
  const basename = (path: string) => path.split('/').pop() ?? path;

  it.each(
    cssFiles()
      .filter((file) => !SEPARATE_SYSTEMS.has(basename(relative(UI_ROOT, file))))
      .map((file) => [relative(UI_ROOT, file), file] as const),
  )('%s draws only ramp steps, shapes, or corners', (_name, file) => {
    const body = withoutComments(readFileSync(file, 'utf8'));
    const offRamp: string[] = [];
    for (const match of body.matchAll(/border-radius\s*:\s*([^;\n]+)/g)) {
      const value = match[1].trim();
      if (RAMP.has(value) || SHAPES.has(value) || SEGMENTED.has(value) || EXCEPTIONS.has(value)) {
        continue;
      }
      // A per-corner composition is allowed when every corner is itself a step
      // or a shape: the corners do not all sit on the ramp by construction.
      const corners = value.split(/\s+/);
      const allowed =
        corners.length > 1 && corners.every((corner) => RAMP.has(corner) || SHAPES.has(corner));
      if (!allowed) offRamp.push(value);
    }
    expect(offRamp).toEqual([]);
  });
});

describe('the palette is tokens, not literals', () => {
  // Same two systems the radius guard skips: the marketing site is a deferred
  // surface and draws on its own palette.
  const SEPARATE_SYSTEMS = new Set(['marketing.css', 'marketing-status.css']);
  const basename = (path: string) => path.split('/').pop() ?? path;

  /**
   * Where a raw value is legitimate. Exactly one place: the login composition
   * (`.lg-*`), which is warm scene art — a drawn backdrop, not a product
   * surface, and it has no token vocabulary to borrow. The counts below are the
   * whole of it, so growing that art still fails this test.
   */
  const SCENE = new Set([
    'rgba(126, 40, 8, 0.08)',
    'rgba(138, 47, 13, 0.06)',
    'rgba(138, 47, 13, 0.35)',
    'rgba(255, 247, 227, 0.72)',
    'rgba(255, 255, 255, 0.95)',
    'rgba(255, 255, 255, 0.35)',
    '#24292f', // GitHub's own dark, on GitHub's own button
    '#32383f',
    '#1f1f1f', // Google's near-black, on Google's own button
    '#fff',
  ]);
  // kumo.css keeps one: a radial mask, where `#000` means opaque, not black.
  const MASKS = new Map([['kumo.css', new Set(['#000'])]]);

  const LITERAL = /#[0-9a-fA-F]{3,8}\b|rgba?\([^)]*\)|hsla?\([^)]*\)|rgb\([\d ]+\/ ?[\d.]+%\)/g;
  const DECLARATION =
    /^\s*(color|background|background-color|background-image|border|border-[a-z-]+|[a-z-]*border[a-z-]*|fill|stroke|outline|box-shadow|text-shadow|mask)\s*:\s*(.+?);\s*$/;
  const SELECTOR = /^\s*([.#\[:a-zA-Z][^{}]*?)\s*\{/;

  function rawLiterals(file: string) {
    const found: { line: number; literal: string; selector: string }[] = [];
    let selector = '';
    for (const [index, line] of withoutComments(readFileSync(file, 'utf8')).split('\n').entries()) {
      const head = SELECTOR.exec(line);
      if (head) selector = head[1];
      const match = DECLARATION.exec(line);
      if (!match) continue;
      for (const literal of match[2].match(LITERAL) ?? []) {
        found.push({ line: index + 1, literal, selector });
      }
    }
    return found;
  }

  // The payload of the change this guard exists for: 141 declarations that named
  // a colour by hand were mapped onto the ramp by role, all at once, and the
  // ramp must stay the only vocabulary.
  it.each(
    cssFiles()
      .filter((file) => !SEPARATE_SYSTEMS.has(basename(relative(UI_ROOT, file))))
      .map((file) => [relative(UI_ROOT, file), file] as const),
  )('%s declares no colour of its own', (_name, file) => {
    const name = basename(relative(UI_ROOT, file));
    const offenders = rawLiterals(file)
      .filter(({ literal, selector }) => {
        if (MASKS.get(name)?.has(literal)) return false;
        return !(selector.includes('.lg-') && SCENE.has(literal));
      })
      .map(({ line, literal, selector }) => `${line}: ${literal} in ${selector}`);

    expect(offenders).toEqual([]);
  });

  it('keeps the ink ramp a ramp, in order, with no gaps', () => {
    // Washes and lines are two ordered families over one ink; a step added out
    // of order is how a ramp silently becomes a pile of values again.
    // The ink ramp is written in oklch now; rgba stays accepted so this guard
    // checks the ramp rather than the notation it happens to use.
    const steps = (prefix: string) =>
      [...withoutComments(APP_CSS).matchAll(new RegExp(`${prefix}[a-z-]*:\\s*[^;]+;`, 'g'))].map(
        (match) => {
          const rgba = match[0].match(/rgba\([^)]*,\s*(0?\.\d+)\)/);
          const oklch = match[0].match(/oklch\([^)]*\/\s*(0?\.\d+)\)/);
          return Number(rgba?.[1] ?? oklch?.[1] ?? 0);
        },
      );
    for (const prefix of ['--ink-wash', '--ink-line']) {
      const alphas = steps(prefix);
      expect(alphas.length).toBeGreaterThanOrEqual(3);
      expect([...alphas].sort((a, b) => a - b)).toEqual(alphas);
    }
    // The backdrop is the same ink, its own step, and deliberately outside both
    // families: it is a scrim, not a line and not a fill.
    expect(withoutComments(APP_CSS)).toMatch(/--ink-scrim:\s*oklch\(14\.5% 0 0 \/ 0\.17\)/);
  });

  it('takes the fourth text step from the framework rather than inventing one', () => {
    // Kumo's placeholder is what the rest of the app already uses for a
    // decorative glyph; a fourth Arcops number would be a second ramp.
    expect(withoutComments(APP_CSS)).toContain('--text-faint: var(--text-color-kumo-placeholder)');
  });
});

describe("the text ramp is Kumo's", () => {
  // Measured on 2026-09-15 across fourteen real pages: the app already rendered
  // Kumo's default step on 2145 elements, its subtle step on 489 and its strong
  // step on 198, while the three Arcops greys they sat beside covered 319 and
  // disagreed with them (`--text-2` 10.6 lighter than the subtle text on the same
  // surface, `--muted` 6.1 darker, with no role between the two).
  const KUMO_STEPS: Record<string, string> = {
    '--text': 'var(--text-color-kumo-default)',
    '--text-2': 'var(--text-color-kumo-subtle)',
    '--text-faint': 'var(--text-color-kumo-placeholder)',
  };

  it('aliases every text step to the framework rather than inventing a value', () => {
    const body = withoutComments(APP_CSS);
    for (const [token, step] of Object.entries(KUMO_STEPS)) {
      expect(body).toContain(`${token}: ${step};`);
    }
  });

  it('has no fifth text grey', () => {
    // `--muted` was metadata sitting six points from `--text-2`; a step with no
    // role between them. It is gone from the stylesheets and from the chart
    // configs that read it, and it may not come back under either name.
    expect(withoutComments(APP_CSS)).not.toContain('--muted:');
    const sources: string[] = [];
    const walk = (dir: string) => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        if (entry.isDirectory()) {
          if (!SKIPPED_DIRS.has(entry.name)) walk(join(dir, entry.name));
          continue;
        }
        if (/\.(css|tsx?)$/.test(entry.name)) sources.push(join(dir, entry.name));
      }
    };
    walk(resolve(UI_ROOT, '../../'));
    const users = sources
      .filter((file) => !file.endsWith('.test.ts'))
      .filter((file) => /var\(--muted\)/.test(readFileSync(file, 'utf8')))
      .map((file) => relative(UI_ROOT, file));
    expect(users).toEqual([]);
  });

  it('keeps a decorative glyph and a real placeholder on the same step', () => {
    // Both are "not content": Kumo's placeholder is the step for a hint that
    // should not compete with text, whether it is an empty-state glyph or an
    // input's placeholder. `.input::placeholder` is the reference.
    const body = withoutComments(APP_CSS);
    expect(body).toMatch(/\.input::placeholder\s*\{[^}]*var\(--text-faint\)/);
    expect(body).toMatch(/\.inbox-empty-icon\s*\{[^}]*var\(--text-faint\)/);
  });
});

describe('one line, two roles', () => {
  const KUMO_LINE = 'light-dark(oklch(14.5% 0 0 / 0.1), oklch(32% 0 0))';

  it('draws our line at the framework value, because it is the same line', () => {
    // Measured 2026-09-15: the product drew Kumo's line on 43 elements across
    // five views and ours on almost none, two values a rounding step apart.
    expect(withoutComments(APP_CSS)).toContain(`--ink-line: ${KUMO_LINE};`);
  });

  it('keeps the frame on the ramp instead of holding a third copy of the value', () => {
    const body = withoutComments(APP_CSS);
    expect(body).toContain('--arcops-surface-frame: 1px solid var(--ink-line);');
    expect(body).not.toMatch(/--arcops-surface-frame:\s*1px solid (?!var\()/);
  });

  it('points the shell names at the ramp, never at the blanked framework token', () => {
    // `--color-kumo-line` is deliberately transparent inside `.arcops-kumo-main`,
    // so a chain through it draws nothing — that is how the first framed attempt
    // ended up invisible.
    const kumo = withoutComments(readFileSync(resolve(UI_ROOT, 'kumo.css'), 'utf8'));
    expect(kumo).toContain('--arcops-layout-line: var(--ink-line);');
    expect(kumo).toContain('--arcops-control-line: var(--ink-line);');
    expect(kumo).not.toMatch(/--arcops-(layout|control)-line:\s*var\(--color-kumo-line\)/);
  });

  it('never blanks the ink ramp, only the framework name and the preset family', () => {
    // The canvas is borderless by default. That works by blanking the framework's
    // own token and the solid preset family; blanking the ink ramp instead would
    // erase the declared frames, which are the objects the grammar is built on.
    for (const file of cssFiles()) {
      const body = withoutComments(readFileSync(file, 'utf8'));
      const name = relative(UI_ROOT, file);
      const blanked = [...body.matchAll(/(--ink-[a-z-]*)\s*:\s*(transparent|none)\s*;/g)].map(
        (match) => `${name}: ${match[1]}`,
      );
      expect(blanked).toEqual([]);
    }
  });
});
