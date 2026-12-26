// Inbox keyset-cursor primitives. Pure functions (no db dependency), split out
// of inbox.ts so they are unit-testable without the Drizzle singleton and
// without any module mock - bun shares the module registry across a test run,
// and inbox.ts's import chain pulls in the db client.

import { sql, type SQL } from 'drizzle-orm';
import { inboxThreads } from '@/db/schema';

export function encodeInboxCursor(lastMessageAt: Date, id: number): string {
  return Buffer.from(JSON.stringify({ lma: lastMessageAt.toISOString(), id }), 'utf8').toString(
    'base64url',
  );
}

export function decodeInboxCursor(cursor: string): { lastMessageAt: Date; id: number } | null {
  try {
    const j = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) as {
      lma?: unknown;
      id?: unknown;
    };
    const id = Number(j.id);
    const lastMessageAt = new Date(j.lma as string);
    if (!Number.isFinite(id) || isNaN(lastMessageAt.getTime())) return null;
    return { lastMessageAt, id };
  } catch {
    return null;
  }
}

// Keyset cursor WHERE fragment for listThreads. The cursor's timestamp MUST be
// pre-serialized to an ISO string before it reaches Drizzle's `sql` template:
// postgres.js crashes with `Buffer.byteLength(Date)` in extended-protocol Bind
// when a raw JS Date is bound inside a row-comparison (production 500 on any
// cursor page 2+, fixed 2026-08-05). Pinned by src/lib/inbox-cursor.test.ts.
export function inboxKeysetCursorWhere(cursor: { lastMessageAt: Date; id: number }): SQL {
  return sql`(${inboxThreads.lastMessageAt}, ${inboxThreads.id}) < (${cursor.lastMessageAt.toISOString()}, ${cursor.id})`;
}
