import { describe, expect, it } from 'bun:test';
import { readFileSync, readdirSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';

/**
 * Two grammars the dashboard spends a lot of surface area on, and the only two
 * where "it looks slightly off" was really "two different rules are drawing the
 * same thing".
 *
 * Content surfaces: every card, tile, well and notice on the page is one
 * rectangle — `--arcops-surface-frame` + `--radius-surface` + `--surface-inset` —
 * so object-ness is a tonal step off the white page and not a per-component
 * decision. Measured before this rule existed: the same role drew three tones
 * (97.4% cool on tiles and panels, 96.5% neutral on the overview wells, #f4f4f3
 * on the state notice) and eight radii.
 *
 * "Pick one of N": one composition — a recessed track holding a white pill — for
 * the range picker (kumo's `variant="segmented"` Tabs) and for every switch we
 * author. Measured before: the range picker at oklch(96.5% 0 0) with a white pill
 * and a 5.25px/3.5px radius step, next to our own switch at #f8f8f7 with a
 * hairline and a 6px/5px step, so the two controls on one page were visibly
 * different animals for the same interaction.
 *
 * Both rules are enforced where the drift happens — in the stylesheets — because
 * prose cannot fail a build. The browser confirms the result (see the acceptance
 * script that compares the two controls' computed styles); these checks keep the
 * declarations honest in between.
 */

const UI_ROOT = resolve(import.meta.dir);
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

/** Comments carry the reasoning and would otherwise match the regexes below. */
function withoutComments(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, '');
}

type Rule = { selector: string; body: string; file: string };

function rules(): Rule[] {
  const found: Rule[] = [];
  for (const file of cssFiles()) {
    const source = withoutComments(readFileSync(file, 'utf8'));
    const pattern = /([^{}]+)\{([^{}]*)\}/g;
    for (const match of source.matchAll(pattern)) {
      const selector = match[1].trim().replace(/\s+/g, ' ');
      // Declarations only: an at-rule prelude or a nested block is not a rule.
      if (!selector || selector.startsWith('@')) continue;
      found.push({ selector, body: match[2], file: relative(UI_ROOT, file) });
    }
  }
  return found;
}

const ALL_RULES = rules();

function rulesFor(selector: string): Rule[] {
  const matches = ALL_RULES.filter((rule) =>
    rule.selector.split(',').some((part) => part.trim() === selector),
  );
  expect({ selector, matches: matches.length }).not.toEqual({ selector, matches: 0 });
  return matches;
}

/**
 * A selector can appear in more than one rule — a layout rule that only sizes it,
 * and the rule that draws it. Only the drawing rules carry a tone.
 */
function drawingRules(selector: string): Rule[] {
  const drawing = rulesFor(selector).filter((rule) => declaration(rule.body, 'background'));
  expect({ selector, drawing: drawing.length }).not.toEqual({ selector, drawing: 0 });
  return drawing;
}

function declaredIn(body: string): Array<{ name: string; raw: string }> {
  return body
    .split(';')
    .map((line) => line.trim())
    .filter((line) => line.startsWith('--'))
    .map((line) => ({ name: line.slice(0, line.indexOf(':')).trim(), raw: line }));
}

function declaration(body: string, property: string): string | undefined {
  const match = body.match(new RegExp(`(?:^|;)\\s*${property}\\s*:([^;]+)`, 'i'));
  return match?.[1].trim();
}

/**
 * Every rectangle that is a content surface, in the stylesheet that owns it. A
 * selector that loses its frame or its tone should fail here rather than quietly
 * render as a white card on a white page.
 */
const CONTENT_SURFACES = [
  '.dashboard-metrics .dashboard-metric.arcops-dashboard-metric',
  '.arcops-dashboard-panel > .dashboard-panel-body',
  '.dashboard-state-notice',
];

/** Ours. The range picker is kumo's component and is the reference, not a user. */
const AUTHORED_SEGMENTED_CONTROLS = [
  ['.chart-view-switch', 'track'],
  ['.chart-view-switch button', 'pill'],
] as const;

describe('content surfaces are one rectangle', () => {
  it.each(CONTENT_SURFACES)('%s draws the shared frame, radius and tone', (selector) => {
    for (const rule of drawingRules(selector)) {
      expect({
        selector,
        file: rule.file,
        border: declaration(rule.body, 'border'),
        radius: declaration(rule.body, 'border-radius'),
        background: declaration(rule.body, 'background'),
      }).toEqual({
        selector,
        file: rule.file,
        border: 'var(--arcops-surface-frame)',
        radius: 'var(--radius-surface)',
        background: 'var(--surface-inset)',
      });
    }
  });

  it('keeps one tone and one radius as the only literal values for a surface', () => {
    const tones = new Set(
      CONTENT_SURFACES.flatMap((selector) =>
        drawingRules(selector).map((rule) => declaration(rule.body, 'background')),
      ),
    );
    expect([...tones].sort()).toEqual(['var(--surface-inset)']);

    const radii = new Set(
      CONTENT_SURFACES.flatMap((selector) =>
        drawingRules(selector).map((rule) => declaration(rule.body, 'border-radius')),
      ),
    );
    expect([...radii]).toEqual(['var(--radius-surface)']);
  });

  it('draws the surface tokens in the stylesheet that owns tokens', () => {
    // design.md §4: `app.css` is the token home. A surface token declared in a
    // component stylesheet is how the two surfaces drifted apart before.
    // The token block carries a doubled selector so the app's values beat
    // Tailwind's theme (see design-tokens.test.ts).
    const owners = ALL_RULES.filter((rule) => rule.selector === ':root:root')
      .flatMap((rule) => declaredIn(rule.body).map((entry) => ({ ...entry, file: rule.file })))
      .filter((entry) => ['--arcops-surface-frame', '--surface-inset'].includes(entry.name))
      .map((entry) => ({ name: entry.name, file: entry.file }));
    expect(owners).toEqual([
      { name: '--surface-inset', file: 'app.css' },
      { name: '--arcops-surface-frame', file: 'app.css' },
    ]);
  });
});

/**
 * design.md §4: "Keyboard focus reads through the same background change as
 * hover" — no outer ring anywhere in the product. Two things have to stay true
 * for every focus rule in the product stylesheets, and both are checked globally
 * rather than against a list of selectors, because the list is what rots:
 *
 *  1. No focus rule may draw a ring. Deleting one is not enough either: with no
 *     `outline` declaration at all the user agent's own `outline: auto` draws a
 *     ring, which is exactly the state that fooled this work on 2026-09-13 — an
 *     "orange ring removed" change that had really swapped in Chrome's default.
 *  2. Each focus rule has to show *something*, or removing the ring would leave
 *     keyboard focus with no indication at all. A fill, a line, an ink change, a
 *     text decoration, or the inset field indicator all count.
 */
/**
 * Marketing keeps its own focus treatment: design.md §4 defers that
 * implementation, and its ring is drawn on a warm-paper canvas the product
 * grammars do not describe.
 */
const FOCUS_RULES = ALL_RULES.filter(
  (rule) =>
    (rule.file.split('/').pop() ?? rule.file) !== 'marketing.css' &&
    /:focus-(visible|within)\b/.test(rule.selector),
);

/** Bordered fields signal focus with the inset indicator instead of a state. */
const FIELD_SELECTOR = /^\s*(input|textarea|select)\b/;

describe('focus never draws a ring', () => {
  it('finds the focus rules to check', () => {
    expect(FOCUS_RULES.length).toBeGreaterThan(40);
  });

  it.each(FOCUS_RULES.map((rule) => [rule.selector, rule] as const))(
    '%s removes the ring and shows a state',
    (_selector, rule) => {
      const outline = declaration(rule.body, 'outline');
      const rings = outline !== undefined && !['none', '0', '0px'].includes(outline);
      const shows = ['background', 'border-color', 'color', 'text-decoration', 'box-shadow'].some(
        (property) => declaration(rule.body, property) !== undefined,
      );
      // The shell's `:where(*:focus, *:focus-visible)` rule only zeroes the ring
      // shadow variables; it is a neutralizer, not an indicator. The cover must
      // include plain `:focus` — Kumo triggers style `:focus` with ring
      // utilities, and pointer focus never matches `:focus-visible`, so a
      // focus-visible-only neutralizer lets the external ring through on
      // mouse click (2026-10-18 incident).
      const neutralizer = /^\.arcops-kumo-shell :where\(\*:focus\b/.test(rule.selector);
      expect({
        file: rule.file,
        ring: rings,
        shows: shows || neutralizer || FIELD_SELECTOR.test(rule.selector) || outline === 'none',
      }).toEqual({ file: rule.file, ring: false, shows: true });
    },
  );

  it('shell neutralizer covers pointer focus, not only :focus-visible', () => {
    // Mouse click focuses buttons/triggers WITHOUT matching :focus-visible, so
    // a :focus-visible-only zeroing never touches them (the 2026-10-18
    // external-ring incident). The neutralizer must zero the ring shadow
    // variables under plain :focus, from a zero-specificity :where() so
    // component-level focus styles still win.
    const shell = ALL_RULES.find(
      (rule) =>
        declaration(rule.body, '--tw-ring-shadow') === '0 0 #0000 !important' &&
        /^\.arcops-kumo-shell /.test(rule.selector),
    );
    expect(shell).toBeDefined();
    expect(shell!.selector).toContain(':where(');
    expect(shell!.selector).toMatch(/\*:focus\b/);
    expect(shell!.selector).toMatch(/\*:focus-visible\b/);
  });
});

describe('one expression for "pick one of N"', () => {
  it.each(AUTHORED_SEGMENTED_CONTROLS)('%s takes the shared %s', (selector, draws) => {
    const radius =
      draws === 'track' ? 'var(--segmented-track-radius)' : 'var(--segmented-pill-radius)';
    for (const rule of rulesFor(selector)) {
      expect({
        selector,
        file: rule.file,
        radius: declaration(rule.body, 'border-radius'),
      }).toEqual({
        selector,
        file: rule.file,
        radius,
      });
    }
  });

  it('selects with the shared pill, never with a raw tone', () => {
    const selected = ALL_RULES.filter(
      (rule) =>
        rule.selector.includes('.chart-view-switch button') ||
        rule.selector.includes('.segmented-tabs button'),
    ).filter((rule) => declaration(rule.body, 'background') !== undefined);

    const backgrounds = selected.map((rule) => declaration(rule.body, 'background'));
    // `transparent` is the resting state; the selected state must be the pill.
    expect(new Set(backgrounds)).toEqual(new Set(['transparent', 'var(--segmented-pill)']));
  });

  it('declares the track without a border, because the tone is the edge', () => {
    for (const rule of rulesFor('.chart-view-switch')) {
      expect({ file: rule.file, border: declaration(rule.body, 'border') }).toEqual({
        file: rule.file,
        border: '0',
      });
    }
  });

  it('keeps the segmented tokens in the token home, pointed at kumo', () => {
    // The reference is kumo's own segmented control, so the tone and pill are
    // kumo tokens rather than new literals; only the radius step is ours to name.
    const declared = ALL_RULES.filter((rule) => rule.selector === ':root:root').flatMap((rule) =>
      declaredIn(rule.body)
        .filter((entry) => entry.name.startsWith('--segmented-'))
        .map((entry) => entry.raw),
    );
    expect(declared).toEqual([
      '--segmented-track: var(--color-kumo-recessed)',
      '--segmented-track-radius: 0.375rem',
      '--segmented-pill: var(--color-kumo-base)',
      '--segmented-pill-radius: 0.25rem',
    ]);
  });
});
