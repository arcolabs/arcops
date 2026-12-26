import type { WorkspaceConnectionProvider } from '@/ui/workspace-integration-nav';

/**
 * The workspace connections hub is a router, not a content page: it exists to
 * land the user on the one surface that carries information for their state.
 * Doctrine: connect flows live on product pages; a single healthy account
 * needs no extra surface; the ledger only earns its place with >=2 accounts
 * or anything needing attention.
 *
 * Pure so the decision table is testable without mounting the app.
 */
export type LandingConnectionState = {
  provider: WorkspaceConnectionProvider;
  configured: boolean;
  attention: boolean;
};

export type LandingDecision =
  | { kind: 'loading' }
  | { kind: 'error' }
  | { kind: 'empty' }
  | { kind: 'redirect'; provider: WorkspaceConnectionProvider }
  | { kind: 'list' };

export function decideConnectionsLanding(args: {
  pending: boolean;
  error: boolean;
  connections: LandingConnectionState[];
}): LandingDecision {
  if (args.pending) return { kind: 'loading' };
  if (args.error) return { kind: 'error' };
  const connected = args.connections.filter((item) => item.configured || item.attention);
  const anyAttention = args.connections.some((item) => item.attention);
  if (connected.length === 0) return { kind: 'empty' };
  if (connected.length === 1 && !anyAttention) {
    return { kind: 'redirect', provider: connected[0].provider };
  }
  return { kind: 'list' };
}
