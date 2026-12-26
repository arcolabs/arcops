#!/usr/bin/env node
/**
 * Deterministic client bundle leak & size budget gate for apps/server.
 *
 * Fails the build if:
 *   1. Server-only modules or packages (drizzle-orm, postgres, stripe SDK,
 *      better-auth server adapters, @aws-sdk/client-s3, better-sqlite3,
 *      ioredis, node:* builtins) leak into `.output/public/assets/*.js`.
 *   2. Any client JS chunk exceeds its raw byte budget.
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';

const ASSETS_DIR = join(new URL('..', import.meta.url).pathname, '.output/public/assets');

const FORBIDDEN_CHUNK_PREFIXES = [
  'tenant-',
  'site-share-links-',
  'server-sync-',
  'public-shared-report.server-',
];

const FORBIDDEN_MARKERS = [
  { label: 'drizzle-orm', pattern: /drizzle-orm|pgTable\(/ },
  { label: 'stripe-sdk', pattern: /StripeSignatureVerificationError|StripeResource|stripe-node/ },
  { label: 'postgres-driver', pattern: /postgres\.js|POSTGRES_URL|pg_catalog/ },
  { label: 'better-sqlite3', pattern: /better-sqlite3/ },
  { label: 'aws-sdk-s3', pattern: /@aws-sdk\/client-s3|PutObjectCommand|GetObjectCommand/ },
  { label: 'better-auth-server', pattern: /drizzleAdapter|better-auth\/adapters/ },
  { label: 'ioredis', pattern: /\bioredis\b/ },
  {
    label: 'node-builtin',
    pattern:
      /["']node:(?:crypto|fs|path|http|https|net|tls|zlib|dns|dns\/promises|child_process)["']/,
  },
];

const MAX_NON_CHART_CHUNK_BYTES = 450 * 1024;
const MAX_CHART_CHUNK_BYTES = 800 * 1024;

function formatKb(bytes) {
  return `${(bytes / 1024).toFixed(1)} KiB`;
}

const files = readdirSync(ASSETS_DIR).filter((name) => name.endsWith('.js'));
if (files.length === 0) {
  console.error(`[verify-client-bundle] No JS assets found in ${ASSETS_DIR}`);
  process.exit(1);
}

const errors = [];
let largestNonChart = { name: '', size: 0 };
let totalJsBytes = 0;

for (const file of files) {
  const fullPath = join(ASSETS_DIR, file);
  const size = statSync(fullPath).size;
  totalJsBytes += size;

  for (const prefix of FORBIDDEN_CHUNK_PREFIXES) {
    if (file.startsWith(prefix)) {
      errors.push(
        `Forbidden server-only chunk emitted to client assets: ${file} (${formatKb(size)})`,
      );
    }
  }

  const isChart = file.startsWith('echart-');
  const limit = isChart ? MAX_CHART_CHUNK_BYTES : MAX_NON_CHART_CHUNK_BYTES;
  if (size > limit) {
    errors.push(`Client chunk ${file} exceeds budget: ${formatKb(size)} > ${formatKb(limit)}`);
  }
  if (!isChart && size > largestNonChart.size) {
    largestNonChart = { name: file, size };
  }

  const content = readFileSync(fullPath, 'utf8');
  for (const marker of FORBIDDEN_MARKERS) {
    if (marker.pattern.test(content)) {
      errors.push(`Server-only marker "${marker.label}" leaked into client chunk ${file}`);
    }
  }
}

if (errors.length > 0) {
  console.error('[verify-client-bundle] FAILED:');
  for (const err of errors) {
    console.error(`  - ${err}`);
  }
  process.exit(1);
}

console.log(
  `Verified client bundle (${files.length} JS chunks, total ${formatKb(totalJsBytes)}, largest non-chart ${largestNonChart.name} ${formatKb(largestNonChart.size)}): 0 server leaks.`,
);
