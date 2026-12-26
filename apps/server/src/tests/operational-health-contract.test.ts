import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const root = resolve(import.meta.dir, '../..');

describe('operational health contracts', () => {
  test('keeps the operations endpoint snapshot-only and cache-free', () => {
    const source = readFileSync(resolve(root, 'src/routes/healthz.operations.ts'), 'utf8');
    expect(source).toContain('operationalHealth.snapshot()');
    expect(source).toContain("'Cache-Control': 'no-store'");
    expect(source).not.toContain('process.env');
    expect(source).not.toContain('error.message');
  });

  test('shares one registry across Nitro output chunks', () => {
    const source = readFileSync(resolve(root, 'src/server/operational-health.ts'), 'utf8');
    expect(source).toContain("Symbol.for('arcops.operational-health')");
    expect(source).toContain('globalThis');
  });

  test('keeps agent knowledge in the runtime image', () => {
    // The Dockerfile lives at the monorepo root (build context = repo root).
    const dockerfile = readFileSync(resolve(root, '../../Dockerfile'), 'utf8');
    // Contract: agent-knowledge lands at /app/agent-knowledge in the runtime
    // image (the source path inside the build context may move).
    expect(dockerfile).toContain('agent-knowledge ./agent-knowledge');
  });

  test('keeps audit writes best-effort while accounting for both outcomes', () => {
    const source = readFileSync(resolve(root, 'src/lib/audit.ts'), 'utf8');
    expect(source).toContain("operationalHealth.success('audit-log')");
    expect(source).toContain("operationalHealth.failure('audit-log', 'write_failed')");
    expect(source).toContain("console.error('[audit-log] write_failed')");
    expect(source).not.toContain("console.error('audit log failed:', err)");
  });

  test('warms platform billing reconciliation before the daily schedule', () => {
    const source = readFileSync(resolve(root, 'src/server/cron.ts'), 'utf8');
    // Declarative contract: the job anchors at 06:00 UTC and gets one boot
    // warm-up tick 30s in, skipped when the anchor is less than a minute away.
    expect(source).toContain("name: 'platform-billing-reconcile'");
    expect(source).toContain('startAtUtc: [6, 0]');
    expect(source).toContain('warmupDelayMs: 30 * 1000');
    expect(source).toContain('delay > MINUTE');
  });
});
