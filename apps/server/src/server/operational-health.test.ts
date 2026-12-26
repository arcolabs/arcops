import { describe, expect, test } from 'bun:test';

import { OperationalHealthRegistry, type OperationalStatusCode } from './operational-health';

describe('OperationalHealthRegistry', () => {
  test('tracks recovery without discarding bounded failure history', () => {
    let now = Date.parse('2026-07-31T00:00:00.000Z');
    const registry = new OperationalHealthRegistry(() => now);
    registry.register({ name: 'reconcile', kind: 'scheduled_job', expectedIntervalMs: 60_000 });

    registry.failure('reconcile', 'job_failed');
    now += 1_000;
    registry.success('reconcile');

    expect(registry.snapshot()).toMatchObject({
      status: 'ok',
      components: [
        {
          name: 'reconcile',
          state: 'ok',
          lastFailureCode: 'job_failed',
          consecutiveFailures: 0,
        },
      ],
    });
  });

  test('marks overdue scheduled work stale but leaves disabled work healthy', () => {
    let now = 0;
    const registry = new OperationalHealthRegistry(() => now);
    registry.register({ name: 'fast-job', kind: 'scheduled_job', expectedIntervalMs: 5_000 });
    registry.register({ name: 'disabled-job', kind: 'scheduled_job', expectedIntervalMs: 5_000 });
    registry.disabled('disabled-job', 'kill_switch');
    now = 60_001;

    expect(registry.snapshot()).toMatchObject({
      status: 'degraded',
      components: [
        { name: 'disabled-job', state: 'disabled', disabledCode: 'kill_switch' },
        { name: 'fast-job', state: 'stale' },
      ],
    });
  });

  test('never exposes arbitrary error text as a failure code', () => {
    const registry = new OperationalHealthRegistry(() => 0);
    registry.register({ name: 'audit-log', kind: 'best_effort_sink' });
    registry.failure(
      'audit-log',
      'token=secret customer@example.com' as unknown as OperationalStatusCode,
    );

    const serialized = JSON.stringify(registry.snapshot());
    expect(serialized).toContain('"lastFailureCode":"unspecified"');
    expect(serialized).not.toContain('secret');
    expect(serialized).not.toContain('customer@example.com');
  });
});
