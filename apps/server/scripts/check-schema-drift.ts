#!/usr/bin/env bun
/**
 * Read-only Drizzle-vs-PostgreSQL schema drift audit (follow-up to #584).
 *
 * Compares every pgTable exported from `src/db/schema/index.ts` against live
 * `information_schema.columns` in PostgreSQL. Strictly read-only (SELECT only)
 * and never prints connection strings or tenant data.
 *
 * Usage:
 *   bun apps/server/scripts/check-schema-drift.ts [--json]
 *   bun apps/server/scripts/check-schema-drift.ts --columns-json <path-or-stdin> [--json]
 *
 * Reads DATABASE_URL from env unless --columns-json is supplied.
 * Exit codes:
 *   0 = no missing tables or missing columns
 *   1 = drift detected (missing tables or missing columns)
 *   2 = configuration / execution error
 */
import { readFileSync } from 'node:fs';
import { isTable } from 'drizzle-orm';
import { getTableConfig } from 'drizzle-orm/pg-core';
import postgres from 'postgres';

import * as schema from '../src/db/schema/index';

type ExpectedColumn = {
  table: string;
  column: string;
  notNull: boolean;
  dataType: string;
};

type LiveColumnRow = {
  table_name: string;
  column_name: string;
  is_nullable: string;
  data_type: string;
  udt_name?: string;
};

function parseArgs(argv: string[]) {
  let json = false;
  let columnsJson: string | null = null;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--json') {
      json = true;
    } else if (arg === '--columns-json' && argv[i + 1]) {
      columnsJson = argv[i + 1];
      i += 1;
    } else if (arg === '--help' || arg === '-h') {
      console.log(
        'Usage: bun apps/server/scripts/check-schema-drift.ts [--columns-json <file|->] [--json]',
      );
      process.exit(0);
    } else {
      console.error(`Unknown argument: ${arg}`);
      process.exit(2);
    }
  }
  return { json, columnsJson };
}

function collectExpectedTables(): {
  tables: Map<string, ExpectedColumn[]>;
  skippedExports: Array<{ name: string; reason: string }>;
} {
  const tables = new Map<string, ExpectedColumn[]>();
  const skippedExports: Array<{ name: string; reason: string }> = [];
  for (const [exportName, value] of Object.entries(schema)) {
    if (!isTable(value)) continue;
    let config: ReturnType<typeof getTableConfig>;
    try {
      config = getTableConfig(value);
    } catch (err) {
      skippedExports.push({
        name: exportName,
        reason: err instanceof Error ? err.message : String(err),
      });
      continue;
    }
    if (config.schema && config.schema !== 'public') continue;
    if (tables.has(config.name)) continue;
    tables.set(
      config.name,
      config.columns.map((col) => ({
        table: config.name,
        column: col.name,
        notNull: col.notNull,
        dataType: col.getSQLType(),
      })),
    );
  }
  if (tables.size === 0) {
    throw new Error('No public Drizzle pgTable exports found in src/db/schema/index.ts');
  }
  return { tables, skippedExports };
}

async function loadLiveColumns(columnsJson: string | null): Promise<LiveColumnRow[]> {
  if (columnsJson) {
    const raw =
      columnsJson === '-'
        ? await new Response(Bun.stdin.stream()).text()
        : readFileSync(columnsJson, 'utf8');
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) {
      throw new Error('columns-json input must be a JSON array');
    }
    return parsed as LiveColumnRow[];
  }

  const databaseUrl = process.env.DATABASE_URL;
  if (!databaseUrl) {
    throw new Error('DATABASE_URL is not set (or pass --columns-json <file|->)');
  }

  const sql = postgres(databaseUrl, {
    max: 1,
    idle_timeout: 5,
    connect_timeout: 15,
    prepare: false,
  });
  try {
    const rows = await sql<LiveColumnRow[]>`
      SELECT table_name, column_name, is_nullable, data_type, udt_name
      FROM information_schema.columns
      WHERE table_schema = 'public'
      ORDER BY table_name, ordinal_position
    `;
    return rows;
  } finally {
    await sql.end({ timeout: 5 });
  }
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const { tables: expected, skippedExports } = collectExpectedTables();
  const liveRows = await loadLiveColumns(args.columnsJson);

  const liveByTable = new Map<string, Map<string, LiveColumnRow>>();
  for (const row of liveRows) {
    let cols = liveByTable.get(row.table_name);
    if (!cols) {
      cols = new Map();
      liveByTable.set(row.table_name, cols);
    }
    cols.set(row.column_name, row);
  }

  const missingTables: string[] = [];
  const missingColumns: Array<{
    table: string;
    column: string;
    expectedType: string;
    expectedNotNull: boolean;
  }> = [];
  const nullabilityDrift: Array<{
    table: string;
    column: string;
    expectedNotNull: boolean;
    liveNullable: string;
  }> = [];

  for (const tableName of [...expected.keys()].sort()) {
    const expectedCols = expected.get(tableName)!;
    const liveCols = liveByTable.get(tableName);
    if (!liveCols) {
      missingTables.push(tableName);
      continue;
    }
    for (const col of expectedCols) {
      const live = liveCols.get(col.column);
      if (!live) {
        missingColumns.push({
          table: tableName,
          column: col.column,
          expectedType: col.dataType,
          expectedNotNull: col.notNull,
        });
        continue;
      }
      const liveNotNull = live.is_nullable === 'NO';
      if (col.notNull !== liveNotNull) {
        nullabilityDrift.push({
          table: tableName,
          column: col.column,
          expectedNotNull: col.notNull,
          liveNullable: live.is_nullable,
        });
      }
    }
  }

  const extraTables = [...liveByTable.keys()].filter((name) => !expected.has(name)).sort();
  const extraColumns: Array<{ table: string; column: string }> = [];
  for (const [tableName, liveCols] of liveByTable.entries()) {
    const expectedCols = expected.get(tableName);
    if (!expectedCols) continue;
    const expectedNames = new Set(expectedCols.map((c) => c.column));
    for (const colName of [...liveCols.keys()].sort()) {
      if (!expectedNames.has(colName)) {
        extraColumns.push({ table: tableName, column: colName });
      }
    }
  }

  const hasCriticalDrift =
    missingTables.length > 0 || missingColumns.length > 0 || skippedExports.length > 0;
  const report = {
    expectedTableCount: expected.size,
    liveTableCount: liveByTable.size,
    skippedExports,
    missingTables,
    missingColumns,
    nullabilityDrift,
    extraTables,
    extraColumns,
    status: hasCriticalDrift ? 'drift' : 'ok',
  };

  if (args.json) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log(
      `Schema drift audit: ${report.expectedTableCount} Drizzle tables vs ${report.liveTableCount} live public tables`,
    );
    console.log(`Skipped exports (inspection failed): ${skippedExports.length}`);
    for (const s of skippedExports) console.log(`  ! EXPORT ${s.name}: ${s.reason}`);
    console.log(`Missing tables: ${missingTables.length}`);
    for (const t of missingTables) console.log(`  - TABLE ${t}`);
    console.log(`Missing columns: ${missingColumns.length}`);
    for (const c of missingColumns) {
      console.log(
        `  - ${c.table}.${c.column} (expected ${c.expectedType}${c.expectedNotNull ? ' NOT NULL' : ''})`,
      );
    }
    console.log(`Nullability drift: ${nullabilityDrift.length}`);
    for (const d of nullabilityDrift) {
      console.log(
        `  ~ ${d.table}.${d.column} (expected NOT NULL=${d.expectedNotNull}, live is_nullable=${d.liveNullable})`,
      );
    }
    console.log(`Extra live tables (not in Drizzle schema): ${extraTables.length}`);
    for (const t of extraTables) console.log(`  + TABLE ${t}`);
    console.log(`Extra live columns (not in Drizzle schema): ${extraColumns.length}`);
    for (const c of extraColumns) console.log(`  + ${c.table}.${c.column}`);
  }

  process.exit(hasCriticalDrift ? 1 : 0);
}

main().catch((err) => {
  console.error('Schema drift audit failed:', err instanceof Error ? err.message : String(err));
  process.exit(2);
});
