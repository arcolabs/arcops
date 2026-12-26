import { describe, expect, it } from 'bun:test';
import {
  authorityBacklinkedUrlContext,
  formatAuthorityBacklinkedUrlGuard,
} from './authority-guard';

function snapshotQuery(rows: unknown[]) {
  return { execute: async () => rows };
}

describe('backlinked URL guard', () => {
  it('fails closed for no snapshot or incomplete pagination', async () => {
    const missing = await authorityBacklinkedUrlContext(snapshotQuery([]), 'org-a', 1);
    const incomplete = await authorityBacklinkedUrlContext(
      snapshotQuery([{ linked_pages: ['https://example.com/a'], linked_pages_complete: false }]),
      'org-a',
      1,
    );
    expect(missing).toEqual({ complete: false, linkedPages: [] });
    expect(incomplete).toEqual(missing);
    expect(formatAuthorityBacklinkedUrlGuard(incomplete)).toContain('explicit founder approval');
  });

  it('includes the entire complete URL set and rejects malformed rows', async () => {
    const complete = await authorityBacklinkedUrlContext(
      snapshotQuery([
        {
          linked_pages: ['https://example.com/a', 'https://example.com/b'],
          linked_pages_complete: true,
        },
      ]),
      'org-a',
      1,
    );
    expect(complete.linkedPages).toEqual(['https://example.com/a', 'https://example.com/b']);
    expect(formatAuthorityBacklinkedUrlGuard(complete)).toContain('https://example.com/b');
    expect(
      await authorityBacklinkedUrlContext(
        snapshotQuery([
          { linked_pages: [{ url: 'https://example.com/a' }], linked_pages_complete: true },
        ]),
        'org-a',
        1,
      ),
    ).toEqual({ complete: false, linkedPages: [] });
  });
});
