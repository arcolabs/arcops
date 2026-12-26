#!/usr/bin/env node
/**
 * Tracker byte budget.
 *
 * apps/server/public/t.js is the script customers put on their own sites, so its
 * size is their cost, paid by every visitor on every page load. That makes it a
 * budget, not a metric: the check fails rather than reports, so growth has to be
 * argued for in the pull request that causes it.
 *
 * Reference point: this is the one CI-enforced rule we adopted from
 * OpenLabs-so/openanalytics, whose tracker carries the same kind of ceiling for
 * the same reason.
 *
 * The numbers below are the ceiling, not the current size. Raising either one is
 * a deliberate decision and the commit has to say what the bytes buy; trimming
 * is always allowed. gzip is what a visitor transfers today (Cloudflare serves
 * brotli where the client supports it, so brotli is reported for context but the
 * gate is raw + gzip, both of which are independent of any CDN).
 */
import { readFileSync } from 'node:fs';
import { brotliCompressSync, gzipSync } from 'node:zlib';
import { resolve } from 'node:path';

const RAW_BUDGET_BYTES = 8 * 1024; // 8 KiB
const GZIP_BUDGET_BYTES = 3 * 1024; // 3 KiB

const DEFAULT_ASSET = 'apps/server/public/t.js';

function bytes(buffer) {
  return buffer.byteLength;
}

function kib(value) {
  return `${(value / 1024).toFixed(2)} KiB`;
}

function main() {
  const args = process.argv.slice(2);
  const fileIndex = args.indexOf('--file');
  const assetPath = resolve(
    fileIndex >= 0 && args[fileIndex + 1] ? args[fileIndex + 1] : DEFAULT_ASSET,
  );

  const source = readFileSync(assetPath);
  const raw = bytes(source);
  const gzip = bytes(gzipSync(source, { level: 9 }));
  const brotli = bytes(brotliCompressSync(source));

  const rows = [
    { label: 'raw', value: raw, budget: RAW_BUDGET_BYTES },
    { label: 'gzip', value: gzip, budget: GZIP_BUDGET_BYTES },
  ];
  const worst = Math.max(...rows.map((row) => Math.max(0, row.value - row.budget)));
  const over = rows.filter((row) => row.value > row.budget);

  console.log(`tracker budget: ${assetPath}`);
  for (const row of rows) {
    const state = row.value > row.budget ? 'OVER' : 'ok';
    console.log(
      `  ${row.label.padEnd(6)} ${kib(row.value).padStart(9)} / ${kib(row.budget).padStart(9)}  ${state}`,
    );
  }
  console.log(`  brotli ${kib(brotli).padStart(9)} (reported for context, not gated)`);

  if (over.length > 0) {
    console.error(
      `\ntracker budget exceeded by ${kib(worst)}: ` +
        over.map((row) => row.label).join(' + ') +
        '.\nTrim the script, or raise the ceiling in this file in a commit that states what the bytes buy.',
    );
    process.exit(1);
  }
}

main();
