import { describe, expect, it } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

describe('account deletion preview boundary', () => {
  it('is session-only, read-only, and derives the target from the authenticated user', () => {
    const route = readFileSync(
      join(process.cwd(), 'src/routes/api/auth/account-deletion/preview.ts'),
      'utf8',
    );
    expect(route).toContain('withBaSession(');
    expect(route).not.toContain('withAuthOrToken');
    expect(route).toContain("req.method !== 'GET'");
    expect(route).toContain('req.user.baUserId');
    expect(route).not.toMatch(/req\.(body|query|params).*user/i);
  });

  it('confirmation can only target the authoritative current session', () => {
    const route = readFileSync(
      join(process.cwd(), 'src/routes/api/auth/account-deletion/confirm.ts'),
      'utf8',
    );
    expect(route).toContain('resolveBaSession(req)');
    expect(route).toContain('deletePersonalAccount({ user, idempotencyKeyHash })');
    expect(route).not.toContain('withAuthOrToken');
    expect(route).not.toMatch(/req\.(body|query|params).*user/i);
    expect(route).not.toMatch(/(userId|baUserId)\s*[:=]\s*req\.(body|query|params)/);
  });
});
