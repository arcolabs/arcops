import { describe, expect, it } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const ROOT = join(import.meta.dir, '../..');

function source(relativePath: string): string {
  // oxfmt owns line layout and re-wraps code; pin tokens, not wrapping.
  return readFileSync(join(ROOT, relativePath), 'utf8').replace(/\s+/g, ' ');
}

const STRIPE_AUDIT_ROUTE_FILES = [
  'src/routes/api/stripe/connections/index.ts',
  'src/routes/api/sites/$id/stripe.ts',
] as const;

// The Stripe credential-audit routes write the ledger actor through
// `insertTransactionalCredentialAudit`. Account deletion redacts BA-only
// browser admins by `lower(user_email) = lower(identity.email)` match when no
// legacy user_id exists, so the route must store the acting human's real
// email — never `actor.actor` (the stable `browser:ba-user:<baUserId>` audit
// identifier), which is not an email and survives deletion unredacted. Every
// other route-level credential-audit call site uses the
// `req.user?.email || actor.baUserId` pattern; these two routes must too.
describe('Stripe route credential-audit actor email', () => {
  for (const file of STRIPE_AUDIT_ROUTE_FILES) {
    it(`${file} stores the real user email in the audit actor, not actor.actor`, () => {
      const src = source(file);
      expect(src).toContain('email: req.user?.email || actor.baUserId');
      expect(src).not.toContain('email: actor.actor');
      // The legacy user id is null for BA-only browser admins; the canonical
      // pattern pairs the real email with `userId: req.user?.userId ?? null`.
      expect(src).toContain('userId: req.user?.userId ?? null');
    });
  }
});
