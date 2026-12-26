#!/usr/bin/env node
/**
 * OSS export hygiene verification gate.
 * Scans an exported staging tree for internal brands, infrastructure hosts,
 * private paths, self-hosted CI runners, OpenBao paths, and missing OSS metadata.
 *
 * Usage:
 *   node scripts/oss-hygiene-check.mjs <target-dir> [--check-git]
 *   node scripts/oss-hygiene-check.mjs --root <target-dir> [--check-git]
 */
import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { extname, join, relative, resolve } from 'node:path';

function parseArgs(argv) {
  let root = null;
  let forceCheckGit = false;
  let skipCheckGit = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--root' && argv[i + 1]) {
      root = argv[i + 1];
      i += 1;
    } else if (arg.startsWith('--root=')) {
      root = arg.slice('--root='.length);
    } else if (arg === '--check-git') {
      forceCheckGit = true;
    } else if (arg === '--no-check-git') {
      skipCheckGit = true;
    } else if (!arg.startsWith('-') && !root) {
      root = arg;
    } else {
      console.error(`Unknown argument: ${arg}`);
      process.exit(2);
    }
  }

  if (!root) {
    console.error(
      'Usage: node scripts/oss-hygiene-check.mjs [--root] <target-dir> [--check-git] [--no-check-git]',
    );
    process.exit(2);
  }

  return { targetRoot: resolve(root), forceCheckGit, skipCheckGit };
}

const { targetRoot, forceCheckGit, skipCheckGit } = parseArgs(process.argv.slice(2));
if (!existsSync(targetRoot) || !statSync(targetRoot).isDirectory()) {
  console.error(`Target directory does not exist: ${targetRoot}`);
  process.exit(2);
}

const SKIP_DIRS = new Set(['.git', 'node_modules', '.output', 'dist', '.turbo', '.nitro']);

const BINARY_EXTS = new Set([
  '.png',
  '.jpg',
  '.jpeg',
  '.gif',
  '.webp',
  '.ico',
  '.woff',
  '.woff2',
  '.ttf',
  '.eot',
  '.gz',
  '.zip',
  '.tar',
  '.pdf',
  '.wasm',
]);

const FORBIDDEN_PATHS = [
  /^\.kamal(?:\/|$)/,
  /^config\/deploy.*\.ya?ml$/,
  /^apps\/server\/agent-knowledge\/sites(?:\/|$)/,
  /^docs\/runbooks(?:\/|$)/,
  /^docs\/context(?:\/|$)/,
  /^docs\/history(?:\/|$)/,
  /^\.devhost\.json$/,
  /^\.env(?:\.local|\.production)?$/,
];

const CONTENT_DENYLIST = [
  { name: 'brand:hotapi', pattern: /hotapi/i },
  { name: 'brand:legnext', pattern: /legnext/i },
  { name: 'brand:pngtubermaker', pattern: /pngtubermaker/i },
  { name: 'brand:pngtuber', pattern: /pngtuber/i },
  { name: 'brand:wodex', pattern: /wodex/i },
  { name: 'brand:playjoy3d', pattern: /playjoy3d/i },
  { name: 'brand:mahjus', pattern: /mahjus/i },
  { name: 'brand:vidcrawl', pattern: /vidcrawl/i },
  { name: 'brand:inkscan', pattern: /inkscan/i },
  { name: 'brand:velvetloop', pattern: /velvetloop/i },
  { name: 'brand:starryreel', pattern: /starryreel/i },
  { name: 'brand:starrymovie', pattern: /starrymovie/i },
  { name: 'brand:aistager', pattern: /aistager/i },
  { name: 'brand:arcward', pattern: /arcward/i },
  { name: 'brand:buzee', pattern: /buzee/i },
  { name: 'brand:open3dbuilds', pattern: /open3dbuilds/i },
  { name: 'brand:ledgercrate', pattern: /ledgercrate/i },
  { name: 'brand:pressandframe', pattern: /pressandframe/i },
  { name: 'brand:rawcast', pattern: /rawcast/i },
  { name: 'brand:tradequote', pattern: /tradequote/i },
  { name: 'brand:tritonix', pattern: /tritonix/i },
  { name: 'brand:tinypost', pattern: /tinypost/i },
  { name: 'infra:db-fsn1-1', pattern: /db-fsn1-1/i },
  { name: 'infra:app-fsn1-1', pattern: /app-fsn1-1/i },
  { name: 'infra:nab9', pattern: /\bnab9\b/i },
  { name: 'infra:tailscale-100.108', pattern: /100\.108\./ },
  { name: 'ci:self-hosted-arcops-runner', pattern: /runs-on:\s*arcops\b/i },
  { name: 'secrets:openbao-kv-path', pattern: /\bkv\/(?:infra|apps|personal|data|metadata)\//i },
  { name: 'secrets:openbao-host', pattern: /openbao\.[a-z0-9.-]+/i },
  { name: 'infra:r2-account-id', pattern: /4cbd8ba17c2f0d970ede50878f499719/i },
  { name: 'identity:huikaikai-email', pattern: /huikaikai@/i },
  { name: 'legacy:mika-avatar', pattern: /mika-avatar/i },
  { name: 'legacy:mika-computer-desktop', pattern: /mika-computer-desktop/i },
  { name: 'infra:arcops-employee', pattern: /arcops-employee/i },
  { name: 'infra:boat-dev', pattern: /boat\.dev/i },
  { name: 'infra:tailscale-100.110', pattern: /100\.110\./ },
];

const violations = [];
let scannedFiles = 0;

function walk(dir) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (SKIP_DIRS.has(entry.name)) continue;
    const fullPath = join(dir, entry.name);
    const relPath = relative(targetRoot, fullPath).replace(/\\/g, '/');

    for (const rule of FORBIDDEN_PATHS) {
      if (rule.test(relPath)) {
        violations.push(`${relPath}: forbidden private path matches ${rule}`);
      }
    }

    if (entry.isDirectory()) {
      walk(fullPath);
      continue;
    }

    if (BINARY_EXTS.has(extname(entry.name).toLowerCase())) continue;

    scannedFiles += 1;
    const content = readFileSync(fullPath, 'utf8');
    const lines = content.split('\n');
    if (relPath !== 'scripts/oss-hygiene-check.mjs') {
      for (let i = 0; i < lines.length; i += 1) {
        const line = lines[i];
        for (const rule of CONTENT_DENYLIST) {
          if (rule.pattern.test(line)) {
            violations.push(`${relPath}:${i + 1}: [${rule.name}] ${line.trim().slice(0, 140)}`);
          }
        }
      }
    }

    if (relPath.startsWith('.github/workflows/') && /\.ya?ml$/i.test(relPath)) {
      for (let i = 0; i < lines.length; i += 1) {
        const match = lines[i].match(/^\s*runs-on:\s*([^\s#]+)/);
        if (match && match[1] !== 'ubuntu-latest') {
          violations.push(
            `${relPath}:${i + 1}: workflow runner must be ubuntu-latest (found "${match[1]}")`,
          );
        }
      }
    }
  }
}

walk(targetRoot);

const licensePath = join(targetRoot, 'LICENSE');
if (!existsSync(licensePath)) {
  violations.push('LICENSE: missing root LICENSE file');
} else {
  const licenseText = readFileSync(licensePath, 'utf8');
  if (
    !licenseText.includes('GNU AFFERO GENERAL PUBLIC LICENSE') ||
    !licenseText.includes('Version 3')
  ) {
    violations.push('LICENSE: expected GNU AFFERO GENERAL PUBLIC LICENSE Version 3');
  }
}

const cliLicensePath = join(targetRoot, 'packages/cli/LICENSE');
if (!existsSync(cliLicensePath)) {
  violations.push('packages/cli/LICENSE: missing CLI MIT LICENSE file');
} else {
  const cliLicenseText = readFileSync(cliLicensePath, 'utf8');
  if (!/\bMIT\b/.test(cliLicenseText) || !cliLicenseText.includes('Permission is hereby granted')) {
    violations.push('packages/cli/LICENSE: expected MIT license');
  }
}

const ciPath = join(targetRoot, '.github/workflows/ci.yml');
if (!existsSync(ciPath)) {
  violations.push('.github/workflows/ci.yml: missing exported OSS CI workflow');
}

const REQUIRED_OSS_FILES = [
  'README.md',
  'CONTRIBUTING.md',
  'SECURITY.md',
  'CODE_OF_CONDUCT.md',
  'CHANGELOG.md',
  '.github/workflows/release.yml',
  '.github/ISSUE_TEMPLATE/bug_report.yml',
  '.github/ISSUE_TEMPLATE/feature_request.yml',
  '.github/ISSUE_TEMPLATE/config.yml',
  '.github/PULL_REQUEST_TEMPLATE.md',
  'docs/assets/arcops-hero-banner.png',
  'docs/assets/arcops-social-preview.png',
];
for (const relReq of REQUIRED_OSS_FILES) {
  if (!existsSync(join(targetRoot, relReq))) {
    violations.push(`${relReq}: missing required public OSS repository file`);
  }
}

const FORBIDDEN_COMMIT_ATTRIBUTION =
  /(?:claude|anthropic|multica|copilot|cursor|codex|kimi-msi|tritonix\.cn)/i;

let scannedCommits = 0;
const hasGitDir = existsSync(join(targetRoot, '.git'));
const shouldCheckGit = !skipCheckGit && (forceCheckGit || hasGitDir);

if (shouldCheckGit) {
  if (!hasGitDir) {
    violations.push('.git: --check-git requested but target directory is not a git repository');
  } else {
    let hasHead = false;
    try {
      execFileSync('git', ['-C', targetRoot, 'rev-parse', '--verify', 'HEAD'], {
        stdio: 'pipe',
      });
      hasHead = true;
    } catch (err) {
      const stderr = String(err?.stderr ?? err?.message ?? '').trim();
      const isUnbornRepo =
        /Needed a single revision|unknown revision|ambiguous argument 'HEAD'/i.test(stderr);
      if (forceCheckGit || !isUnbornRepo) {
        violations.push(
          `git: failed to resolve HEAD for commit attribution check (${stderr || 'git rev-parse failed'})`,
        );
      }
    }

    if (hasHead) {
      const logOut = execFileSync(
        'git',
        ['-C', targetRoot, 'log', '--format=%H%x1f%an%x1f%ae%x1f%cn%x1f%ce%x1f%B%x1e'],
        { encoding: 'utf8', maxBuffer: 50 * 1024 * 1024 },
      );
      const records = logOut.split('\x1e').filter((entry) => entry.trim().length > 0);
      for (const record of records) {
        const [
          sha = '',
          authorName = '',
          authorEmail = '',
          committerName = '',
          committerEmail = '',
          body = '',
        ] = record.trimStart().split('\x1f');
        const shortSha = sha.slice(0, 10);
        scannedCommits += 1;

        if (FORBIDDEN_COMMIT_ATTRIBUTION.test(authorEmail)) {
          violations.push(`git:${shortSha}: forbidden author email "${authorEmail}"`);
        }
        if (FORBIDDEN_COMMIT_ATTRIBUTION.test(committerEmail)) {
          violations.push(`git:${shortSha}: forbidden committer email "${committerEmail}"`);
        }
        if (FORBIDDEN_COMMIT_ATTRIBUTION.test(authorName)) {
          violations.push(`git:${shortSha}: forbidden author name "${authorName}"`);
        }
        if (FORBIDDEN_COMMIT_ATTRIBUTION.test(committerName)) {
          violations.push(`git:${shortSha}: forbidden committer name "${committerName}"`);
        }

        for (const bodyLine of body.split('\n')) {
          if (
            /^\s*Co-Authored-By:/i.test(bodyLine) &&
            FORBIDDEN_COMMIT_ATTRIBUTION.test(bodyLine)
          ) {
            violations.push(
              `git:${shortSha}: forbidden Co-Authored-By trailer "${bodyLine.trim().slice(0, 120)}"`,
            );
          }
        }
      }
    }
  }
}

const serverJsonPath = join(targetRoot, 'server.json');
if (existsSync(serverJsonPath)) {
  const serverJson = JSON.parse(readFileSync(serverJsonPath, 'utf8'));
  const desc = String(serverJson.description ?? '');
  if (desc.length === 0 || desc.length > 100) {
    violations.push(`server.json: description must be 1..100 chars (got ${desc.length})`);
  }
}

const pluginsRoot = join(targetRoot, 'distribution/plugins');
if (existsSync(pluginsRoot)) {
  for (const forbidden of ['.mcp.json', 'mcp.json']) {
    if (existsSync(join(pluginsRoot, forbidden))) {
      violations.push(
        `distribution/plugins/${forbidden}: forbidden root MCP config (breaks strict validation)`,
      );
    }
  }
  const sharedSkillPath = join(pluginsRoot, 'skills/arcops/SKILL.md');
  if (existsSync(sharedSkillPath)) {
    const skillText = readFileSync(sharedSkillPath, 'utf8');
    if (/\bclaude\b|\banthropic\b/i.test(skillText)) {
      violations.push('distribution/plugins/skills/arcops/SKILL.md: must stay provider-neutral');
    }
  }
  const agyManifestPath = join(pluginsRoot, '.antigravity-plugin/plugin.json');
  if (existsSync(agyManifestPath)) {
    const agy = JSON.parse(readFileSync(agyManifestPath, 'utf8'));
    const agyDesc = String(agy.description ?? '');
    if (agyDesc.length < 120 || agyDesc.length > 160) {
      violations.push(
        `distribution/plugins/.antigravity-plugin/plugin.json: description must be 120..160 chars (got ${agyDesc.length})`,
      );
    }
  }
  for (const relManifest of [
    'distribution/plugins/.claude-plugin/plugin.json',
    'distribution/plugins/.antigravity-plugin/plugin.json',
    'distribution/plugins/.cursor-plugin/plugin.json',
    'distribution/openai/plugin.json',
  ]) {
    const manifestPath = join(targetRoot, relManifest);
    if (existsSync(manifestPath)) {
      const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
      if (/arcolabs/i.test(String(manifest.author?.name ?? ''))) {
        violations.push(`${relManifest}: author.name must be product name (Arcops), not arcolabs`);
      }
    }
  }
}

if (violations.length > 0) {
  console.error(`OSS hygiene check FAILED with ${violations.length} violation(s):`);
  for (const v of violations.slice(0, 100)) {
    console.error(`  - ${v}`);
  }
  if (violations.length > 100) {
    console.error(`  ... and ${violations.length - 100} more`);
  }
  process.exit(1);
}

console.log(
  `OSS hygiene check PASSED: ${scannedFiles} files scanned${shouldCheckGit ? `, ${scannedCommits} commits checked` : ''}, 0 violations.`,
);
