import { sql } from 'drizzle-orm';

import { systemDb } from '@/lib/db/tenant';
import { currentCiphertextKeyId, decryptSlot, encrypt } from '@/lib/crypto';
import { CIPHERTEXT_SLOTS, type CiphertextSlotDescriptor } from '@/lib/crypto-slots';

type CiphertextRow = {
  primaryKey: unknown;
  ciphertext: string | null;
  ciphertextKeyId: string | null;
  credentialVersion: number;
};

type RotationDatabase = Pick<typeof systemDb, 'execute' | 'transaction'>;

export type RotationBatchResult = {
  scanned: number;
  rewritten: number;
  skipped: number;
  failed: number;
  missingKey: number;
  decryptFailed: number;
  conflicts: number;
  slots: Array<{ slotName: string; scanned: number; rewritten: number; failed: number }>;
};

function identifier(value: string): string {
  if (!/^[a-z_][a-z0-9_]*$/.test(value)) throw new Error('invalid crypto slot identifier');
  return value;
}

function tableReference(slot: CiphertextSlotDescriptor): string {
  return slot.schemaName
    ? `${identifier(slot.schemaName)}.${identifier(slot.tableName)}`
    : identifier(slot.tableName);
}

function slotPredicate(slot: CiphertextSlotDescriptor) {
  return slot.whereSql ? sql.raw(` AND ${slot.whereSql}`) : sql``;
}

async function readRows(
  database: RotationDatabase,
  slot: CiphertextSlotDescriptor,
  limit: number,
  writerKeyId: string,
): Promise<CiphertextRow[]> {
  const table = tableReference(slot);
  const pk = identifier(slot.primaryKeyColumn);
  const ciphertext = identifier(slot.ciphertextColumn);
  const keyId = identifier(slot.keyIdColumn);
  const version = identifier(slot.versionColumn);
  const rows = await database.execute(sql`
    SELECT ${sql.raw(pk)} AS "primaryKey",
           ${sql.raw(ciphertext)} AS ciphertext,
           ${sql.raw(keyId)} AS "ciphertextKeyId",
           ${sql.raw(version)} AS "credentialVersion"
    FROM ${sql.raw(table)}
    WHERE ${sql.raw(ciphertext)} IS NOT NULL
      AND ${sql.raw(keyId)} IS DISTINCT FROM ${writerKeyId}${slotPredicate(slot)}
    ORDER BY ${sql.raw(pk)}
    LIMIT ${limit}
  `);
  return rows as unknown as CiphertextRow[];
}

async function rewriteOne(
  database: RotationDatabase,
  slot: CiphertextSlotDescriptor,
  row: CiphertextRow,
  onBeforeRewrite?: (slot: CiphertextSlotDescriptor, row: CiphertextRow) => Promise<void>,
): Promise<'rewritten' | 'skipped' | 'failed_missing_key' | 'failed_decrypt' | 'conflict'> {
  const table = tableReference(slot);
  const pk = identifier(slot.primaryKeyColumn);
  const ciphertext = identifier(slot.ciphertextColumn);
  const keyId = identifier(slot.keyIdColumn);
  const version = identifier(slot.versionColumn);
  const decoded = decryptSlot(row.ciphertext, row.ciphertextKeyId);
  if (!decoded.ok)
    return decoded.code === 'crypto_key_missing' ? 'failed_missing_key' : 'failed_decrypt';
  const writerKeyId = currentCiphertextKeyId();
  const nextCiphertext = encrypt(decoded.value);
  if (!nextCiphertext) return 'failed_decrypt';
  const needsRewrite = row.ciphertextKeyId !== writerKeyId;
  if (!needsRewrite) return 'skipped';
  if (onBeforeRewrite) await onBeforeRewrite(slot, row);

  const result = await database.transaction(async (tx) => {
    // Lock the slot row before decrypting/re-encrypting. The WHERE clause is
    // still a complete CAS fence for callers that race between the inventory
    // read and this transaction (PK + slot value + version + key id).
    const locked = (await tx.execute(sql`
      SELECT ${sql.raw(ciphertext)} AS ciphertext,
             ${sql.raw(keyId)} AS "ciphertextKeyId",
             ${sql.raw(version)} AS "credentialVersion"
      FROM ${sql.raw(table)}
      WHERE ${sql.raw(pk)} = ${row.primaryKey}${slotPredicate(slot)}
      FOR UPDATE
    `)) as unknown as CiphertextRow[];
    const current = locked[0];
    if (
      !current ||
      current.ciphertext !== row.ciphertext ||
      current.ciphertextKeyId !== row.ciphertextKeyId ||
      current.credentialVersion !== row.credentialVersion
    ) {
      return 'conflict' as const;
    }
    const updated = await tx.execute(sql`
      UPDATE ${sql.raw(table)}
      SET ${sql.raw(ciphertext)} = ${nextCiphertext},
          ${sql.raw(keyId)} = ${writerKeyId},
          ${sql.raw(version)} = ${row.credentialVersion + 1}
      WHERE ${sql.raw(pk)} = ${row.primaryKey}
        AND ${sql.raw(ciphertext)} = ${row.ciphertext}
        AND ${sql.raw(keyId)} IS NOT DISTINCT FROM ${row.ciphertextKeyId}
        AND ${sql.raw(version)} = ${row.credentialVersion}${slotPredicate(slot)}
    `);
    return Number((updated as { count?: number }).count ?? 0) === 1
      ? ('rewritten' as const)
      : ('conflict' as const);
  });
  return result;
}

/**
 * Bounded, resumable re-encryption pass. It performs no provider calls and
 * never logs plaintext/ciphertext. The cron kill-switch keeps this disabled
 * until an operator has completed the migration readback and enabled it.
 */
export async function runCiphertextRotationBatch(
  input: {
    batchSize?: number;
    slots?: readonly CiphertextSlotDescriptor[];
    /** Test seam; production always uses the system database. */
    database?: RotationDatabase;
    /** Test seam for forcing a stale snapshot before the worker CAS. */
    onBeforeRewrite?: (slot: CiphertextSlotDescriptor, row: CiphertextRow) => Promise<void>;
  } = {},
): Promise<RotationBatchResult> {
  const batchSize = Math.max(1, Math.min(input.batchSize ?? 25, 250));
  const slots = input.slots ?? CIPHERTEXT_SLOTS;
  const database = input.database ?? systemDb;
  const result: RotationBatchResult = {
    scanned: 0,
    rewritten: 0,
    skipped: 0,
    failed: 0,
    missingKey: 0,
    decryptFailed: 0,
    conflicts: 0,
    slots: [],
  };
  const writerKeyId = currentCiphertextKeyId();
  for (const slot of slots) {
    const rows = await readRows(database, slot, batchSize, writerKeyId);
    const slotResult = { slotName: slot.slotName, scanned: rows.length, rewritten: 0, failed: 0 };
    for (const row of rows) {
      result.scanned += 1;
      const outcome = await rewriteOne(database, slot, row, input.onBeforeRewrite);
      if (outcome === 'rewritten') {
        result.rewritten += 1;
        slotResult.rewritten += 1;
      } else if (outcome === 'skipped') result.skipped += 1;
      else if (outcome === 'conflict') result.conflicts += 1;
      else {
        result.failed += 1;
        slotResult.failed += 1;
        if (outcome === 'failed_missing_key') result.missingKey += 1;
        else result.decryptFailed += 1;
      }
    }
    if (rows.length > 0) result.slots.push(slotResult);
  }
  return result;
}
