import postgres from 'postgres';

import { canonicalCiphertextKeyId, decryptSlot, cryptoKeyringSnapshot } from '@/lib/crypto';
import { CIPHERTEXT_SLOTS, type CiphertextSlotDescriptor } from '@/lib/crypto-slots';

const databaseUrl = process.env.PG_URL;
if (!databaseUrl) {
  console.error('PG_URL is required.');
  process.exit(2);
}

const args = process.argv.slice(2);
const confirmHost = args[args.indexOf('--confirm-host') + 1];
const confirmPort = args[args.indexOf('--confirm-port') + 1];
const confirmDatabase = args[args.indexOf('--confirm-database') + 1];
const confirmSchema = args[args.indexOf('--confirm-schema') + 1];
const dryRun = args.includes('--dry-run');
const parsed = new URL(databaseUrl);
const databaseName = decodeURIComponent(parsed.pathname.replace(/^\//, ''));
const schemaName = parsed.searchParams.get('schema') || 'public';
const portName = parsed.port || '5432';
if (!/^[a-z_][a-z0-9_]*$/.test(schemaName)) {
  console.error('Refusing to run: PG_URL schema must be a simple PostgreSQL identifier.');
  process.exit(2);
}
if (
  !confirmHost ||
  confirmHost !== parsed.hostname ||
  !confirmPort ||
  confirmPort !== portName ||
  !confirmDatabase ||
  confirmDatabase !== databaseName ||
  !confirmSchema ||
  confirmSchema !== schemaName
) {
  console.error(
    'Refusing to run: --confirm-host, --confirm-database, and --confirm-schema must exactly match PG_URL fingerprint.',
  );
  process.exit(2);
}

function identifier(value: string): string {
  if (!/^[a-z_][a-z0-9_]*$/.test(value)) throw new Error('invalid crypto slot identifier');
  return value;
}

function quoted(value: string): string {
  return `"${identifier(value)}"`;
}

function qualifiedTable(slot: CiphertextSlotDescriptor): string {
  return `${quoted(schemaName)}.${quoted(slot.tableName)}`;
}

function queryFor(slot: CiphertextSlotDescriptor): string {
  const predicate = slot.whereSql ? ` AND ${slot.whereSql}` : '';
  return `SELECT ${quoted(slot.primaryKeyColumn)} AS "primaryKey", ${quoted(slot.ciphertextColumn)} AS ciphertext, ${quoted(slot.keyIdColumn)} AS "ciphertextKeyId", ${quoted(slot.versionColumn)} AS "credentialVersion" FROM ${qualifiedTable(slot)} WHERE ${quoted(slot.ciphertextColumn)} IS NOT NULL${predicate}`;
}

function updateFor(slot: CiphertextSlotDescriptor): string {
  const predicate = slot.whereSql ? ` AND ${slot.whereSql}` : '';
  return `UPDATE ${qualifiedTable(slot)} SET ${quoted(slot.keyIdColumn)} = $1, ${quoted(slot.versionColumn)} = $2 WHERE ${quoted(slot.primaryKeyColumn)} = $3 AND ${quoted(slot.ciphertextColumn)} = $4 AND ${quoted(slot.versionColumn)} = $5 AND ${quoted(slot.keyIdColumn)} IS NOT DISTINCT FROM $6${predicate}`;
}

type Row = {
  primaryKey: string | number;
  ciphertext: string;
  ciphertextKeyId: string | null;
  credentialVersion: number;
};

const pg = postgres(databaseUrl, { max: 1, idle_timeout: 5, max_lifetime: 10, prepare: false });
const report: {
  fingerprint: { host: string; port: string; database: string; schema: string };
  dry_run: boolean;
  writer_key_id: string;
  reader_key_ids: string[];
  updated: number;
  failed: number;
  slots: Array<{
    slot_name: string;
    rows: number;
    metadata_missing: number;
    failed: number;
    updated: number;
  }>;
} = {
  fingerprint: {
    host: parsed.hostname,
    port: portName,
    database: databaseName,
    schema: schemaName,
  },
  dry_run: dryRun,
  writer_key_id: cryptoKeyringSnapshot().writerKeyId,
  reader_key_ids: cryptoKeyringSnapshot().readerKeyIds,
  updated: 0,
  failed: 0,
  slots: [],
};

try {
  for (const slot of CIPHERTEXT_SLOTS) {
    const rows = (await pg.unsafe(queryFor(slot))) as unknown as Row[];
    const slotReport = {
      slot_name: slot.slotName,
      rows: rows.length,
      metadata_missing: 0,
      failed: 0,
      updated: 0,
    };
    for (const row of rows) {
      const decoded = decryptSlot(row.ciphertext, row.ciphertextKeyId);
      if (!decoded.ok) {
        slotReport.failed += 1;
        report.failed += 1;
        continue;
      }
      const keyId = canonicalCiphertextKeyId(decoded.keyId);
      if (!row.ciphertextKeyId) slotReport.metadata_missing += 1;
      if (keyId === row.ciphertextKeyId) continue;
      if (dryRun) {
        slotReport.updated += 1;
        report.updated += 1;
        continue;
      }
      const updated = await pg.unsafe(updateFor(slot), [
        keyId,
        row.credentialVersion + 1,
        row.primaryKey,
        row.ciphertext,
        row.credentialVersion,
        row.ciphertextKeyId,
      ]);
      const count = Number((updated as { count?: number }).count ?? 0);
      if (count === 1) {
        slotReport.updated += 1;
        report.updated += 1;
      } else {
        slotReport.failed += 1;
        report.failed += 1;
      }
    }
    report.slots.push(slotReport);
  }
  console.log(JSON.stringify(report, null, 2));
  process.exitCode = report.failed > 0 ? 1 : 0;
} finally {
  await pg.end({ timeout: 5 });
}
