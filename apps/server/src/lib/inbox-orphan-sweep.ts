import { DeleteObjectCommand, ListObjectsV2Command } from '@aws-sdk/client-s3';
import { sql } from 'drizzle-orm';
import { r2 } from './r2';
import { db } from './db';

// Nightly sweep of inbox/ in R2 to delete attachment objects that no
// inbox_messages row references. Orphans appear when a webhook or reply
// crashes between R2 put and the DB write that would have linked the key.
// A 24-hour grace period protects objects uploaded by an in-flight request
// whose DB write hasn't landed yet.

export interface SweepResult {
  listed: number;
  deleted: number;
  skipped_grace: number;
  skipped_referenced: number;
}

export async function sweepOrphanAttachments(): Promise<SweepResult> {
  const bucket = process.env.R2_BUCKET_NAME;
  if (!bucket) throw new Error('R2_BUCKET_NAME not set');

  const GRACE_MS = 24 * 60 * 60 * 1000;
  const cutoff = Date.now() - GRACE_MS;

  const rows = await db.execute<{ storage_key: string }>(sql`
    SELECT DISTINCT (att->>'storage_key') AS storage_key
    FROM inbox_messages, jsonb_array_elements(attachments_json) att
    WHERE attachments_json IS NOT NULL
      AND att->>'storage_key' IS NOT NULL
  `);
  const referenced = new Set<string>(rows.map((r) => r.storage_key));

  let listed = 0;
  let deleted = 0;
  let skipped_grace = 0;
  let skipped_referenced = 0;
  let token: string | undefined;

  do {
    const list = await r2.send(
      new ListObjectsV2Command({
        Bucket: bucket,
        Prefix: 'inbox/',
        ContinuationToken: token,
      }),
    );
    for (const obj of list.Contents ?? []) {
      if (!obj.Key || !obj.LastModified) continue;
      listed++;
      if (obj.LastModified.getTime() > cutoff) {
        skipped_grace++;
        continue;
      }
      if (referenced.has(obj.Key)) {
        skipped_referenced++;
        continue;
      }
      await r2.send(new DeleteObjectCommand({ Bucket: bucket, Key: obj.Key }));
      deleted++;
    }
    token = list.IsTruncated ? list.NextContinuationToken : undefined;
  } while (token);

  return { listed, deleted, skipped_grace, skipped_referenced };
}
