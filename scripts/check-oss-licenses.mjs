#!/usr/bin/env node
/**
 * Audits installed workspace `node_modules` licenses against an AGPL-3.0
 * compatibility allowlist. Exits non-zero if any package declares an unknown,
 * missing, proprietary, or AGPL-3.0-incompatible license.
 *
 * Usage: node scripts/check-oss-licenses.mjs [target-dir]
 */
import { existsSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import { join, resolve } from 'node:path';

const targetRoot = resolve(process.argv[2] ?? join(import.meta.dirname, '..'));

const AGPL3_COMPATIBLE_LICENSES = new Set([
  'mit',
  'mit-0',
  'isc',
  'apache-2.0',
  'apache 2.0',
  'bsd-2-clause',
  'bsd-3-clause',
  'bsd-3-clause-clear',
  '0bsd',
  'unlicense',
  'cc0-1.0',
  'cc-by-3.0',
  'cc-by-4.0',
  'blueoak-1.0.0',
  'python-2.0',
  'mpl-2.0',
  'lgpl-2.1',
  'lgpl-2.1-only',
  'lgpl-2.1-or-later',
  'lgpl-3.0',
  'lgpl-3.0-only',
  'lgpl-3.0-or-later',
  'gpl-3.0',
  'gpl-3.0-only',
  'gpl-3.0-or-later',
  'agpl-3.0',
  'agpl-3.0-only',
  'agpl-3.0-or-later',
  'wtfpl',
  'zlib',
  'artistic-2.0',
  'ofl-1.1',
]);

function stripOuterParens(expr) {
  let s = expr.trim();
  while (s.startsWith('(') && s.endsWith(')')) {
    let depth = 0;
    let wrapsWhole = true;
    for (let i = 0; i < s.length; i += 1) {
      if (s[i] === '(') depth += 1;
      else if (s[i] === ')') depth -= 1;
      if (depth === 0 && i < s.length - 1) {
        wrapsWhole = false;
        break;
      }
    }
    if (!wrapsWhole || depth !== 0) break;
    s = s.slice(1, -1).trim();
  }
  return s;
}

function splitTopLevel(expr, op) {
  const parts = [];
  let depth = 0;
  let lastIdx = 0;
  const token = ` ${op} `;
  for (let i = 0; i < expr.length; i += 1) {
    const ch = expr[i];
    if (ch === '(') depth += 1;
    else if (ch === ')') depth -= 1;
    else if (depth === 0 && expr.slice(i, i + token.length).toUpperCase() === token) {
      parts.push(expr.slice(lastIdx, i));
      lastIdx = i + token.length;
      i += token.length - 1;
    }
  }
  if (parts.length === 0) return null;
  parts.push(expr.slice(lastIdx));
  return parts;
}

function isSpdxCompatible(rawExpr) {
  if (!rawExpr || typeof rawExpr !== 'string') return false;
  const expr = stripOuterParens(rawExpr);
  if (!expr) return false;

  const orParts = splitTopLevel(expr, 'OR');
  if (orParts) {
    return orParts.some((part) => isSpdxCompatible(part));
  }

  const andParts = splitTopLevel(expr, 'AND');
  if (andParts) {
    return andParts.every((part) => isSpdxCompatible(part));
  }

  // Handle legacy slash-separated OR expressions (e.g. "MIT/Apache-2.0")
  if (expr.includes('/')) {
    return expr.split('/').some((part) => isSpdxCompatible(part));
  }

  const baseId = expr
    .replace(/\s+WITH\s+.+$/i, '')
    .trim()
    .toLowerCase();
  return AGPL3_COMPATIBLE_LICENSES.has(baseId);
}

function extractDeclaredLicense(pkg) {
  if (typeof pkg.license === 'string' && pkg.license.trim()) {
    return pkg.license.trim();
  }
  if (pkg.license && typeof pkg.license === 'object' && typeof pkg.license.type === 'string') {
    return pkg.license.type.trim();
  }
  if (Array.isArray(pkg.licenses) && pkg.licenses.length > 0) {
    const parts = pkg.licenses
      .map((entry) => (typeof entry === 'string' ? entry : entry?.type))
      .filter((v) => typeof v === 'string' && v.trim().length > 0)
      .map((v) => v.trim());
    if (parts.length > 0) {
      return parts.length === 1 ? parts[0] : `(${parts.join(' OR ')})`;
    }
  }
  return null;
}

function collectNodeModulesRoots(root) {
  const roots = [join(root, 'node_modules')];
  for (const parent of ['apps', 'packages']) {
    const parentDir = join(root, parent);
    if (!existsSync(parentDir)) continue;
    for (const entry of readdirSync(parentDir, { withFileTypes: true })) {
      if (entry.isDirectory()) {
        roots.push(join(parentDir, entry.name, 'node_modules'));
      }
    }
  }
  return roots;
}

const visitedDirs = new Set();
const seenPackages = new Map();
const distribution = new Map();
const incompatible = [];

function scanNodeModules(nmDir) {
  if (!existsSync(nmDir)) return;
  let realNmDir;
  try {
    realNmDir = realpathSync(nmDir);
  } catch {
    return;
  }
  if (visitedDirs.has(realNmDir)) return;
  visitedDirs.add(realNmDir);

  for (const entry of readdirSync(realNmDir, { withFileTypes: true })) {
    if (entry.name.startsWith('.')) continue;
    const entryPath = join(realNmDir, entry.name);
    if (entry.name.startsWith('@')) {
      scanNodeModules(entryPath);
      continue;
    }

    let pkgDir;
    try {
      pkgDir = realpathSync(entryPath);
    } catch {
      continue;
    }
    if (!pkgDir.includes('node_modules')) continue;

    const pkgJsonPath = join(pkgDir, 'package.json');
    if (existsSync(pkgJsonPath)) {
      const pkg = JSON.parse(readFileSync(pkgJsonPath, 'utf8'));
      const key = `${pkg.name ?? entry.name}@${pkg.version ?? '0.0.0'}`;
      if (!seenPackages.has(key)) {
        const declared = extractDeclaredLicense(pkg);
        seenPackages.set(key, declared ?? 'MISSING');
        const label = declared ?? 'MISSING';
        distribution.set(label, (distribution.get(label) ?? 0) + 1);
        if (!declared || !isSpdxCompatible(declared)) {
          incompatible.push({ pkg: key, license: label });
        }
      }
    }

    scanNodeModules(join(pkgDir, 'node_modules'));
  }
}

for (const root of collectNodeModulesRoots(targetRoot)) {
  scanNodeModules(root);
}

if (seenPackages.size === 0) {
  console.error(
    `License audit FAILED: no installed packages found under ${targetRoot}/node_modules`,
  );
  process.exit(1);
}

if (incompatible.length > 0) {
  console.error(
    `License audit FAILED: ${incompatible.length} incompatible/unknown package license(s) out of ${seenPackages.size}:`,
  );
  for (const item of incompatible) {
    console.error(`  - ${item.pkg}: ${item.license}`);
  }
  process.exit(1);
}

const top = [...distribution.entries()]
  .sort((a, b) => b[1] - a[1])
  .slice(0, 8)
  .map(([lic, count]) => `${lic}:${count}`)
  .join(', ');
console.log(
  `License audit PASSED: ${seenPackages.size} unique packages scanned, 0 incompatible (${top}).`,
);
