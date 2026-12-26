import { describe, expect, it } from 'bun:test';
import { assertArcopsDevRebuildTarget } from '../../scripts/rebuild-arcops-dev-baseline';

const confirmation = 'rebuild-fresh-synthetic-baseline';

describe('arcops_dev baseline rebuild guard', () => {
  it('accepts only the exact arcops_dev database with explicit confirmation', () => {
    const parsed = assertArcopsDevRebuildTarget({
      databaseUrl: 'postgresql://user:pass@db.internal:5432/arcops_dev',
      confirmation,
    });

    expect(parsed.pathname).toBe('/arcops_dev');
  });

  it('refuses production and disposable test databases', () => {
    for (const database of ['arcops', 'arcops_test_local', 'ci']) {
      expect(() =>
        assertArcopsDevRebuildTarget({
          databaseUrl: `postgresql://user:pass@db.internal:5432/${database}`,
          confirmation,
        }),
      ).toThrow(`targets database "${database}"`);
    }
  });

  it('can derive only the arcops_dev sibling for a constrained runtime', () => {
    const parsed = assertArcopsDevRebuildTarget({
      databaseUrl: 'postgresql://user:pass@db.internal:5432/arcops',
      confirmation,
      useSiblingDatabase: true,
    });

    expect(parsed.pathname).toBe('/arcops_dev');
  });

  it('refuses a missing or incorrect confirmation', () => {
    expect(() =>
      assertArcopsDevRebuildTarget({
        databaseUrl: 'postgresql://user:pass@db.internal:5432/arcops_dev',
        confirmation: undefined,
      }),
    ).toThrow('CONFIRM_ARCOPS_DEV_REBUILD=rebuild-fresh-synthetic-baseline');
  });
});
