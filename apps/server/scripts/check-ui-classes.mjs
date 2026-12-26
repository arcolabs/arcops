#!/usr/bin/env node
// scripts/check-ui-classes.mjs
//
// UI class coverage guard: every class token written into a TSX `className`
// must hit at least one rule in some src/** stylesheet. A class with zero
// matching rules renders unstyled and nothing fails — typecheck, lint, and
// tests are all blind to it. This is the static half of the fix; the other
// half is visual acceptance on the pages that matter.
//
// The committed baseline (scripts/ui-class-baseline.txt) is a SHRINK-ONLY
// ratchet, same discipline as the tenant guard: tokens on the list are
// grandfathered misses to burn down; a NEW className token that hits no CSS
// rule fails CI. When you fix a grandfathered token (add its rule or remove
// the class), delete its line from the baseline in the same PR.
//
// Modes:
//   (none)   check (CI gate). Exit 0 when no new violations, 1 otherwise.
//   --init   one-time bootstrap: baseline = current misses. Refuses to
//            overwrite an existing baseline so it can never re-bless.

import { execSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const baselinePath = join(root, 'scripts', 'ui-class-baseline.txt');
const init = process.argv.includes('--init');

function listFiles(glob) {
  return execSync(`find src -name "${glob}"`, { cwd: root, encoding: 'utf8' })
    .trim()
    .split('\n')
    .filter(Boolean);
}

// Class selectors in CSS: every dot-led identifier after comments, url(...)
// and quoted strings are stripped (so asset paths never register). The match
// is intentionally not boundary-anchored: in a compound selector like
// `.foo.is-error` the state class must count as defined too.
function collectDefined() {
  const defined = new Set();
  const re = /\.([a-zA-Z][\w-]*)/g;
  for (const file of listFiles('*.css')) {
    const text = readFileSync(join(root, file), 'utf8')
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/url\([^)]*\)/g, '')
      .replace(/"[^"]*"|'[^']*'/g, '');
    let match;
    while ((match = re.exec(text))) defined.add(match[1]);
  }
  return defined;
}

// Literal className usage in TSX: plain string literals, plus template
// literals that are fully static. A template containing `${...}` builds its
// class at runtime and cannot be checked statically — it is skipped whole,
// because the static prefix fragment (`arcops-site-view-`) is not a class.
// Conditional objects (clsx-style) are out of scope on purpose — the guard
// covers the dominant literal form and stays false-positive free.
function collectUsed() {
  const used = new Map(); // token -> first file using it
  const literalRe = /className\s*=\s*"([^"]*)"/g;
  const templateRe = /className\s*=\s*\{`([^`]*)`\}/g;
  const addTokens = (text, file) => {
    for (const token of text.split(/\s+/)) {
      if (!token) continue;
      if (!used.has(token)) used.set(token, file);
    }
  };
  for (const file of listFiles('*.tsx')) {
    const text = readFileSync(join(root, file), 'utf8');
    let match;
    while ((match = literalRe.exec(text))) addTokens(match[1], file);
    while ((match = templateRe.exec(text))) {
      if (!match[1].includes('${')) addTokens(match[1], file);
    }
  }
  return used;
}

function loadBaseline() {
  if (!existsSync(baselinePath)) return null;
  return new Set(
    readFileSync(baselinePath, 'utf8')
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => line && !line.startsWith('#')),
  );
}

const defined = collectDefined();
const used = collectUsed();
const misses = new Map([...used].filter(([token]) => !defined.has(token)));

if (init) {
  if (existsSync(baselinePath)) {
    console.error('ui-class-guard: baseline already exists; refusing to re-bless.');
    process.exit(1);
  }
  const lines = [
    '# UI class coverage baseline (check-ui-classes.mjs). SHRINK-ONLY:',
    '# delete a line when its token gains a CSS rule or leaves the codebase.',
    ...[...misses.keys()].sort(),
  ];
  writeFileSync(baselinePath, lines.join('\n') + '\n');
  console.log(`ui-class-guard: wrote baseline with ${misses.size} tokens.`);
  process.exit(0);
}

const baseline = loadBaseline();
if (baseline === null) {
  console.error('ui-class-guard: no baseline found. Run with --init to bootstrap.');
  process.exit(1);
}

const fresh = [...misses].filter(([token]) => !baseline.has(token));
const stale = [...baseline].filter((token) => defined.has(token) || !used.has(token));

if (stale.length > 0) {
  console.log('ui-class-guard: baseline lines ready to remove (now styled or gone):');
  for (const token of stale.sort()) console.log(`  ${token}`);
}

if (fresh.length > 0) {
  console.error('ui-class-guard: className tokens with no matching CSS rule:');
  for (const [token, file] of fresh.sort()) console.error(`  ${token}  (${file})`);
  console.error('Add a rule, drop the class, or — only for intentional hooks — baseline it.');
  process.exit(1);
}

console.log(
  `ui-class-guard: ok (${used.size} tokens checked, ${misses.size} grandfathered, ${stale.length} stale).`,
);
