import { describe, expect, test } from 'bun:test';

process.env.DATABASE_URL ??= 'postgresql://geo-service-test@127.0.0.1:1/test';
const { runWithConcurrency } = await import('./service');

describe('geo/service runWithConcurrency', () => {
  test('stops claiming new tasks on error and waits for all in-flight workers to settle', async () => {
    const started: number[] = [];
    const settled: number[] = [];
    let releaseSlow!: () => void;
    const slowGate = new Promise<void>((resolve) => {
      releaseSlow = resolve;
    });

    const promise = runWithConcurrency([1, 2, 3, 4, 5, 6], 4, async (item) => {
      started.push(item);
      if (item === 2) {
        await Promise.resolve();
        settled.push(item);
        throw new Error('db_write_failed');
      }
      await slowGate;
      settled.push(item);
    });

    // Give workers a tick so item 2 fails while items 1, 3, 4 remain in flight.
    await new Promise((resolve) => setTimeout(resolve, 10));
    let rejected = false;
    promise.catch(() => {
      rejected = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 10));

    // Must NOT have rejected yet while workers 1, 3, 4 are still in flight.
    expect(rejected).toBe(false);
    // Must NOT have claimed queued items 5 or 6 after item 2 failed.
    expect(started).toEqual([1, 2, 3, 4]);

    releaseSlow();
    await expect(promise).rejects.toThrow('db_write_failed');
    expect(settled.sort((a, b) => a - b)).toEqual([1, 2, 3, 4]);
  });
});
