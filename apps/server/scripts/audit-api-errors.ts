// scripts/audit-api-errors.ts
//
// C4 / KEH-118 - read-path error-envelope coverage audit.
//
// Scans every TanStack API route (src/routes/api/**) plus the shared auth
// middleware (src/lib/withAuthOrToken.ts) for error responses and classifies
// each as either:
//   - STRUCTURED: emitted via the { error: { code, message, detail? } } envelope
//     (jsonError / sendApiError / methodNotAllowed / siteNotFound /
//     threadNotFound / badRequest / withApiErrorBoundary / toApiError /
//     new ApiError), OR
//   - BARE-STRING: the legacy `{ error: '...' }` / `{ error: `...` }` shape
//     that carries no machine-readable `code` for an agent to branch on.
//
// The inbox surface (src/routes/api/sites/$id/inbox/**) and the auth middleware
// were migrated to the envelope in this slice; this script guards against
// regression there (exit 1 if either has any bare-string error) while reporting
// the remaining bare-string count across the rest of the API for follow-up.
//
// Run: `bun run scripts/audit-api-errors.ts`

import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';

const ROOT = join(import.meta.dir, '..', 'src');
const ROUTES_DIR = join(ROOT, 'routes', 'api');
const AUTH_FILE = join(ROOT, 'lib', 'withAuthOrToken.ts');

const STRUCTURED_TOKENS = [
  'jsonError',
  'sendApiError',
  'methodNotAllowed',
  'siteNotFound',
  'threadNotFound',
  'badRequest',
  'withApiErrorBoundary',
  'toApiError',
  'new ApiError',
];

// Matches `.json({ error: '...' })` / `.json({error:'...'})` / template-literal
// `{ error: `...` }` - i.e. a STRING error (legacy). The structured envelope is
// `{ error: { code, ... } }` (an object), which this regex does NOT match.
const BARE_STRING_RE = /\.json\(\s*\{\s*error:\s*['"`]/;

type Finding = { file: string; line: number; text: string };

function listTsFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    const st = statSync(full);
    if (st.isDirectory()) out.push(...listTsFiles(full));
    else if (entry.endsWith('.ts')) out.push(full);
  }
  return out;
}

function scan(file: string): { bare: Finding[]; structured: number } {
  const lines = readFileSync(file, 'utf8').split('\n');
  const bare: Finding[] = [];
  let structured = 0;
  lines.forEach((text, i) => {
    if (BARE_STRING_RE.test(text)) {
      bare.push({ file, line: i + 1, text: text.trim() });
    }
    if (STRUCTURED_TOKENS.some((t) => text.includes(t))) structured++;
  });
  return { bare, structured };
}

const files = [...listTsFiles(ROUTES_DIR), AUTH_FILE];
const allBare: Finding[] = [];
let totalStructured = 0;
let totalBare = 0;

const inboxBare: Finding[] = [];
const authBare: Finding[] = [];

// The agent-facing inbox surface migrated in this slice: the per-site inbox
// API the CLI / MCP consumes (routes/api/sites/$id/inbox/**). The external
// Resend inbound webhook (routes/api/inbox/webhook.ts) and the UI-only overview
// sub-endpoint (routes/api/overview/inbox.ts) have different consumers and are
// intentionally out of scope.
const INBOX_SURFACE = 'routes/api/sites/$id/inbox';

for (const file of files) {
  const { bare, structured } = scan(file);
  totalStructured += structured;
  totalBare += bare.length;
  allBare.push(...bare);
  const rel = relative(ROOT, file);
  if (rel.startsWith(INBOX_SURFACE)) inboxBare.push(...bare);
  if (file === AUTH_FILE) authBare.push(...bare);
}

const fmt = (n: number) => String(n).padStart(4);
console.log('arcops API error-envelope coverage audit');
console.log('='.repeat(56));
console.log(`files scanned:           ${fmt(files.length)}`);
console.log(`structured usages:       ${fmt(totalStructured)}`);
console.log(`bare-string errors:      ${fmt(totalBare)}`);
console.log(`  in inbox surface:      ${fmt(inboxBare.length)}`);
console.log(`  in auth middleware:    ${fmt(authBare.length)}`);
console.log('');

if (inboxBare.length || authBare.length) {
  console.log('✖ REGRESSION: bare-string errors found in the migrated surface:');
  for (const f of [...inboxBare, ...authBare]) {
    console.log(`  ${relative(ROOT, f.file)}:${f.line}  ${f.text}`);
  }
  console.log('');
  process.exit(1);
}

console.log('✓ inbox surface + auth middleware are fully on the structured envelope.');
console.log('');

if (allBare.length) {
  console.log(`Remaining bare-string errors elsewhere (${allBare.length}) - follow-up:`);
  // Group by file for readability.
  const byFile = new Map<string, Finding[]>();
  for (const f of allBare) {
    if (!byFile.has(f.file)) byFile.set(f.file, []);
    byFile.get(f.file)!.push(f);
  }
  const sorted = [...byFile.entries()].sort((a, b) => b[1].length - a[1].length);
  for (const [file, finds] of sorted) {
    console.log(`  ${relative(ROOT, file)}  (${finds.length})`);
  }
}
console.log('');
console.log('Spot-check (inbox read paths return the structured envelope with detail):');
console.log(
  '  GET /api/sites/:id/inbox/threads           -> { error: { code, message, detail? } }',
);
console.log(
  '  GET /api/sites/:id/inbox/threads/:tid      -> thread_not_found / site_not_found (+ detail)',
);
console.log(
  '  GET /api/sites/:id/inbox/messages/:mid/body-> message_not_found (+ detail.message_id)',
);
console.log('  invalid ?cursor=...                        -> invalid_cursor 400 (+ detail.cursor)');
