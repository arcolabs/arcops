// Source-contract regression test for the inbox reply/send audit-on-replay
// defect (introduced in 4d3b2bc). The bug placed `logAudit` AFTER
// `runIdempotent` returns, guarded by `result.status`, so an idempotency
// `replay` (which skips `run` and therefore skips `sendReply`) still emitted a
// duplicate `inbox.reply` / `inbox.delivery.accepted` audit row. The fix
// mirrors the sibling draft-send route by auditing INSIDE the `run` callback.
//
// This file pins the actual route source so the bug-introducing placement
// cannot silently come back. It follows the repo's layout-insensitive
// source-string contract pattern (see AGENTS.md "Source-string contract tests
// must not pin line layout" + `write-scope-contract`): assertions compare
// against whitespace-collapsed source and pin call arguments / identifiers,
// never line layout. oxfmt owns wrapping. The real-Postgres defect surface is
// covered separately by `inbox-reply-send-replay-audit.pg.test.ts`.
import { describe, it, expect } from 'bun:test';
import { readFileSync } from 'fs';
import { join } from 'path';

const REPLY_PATH = join(
  __dirname,
  '..',
  'routes',
  'api',
  'sites',
  '$id',
  'inbox',
  'threads',
  '$threadId',
  'reply.ts',
);
const SEND_PATH = join(__dirname, '..', 'routes', 'api', 'sites', '$id', 'inbox', 'send.ts');
function collapsed(p: string): string {
  return readFileSync(p, 'utf-8').replace(/\s+/g, ' ');
}

describe('inbox reply/send audit placement (source contract)', () => {
  it('reply.ts audits inside run (no result.status-guarded audit block)', () => {
    const src = collapsed(REPLY_PATH);
    // The bug placed `logAudit` AFTER `runIdempotent` returns, guarded by
    // `if (result.status === 200 || result.status === 202)` because only
    // `result.status` (not `r`) is in scope there. Its absence proves the
    // success-path audit is no longer outside `run`.
    expect(src).not.toContain('if (result.status === 200 || result.status === 202)');
    // Inside `run` the route gates the action on `r.delivery` (the sent
    // result), not on `result.status` (the post-runIdempotent envelope).
    expect(src).toContain("action: r.delivery ? 'inbox.delivery.accepted' : 'inbox.reply'");
    // The runner kick is gated on `r.delivery` too, so a replay (which skips
    // `run` and therefore skips this branch) does not fire a redundant kick.
    expect(src).toContain('if (r.delivery) {');
  });

  it('send.ts audits inside run (no result.status-guarded audit block)', () => {
    const src = collapsed(SEND_PATH);
    expect(src).not.toContain('if (result.status === 200 || result.status === 202)');
    expect(src).toContain("action: r.delivery ? 'inbox.delivery.accepted' : 'inbox.send'");
    expect(src).toContain('if (r.delivery) {');
  });
});
