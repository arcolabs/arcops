import { describe, expect, test } from 'bun:test';

import {
  decideConnectionsLanding,
  type LandingConnectionState,
} from '@/ui/workspace-connections-landing';

function connection(
  provider: LandingConnectionState['provider'],
  overrides: Partial<LandingConnectionState> = {},
): LandingConnectionState {
  return { provider, configured: true, attention: false, ...overrides };
}

describe('decideConnectionsLanding', () => {
  test('pending reads never redirect or flash the empty state', () => {
    expect(decideConnectionsLanding({ pending: true, error: false, connections: [] })).toEqual({
      kind: 'loading',
    });
    expect(
      decideConnectionsLanding({
        pending: true,
        error: false,
        connections: [connection('github')],
      }),
    ).toEqual({ kind: 'loading' });
  });

  test('failed reads fall through to the error surface, never a blind redirect', () => {
    expect(
      decideConnectionsLanding({
        pending: false,
        error: true,
        connections: [connection('github')],
      }),
    ).toEqual({ kind: 'error' });
  });

  test('no connected accounts renders the guided empty state', () => {
    expect(decideConnectionsLanding({ pending: false, error: false, connections: [] })).toEqual({
      kind: 'empty',
    });
    expect(
      decideConnectionsLanding({
        pending: false,
        error: false,
        connections: [connection('github', { configured: false })],
      }),
    ).toEqual({ kind: 'empty' });
  });

  test('exactly one healthy account redirects to its provider page', () => {
    expect(
      decideConnectionsLanding({
        pending: false,
        error: false,
        connections: [connection('github'), connection('bing-webmaster', { configured: false })],
      }),
    ).toEqual({ kind: 'redirect', provider: 'github' });
  });

  test('a single account needing attention keeps the ledger', () => {
    expect(
      decideConnectionsLanding({
        pending: false,
        error: false,
        connections: [connection('google-search-console', { attention: true })],
      }),
    ).toEqual({ kind: 'list' });
  });

  test('two or more accounts keep the ledger even when all healthy', () => {
    expect(
      decideConnectionsLanding({
        pending: false,
        error: false,
        connections: [connection('github'), connection('google-search-console')],
      }),
    ).toEqual({ kind: 'list' });
  });
});
