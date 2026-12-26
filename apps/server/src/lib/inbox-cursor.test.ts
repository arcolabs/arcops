// Regression pin for the cursor-pagination 500 (2026-08-05): listThreads'
// keyset WHERE bound the cursor's JS Date straight into Drizzle's `sql`
// template; postgres.js then crashed with `Buffer.byteLength(Date)` in
// extended-protocol Bind, so EVERY cursor page 2+ returned a 500 while page 1
// (no Date parameter) stayed healthy. The fix serializes the timestamp to an
// ISO string before binding (inboxKeysetCursorWhere).
//
// This file pins the invariant without a database: the WHERE fragment's
// parameters must never contain a Date instance (a raw Date is the crash
// signature), plus encode/decode round-trip for the opaque cursor format.

import { describe, expect, test } from 'bun:test';
import { Param, type SQL } from 'drizzle-orm';

// Pure module under test - no db, no mocks (see inbox-cursor.ts for why the
// primitives were split out of inbox.ts).
import { decodeInboxCursor, encodeInboxCursor, inboxKeysetCursorWhere } from './inbox-cursor';

// Drizzle `sql` templates keep embedded values as RAW chunks in queryChunks
// (they only become `$n` parameters when the query is built), so a JS Date
// embedded in a template reaches postgres.js Bind verbatim - the crash
// vector. Walk queryChunks collecting every value that will be bound:
// Param chunks, primitive chunks, and nested SQL.
function collectParams(chunk: unknown, out: unknown[] = []): unknown[] {
  if (chunk instanceof Param) {
    out.push(chunk.value);
    return out;
  }
  if (chunk === null || chunk === undefined) return out;
  if (typeof chunk !== 'object') {
    out.push(chunk);
    return out;
  }
  if (chunk instanceof Date) {
    out.push(chunk);
    return out;
  }
  const c = chunk as SQL;
  if (Array.isArray(c.queryChunks)) {
    for (const q of c.queryChunks) collectParams(q, out);
  }
  return out;
}

describe('inbox keyset cursor', () => {
  test('encode -> decode round-trips timestamp and id', () => {
    const d = new Date('2026-08-04T13:39:54.411Z');
    const c = decodeInboxCursor(encodeInboxCursor(d, 572));
    expect(c).not.toBeNull();
    expect(c!.id).toBe(572);
    expect(c!.lastMessageAt.toISOString()).toBe(d.toISOString());
  });

  test('malformed cursor decodes to null', () => {
    expect(decodeInboxCursor('definitely-not-base64!!')).toBeNull();
    expect(decodeInboxCursor(Buffer.from('{"id":"x"}').toString('base64url'))).toBeNull();
    expect(
      decodeInboxCursor(Buffer.from('{"lma":"nope","id":1}').toString('base64url')),
    ).toBeNull();
  });

  test('keyset WHERE binds the timestamp as an ISO string, never a Date', () => {
    // Regression: a raw Date binding is the production-500 crash signature.
    const where = inboxKeysetCursorWhere({
      lastMessageAt: new Date('2026-08-04T13:39:54.411Z'),
      id: 572,
    });
    const params = collectParams(where);
    expect(params.some((p) => p instanceof Date)).toBe(false);
    expect(params).toContain('2026-08-04T13:39:54.411Z');
    expect(params).toContain(572);
  });
});
