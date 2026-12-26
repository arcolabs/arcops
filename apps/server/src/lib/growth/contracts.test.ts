import { describe, expect, it } from 'bun:test';
import { browserIdentitySchema, identityUpsertSchema } from './contracts';

describe('Product identity contracts', () => {
  it('accepts the canonical user/account identity payload', () => {
    const parsed = browserIdentitySchema.parse({
      user: {
        id: 'usr_123',
        email: 'founder@example.com',
        traits: { role: 'owner' },
      },
      account: {
        id: 'acct_456',
        name: 'Example Inc',
        plan: 'pro',
        role: 'owner',
        traits: { seats: 4 },
      },
    });
    expect(parsed.user.id).toBe('usr_123');
    expect(parsed.account?.id).toBe('acct_456');
  });

  it('requires a user when an account role creates membership', () => {
    const parsed = identityUpsertSchema.safeParse({
      account: { id: 'acct_456', role: 'owner' },
    });
    expect(parsed.success).toBe(false);
  });

  it('lets only the trusted identity schema carry signed_up_at', () => {
    expect(() =>
      browserIdentitySchema.parse({
        user: { id: 'u1', signed_up_at: '2026-11-24T10:00:00Z' },
      }),
    ).toThrow();
    const trusted = identityUpsertSchema.parse({
      user: { id: 'u1', signed_up_at: '2026-11-24T10:00:00+08:00' },
    });
    expect(trusted.user?.signed_up_at).toBe('2026-11-24T10:00:00+08:00');
    expect(() =>
      identityUpsertSchema.parse({ user: { id: 'u1', signed_up_at: 'yesterday' } }),
    ).toThrow();
  });
});
