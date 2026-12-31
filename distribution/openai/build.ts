/**
 * Checks the OpenAI plugin package against submission limits and zips it.
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';

const root = import.meta.dir;
const plugin = JSON.parse(readFileSync(join(root, 'plugin.json'), 'utf8'));
const mcp = JSON.parse(readFileSync(join(root, 'mcp.json'), 'utf8'));
const ui = plugin.extensions['com.openai'].interface;
const review = plugin.extensions['com.openai'].review;
const problems: string[] = [];
const check = (ok: boolean, message: string) => {
  if (!ok) problems.push(message);
};

check(
  /^[a-z0-9]+(-[a-z0-9]+)*$/.test(plugin.name) && plugin.name.length <= 64,
  'name: lowercase, hyphens, <= 64',
);
check(plugin.description.length <= 4000, 'description <= 4000');
check(ui.displayName.length <= 30, `displayName <= 30 (${ui.displayName.length})`);
check(ui.shortDescription.length <= 30, `shortDescription <= 30 (${ui.shortDescription.length})`);
check(ui.longDescription.length <= 4000, `longDescription <= 4000 (${ui.longDescription.length})`);
check(ui.developerName.length <= 80, 'developerName <= 80');
check(
  ui.capabilities.length <= 20 && ui.capabilities.every((c: string) => c.length <= 120),
  'capabilities <= 20 x 120',
);
check(
  !/\b(mcp|plugin)\b/i.test(ui.displayName),
  'displayName must not append MCP or Plugin (guidelines 1.3)',
);
check(
  !/arcolabs/i.test(plugin.author?.name ?? ''),
  'author.name must be product name (Arcops), not arcolabs',
);
for (const key of ['websiteURL', 'supportURL', 'privacyPolicyURL', 'termsOfServiceURL']) {
  check(String(ui[key] ?? '').startsWith('https://'), `${key} must be https`);
}
check(
  Array.isArray(ui.defaultPrompt) &&
    ui.defaultPrompt.length <= 3 &&
    ui.defaultPrompt.every((p: string) => p.length <= 128),
  'defaultPrompt <= 3 x 128',
);
check((plugin.keywords ?? []).length <= 25, 'keywords <= 25');
check(review.commerce === false, 'commerce must be false');

// Listing text must not advertise pricing, credits, trials, promotions, or rival brands.
const listingText = [
  plugin.description,
  ui.shortDescription,
  ui.longDescription,
  ...ui.defaultPrompt,
  ...ui.capabilities,
].join('\n');
for (const banned of [
  /\$\d/,
  /\bprice|pricing\b/i,
  /\bfree\b/i,
  /\btrial\b/i,
  /\bcredit(s)?\b/i,
  /\bdiscount|promo/i,
  /\bsubscri/i,
  /\bupgrade\b/i,
  /\bclaude\b/i,
  /\banthropic\b/i,
]) {
  check(!banned.test(listingText), `listing text matches ${banned}`);
}

check(review.test_cases.positive.length === 5, '5 positive test cases');
check(review.test_cases.negative.length === 3, '3 negative test cases');
const servers = Object.values(mcp.mcpServers) as Array<{
  type: string;
  url: string;
  headers?: unknown;
  extensions?: {
    'com.openai'?: {
      auth?: {
        type?: string;
        authorizationUrl?: string;
        tokenUrl?: string;
        registrationUrl?: string;
        client?: { mode?: string };
      };
    };
  };
}>;
check(servers.length === 1, 'exactly one MCP server');
check(
  servers.every((s) => s.type === 'streamable-http' && s.url.startsWith('https://') && !s.headers),
  'remote https server without static headers',
);
for (const s of servers) {
  const auth = s.extensions?.['com.openai']?.auth;
  if (auth?.type === 'oauth' || auth?.type === 'mixed') {
    check(
      Boolean(auth.authorizationUrl?.startsWith('https://')),
      'OAuth server must declare https authorizationUrl',
    );
    check(
      Boolean(auth.tokenUrl?.startsWith('https://')),
      'OAuth server must declare https tokenUrl',
    );
    if (auth.client?.mode === 'dcr') {
      check(
        Boolean(auth.registrationUrl?.startsWith('https://')),
        'DCR OAuth server must declare https registrationUrl',
      );
    }
  }
}
for (const icon of new Set([ui.logo, ui.composerIcon] as string[])) {
  const path = join(root, icon);
  check(existsSync(path), `missing ${icon}`);
  if (existsSync(path)) {
    const buf = readFileSync(path);
    const w = buf.readUInt32BE(16);
    const h = buf.readUInt32BE(20);
    check(
      buf.subarray(1, 4).toString() === 'PNG' &&
        w === h &&
        w >= 48 &&
        w <= 4096 &&
        statSync(path).size <= 5 * 1024 * 1024,
      `${icon} must be a square PNG 48-4096 px, <= 5 MiB (got ${w}x${h})`,
    );
  }
}

const skillDirs = readdirSync(join(root, 'skills'));
for (const dir of skillDirs) {
  const text = readFileSync(join(root, 'skills', dir, 'SKILL.md'), 'utf8');
  check(
    /^---\nname: [a-z0-9-]+\ndescription: (?:".+"|.+)\n---\n/.test(text),
    `skills/${dir}/SKILL.md front matter`,
  );
  check(!/\bclaude\b|\banthropic\b/i.test(text), `skills/${dir} must be provider-neutral`);
  check(
    !/\$\d|\bprice|pricing\b|\bfree\b|\btrial\b|\bcredit(s)?\b|\bsubscri|\bupgrade\b/i.test(text),
    `skills/${dir} must not contain pricing or monetization copy`,
  );
}

const all = [
  JSON.stringify(plugin),
  JSON.stringify(mcp),
  ...skillDirs.map((d) => readFileSync(join(root, 'skills', d, 'SKILL.md'), 'utf8')),
].join('\n');
check(
  !/(client_?secret|password|BEGIN [A-Z ]*PRIVATE KEY|sk_live_|rk_live_)/i.test(all),
  'package must not contain credentials',
);

if (problems.length) {
  console.error('Package check failed:\n- ' + problems.join('\n- '));
  process.exit(1);
}

const dist = join(root, 'dist');
rmSync(dist, { recursive: true, force: true });
mkdirSync(dist);
const zip = join(dist, 'arcops-openai-plugin.zip');
const proc = Bun.spawnSync(
  ['zip', '-r', '-q', '-X', zip, 'plugin.json', 'mcp.json', 'assets', 'skills'],
  { cwd: root, stderr: 'pipe' },
);
if (proc.exitCode !== 0) {
  throw new Error(`zip failed: ${proc.stderr.toString()}`);
}
console.log(JSON.stringify({ ok: true, zip, bytes: statSync(zip).size, skills: skillDirs.length }));
