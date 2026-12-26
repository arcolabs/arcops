import { describe, expect, it } from 'bun:test';

import { parseSiteGa4Binding, presentWorkspaceConnection } from './gsc';
import { runOpsIssueHealthSweep } from './ops-issues-sweep';

function mockSelectChain(result: unknown[]) {
  const chain: any = {
    from() {
      return chain;
    },
    innerJoin() {
      return chain;
    },
    leftJoin() {
      return chain;
    },
    where() {
      return chain;
    },
    orderBy() {
      return chain;
    },
    limit() {
      return Promise.resolve(result);
    },
    then(resolve: any, reject: any) {
      return Promise.resolve(result).then(resolve, reject);
    },
  };
  return chain;
}

describe('multi-workspace Google connections (unit)', () => {
  it('parses SiteGa4Binding with workspaceConnectionId and connectionUid while preserving legacy JSON', () => {
    expect(
      parseSiteGa4Binding(
        JSON.stringify({
          propertyId: 'properties/123',
          displayName: 'Main GA4',
          googleEmail: 'owner@example.com',
          workspaceConnectionId: 42,
          connectionUid: 'gsc_abc123',
        }),
      ),
    ).toEqual({
      propertyId: 'properties/123',
      displayName: 'Main GA4',
      googleEmail: 'owner@example.com',
      workspaceConnectionId: 42,
      connectionUid: 'gsc_abc123',
    });

    expect(
      parseSiteGa4Binding(
        JSON.stringify({
          propertyId: 'properties/999',
          displayName: '',
          googleEmail: null,
        }),
      ),
    ).toEqual({
      propertyId: 'properties/999',
      displayName: 'properties/999',
      googleEmail: null,
    });

    expect(parseSiteGa4Binding('not-json')).toBeNull();
  });

  it('presents id, last_health_status, and bound_site_count on Google workspace connections', () => {
    const now = new Date('2026-12-10T00:00:00.000Z');
    const presented = presentWorkspaceConnection(
      {
        id: 11,
        connectionUid: 'gsc_conn_11',
        orgId: 'org_1',
        googleEmail: 'two@example.com',
        encryptedRefreshToken: 'enc',
        ciphertextKeyId: 'k1',
        credentialVersion: 1,
        authorizationVersion: 2,
        status: 'active',
        lastHealthCheckAt: now,
        lastHealthStatus: 'ok',
        lastHealthError: null,
        createdByUserId: 'u1',
        disconnectedAt: null,
        connectedAt: now,
        createdAt: now,
        updatedAt: now,
      },
      3,
    );

    expect(presented).toMatchObject({
      id: 11,
      connection_uid: 'gsc_conn_11',
      provider: 'google_gsc',
      google_email: 'two@example.com',
      status: 'active',
      last_health_status: 'ok',
      bound_site_count: 3,
    });
  });

  it('runOpsIssueHealthSweep checks each site against its own bound GSC and GA4 Google connections', async () => {
    const now = new Date('2026-12-10T06:00:00.000Z');
    const upserted: Array<{ siteId: number; fingerprint: string }> = [];
    const resolved: Array<{ siteId: number; fingerprint: string }> = [];

    // 11 parallel selects in runOpsIssueHealthSweep after activeSites:
    const queuedResults: unknown[][] = [
      // activeSites
      [
        { id: 1, orgId: 'org_1', domain: 'healthy.test', name: 'Healthy' },
        { id: 2, orgId: 'org_1', domain: 'broken-ga4.test', name: 'Broken GA4' },
      ],
      // factRows
      [],
      // gscLinks (site 1 -> conn 10 active, site 2 -> conn 10 active)
      [
        { siteId: 1, status: 'active', workspaceConnectionId: 10, lastError: null },
        { siteId: 2, status: 'active', workspaceConnectionId: 10, lastError: null },
      ],
      // ga4Rows (site 2 GA4 bound to unhealthy conn 20)
      [
        {
          key: 'ga4_site_2',
          value: JSON.stringify({
            propertyId: 'properties/222',
            displayName: 'Site 2 GA4',
            googleEmail: 'bad@example.com',
            workspaceConnectionId: 20,
            connectionUid: 'gsc_bad_20',
          }),
        },
      ],
      // gscWsConns
      [
        {
          id: 10,
          orgId: 'org_1',
          connectionUid: 'gsc_good_10',
          googleEmail: 'good@example.com',
          status: 'active',
          lastHealthStatus: 'ok',
          lastHealthError: null,
        },
        {
          id: 20,
          orgId: 'org_1',
          connectionUid: 'gsc_bad_20',
          googleEmail: 'bad@example.com',
          status: 'reconnect_required',
          lastHealthStatus: 'fail',
          lastHealthError: 'credential_invalid',
        },
      ],
      // gscLegacyConns
      [],
      // emailChannels
      [],
      // tgBots
      [],
      // policies
      [],
      // runtimes
      [],
      // authoritySnapshots
      [],
      // activeBrokenIssues
      [],
      // dueVerifying
      [],
    ];

    let idx = 0;
    const db: any = {
      select() {
        const result = queuedResults[idx] ?? [];
        idx += 1;
        return mockSelectChain(result);
      },
    };

    await runOpsIssueHealthSweep({
      db,
      now,
      upsertIssueFn: async (input) => {
        upserted.push({ siteId: input.siteId, fingerprint: input.fingerprint });
        return { issue: { id: 1 } as any, action: 'created' };
      },
      resolveIssueFn: async (_orgId, siteId, fingerprint) => {
        resolved.push({ siteId, fingerprint });
        return null;
      },
    });

    // Site 1 (bound only to healthy conn 10) must NOT be flagged even though conn 20 is unhealthy in the same org.
    expect(
      upserted.filter((u) => u.siteId === 1 && u.fingerprint === 'integration_health:google_gsc'),
    ).toHaveLength(0);
    expect(
      resolved.some((r) => r.siteId === 1 && r.fingerprint === 'integration_health:google_gsc'),
    ).toBe(true);

    // Site 2 (GSC on conn 10, GA4 on unhealthy conn 20) MUST be flagged.
    expect(upserted).toContainEqual({ siteId: 2, fingerprint: 'integration_health:google_gsc' });
  });
});
