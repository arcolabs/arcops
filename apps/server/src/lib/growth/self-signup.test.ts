import { describe, expect, it } from 'bun:test';
import { arcopsSelfSiteId, withSelfSignupReport } from './self-signup';

describe('withSelfSignupReport', () => {
  it('runs the existing after-hook first and then reports the new user', async () => {
    const order: string[] = [];
    const reported: unknown[] = [];
    const hooks = withSelfSignupReport(
      { user: { create: { after: async () => void order.push('previous') } } },
      async (user) => {
        order.push('report');
        reported.push(user);
      },
    );
    const createdAt = new Date('2026-11-24T10:00:00Z');
    await hooks!.user!.create!.after!(
      { id: 'u1', email: 'a@b.dev', createdAt } as any,
      undefined as any,
    );
    await new Promise((r) => setTimeout(r, 0));
    expect(order).toEqual(['previous', 'report']);
    expect(reported).toEqual([{ id: 'u1', email: 'a@b.dev', createdAt }]);
  });

  it('never fails signup when the reporter rejects', async () => {
    const hooks = withSelfSignupReport(undefined, async () => {
      throw new Error('db down');
    });
    await expect(
      hooks!.user!.create!.after!(
        { id: 'u2', email: null, createdAt: new Date() } as any,
        undefined as any,
      ),
    ).resolves.toBeUndefined();
  });

  it('is disabled unless ARCOPS_SELF_SITE_ID is a positive integer', () => {
    const prev = process.env.ARCOPS_SELF_SITE_ID;
    delete process.env.ARCOPS_SELF_SITE_ID;
    expect(arcopsSelfSiteId()).toBeNull();
    process.env.ARCOPS_SELF_SITE_ID = 'abc';
    expect(arcopsSelfSiteId()).toBeNull();
    process.env.ARCOPS_SELF_SITE_ID = '15';
    expect(arcopsSelfSiteId()).toBe(15);
    if (prev === undefined) delete process.env.ARCOPS_SELF_SITE_ID;
    else process.env.ARCOPS_SELF_SITE_ID = prev;
  });
});
