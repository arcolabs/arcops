import { describe, expect, it } from 'bun:test';
import { loadAppShell } from '@/routes/_app';

describe('app shell authentication boundary', () => {
  it('stops at the session boundary so the mounted shell can redirect after hydration', async () => {
    const calls: string[] = [];
    const queryClient = {
      ensureQueryData: async (options: { queryKey: readonly unknown[] }) => {
        calls.push(String(options.queryKey.join('/')));
        return null;
      },
      prefetchQuery: async () => undefined,
    };

    await expect(loadAppShell(queryClient as never, true)).resolves.toBeUndefined();
    expect(calls).toEqual(['auth/session']);
  });

  it('loads workspace data only after an authenticated session is present', async () => {
    const calls: string[] = [];
    const queryClient = {
      ensureQueryData: async (options: { queryKey: readonly unknown[] }) => {
        const key = String(options.queryKey.join('/'));
        calls.push(key);
        if (key === 'auth/session') return { user: { id: 'user-1' } };
        return { status: 'onboarding' };
      },
      prefetchQuery: async () => undefined,
    };

    await expect(loadAppShell(queryClient as never, true)).resolves.toBeUndefined();
    expect(calls).toEqual(['auth/session', 'auth/workspace']);
  });
});
