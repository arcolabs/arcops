import { describe, expect, test } from 'bun:test';

import type { EmailChannel, EmailConnection } from '@/ui/query-options';
import {
  channelFormDefaultsFromChannel,
  channelFormMatchesChannel,
  localPartFromAddress,
} from './channel-panel-state';

function connection(overrides: Partial<EmailConnection> = {}): EmailConnection {
  return {
    connection_uid: 'conn-resend',
    provider: 'resend',
    auth_mode: 'api_token',
    scopes: [],
    token_expires_at: null,
    external_account: null,
    status: 'active',
    health: { status: 'ok', checked_at: null, error: null },
    channels: { send: 0, receive: 0 },
    connected_at: '2026-01-01T00:00:00.000Z',
    updated_at: '2026-01-01T00:00:00.000Z',
    disconnected_at: null,
    ...overrides,
  };
}

function channel(overrides: Partial<EmailChannel> = {}): EmailChannel {
  return {
    channel_uid: 'ch-uid',
    connection_uid: 'conn-resend',
    site_id: 1,
    direction: 'receive',
    provider: 'resend',
    address: 'support@site.com',
    domain: 'site.com',
    status: 'active',
    provider_resource: null,
    dns_records: [],
    health: { status: null, checked_at: null, error: null },
    created_at: '2026-01-01T00:00:00.000Z',
    updated_at: '2026-01-01T00:00:00.000Z',
    ...overrides,
  };
}

function matches(input: Partial<Parameters<typeof channelFormMatchesChannel>[0]>): boolean {
  const full = {
    channel: channel(),
    connections: [] as EmailConnection[],
    selectableConnections: [] as EmailConnection[],
    connectionUid: '',
    localPart: '',
    siteDomain: 'site.com',
    accountId: '',
    zoneId: '',
    ...input,
  } as Parameters<typeof channelFormMatchesChannel>[0];
  return channelFormMatchesChannel(full);
}

describe('localPartFromAddress', () => {
  test('extracts and normalizes the prefix before the @ boundary', () => {
    expect(localPartFromAddress('support@site.com')).toBe('support');
    expect(localPartFromAddress('Support@Site.com')).toBe('support');
    expect(localPartFromAddress('  billing@site.com ')).toBe('billing');
    expect(localPartFromAddress('help')).toBe('help');
    expect(localPartFromAddress('')).toBe('');
    expect(localPartFromAddress('@site.com')).toBe('');
    expect(localPartFromAddress('a.b+c@site.com')).toBe('a.b+c');
  });
});

describe('channelFormDefaultsFromChannel', () => {
  test('derives form fields from a persisted resend channel', () => {
    const conn = connection({ connection_uid: 'conn-resend' });
    const ch = channel({ address: 'support@site.com', connection_uid: 'conn-resend' });
    expect(channelFormDefaultsFromChannel(ch, [conn])).toEqual({
      connectionUid: 'conn-resend',
      localPart: 'support',
      accountId: '',
      zoneId: '',
    });
  });

  test('derives account and zone from a cloudflare provider_resource', () => {
    const conn = connection({
      connection_uid: 'conn-cf',
      provider: 'cloudflare_email',
    });
    const ch = channel({
      address: 'inbox@site.com',
      connection_uid: 'conn-cf',
      provider: 'cloudflare_email',
      provider_resource: { accountId: 'acct-1', zoneId: 'zone-1' },
    });
    expect(channelFormDefaultsFromChannel(ch, [conn])).toEqual({
      connectionUid: 'conn-cf',
      localPart: 'inbox',
      accountId: 'acct-1',
      zoneId: 'zone-1',
    });
  });

  test('clears account and zone when a cloudflare channel has no provider_resource', () => {
    const conn = connection({
      connection_uid: 'conn-cf',
      provider: 'cloudflare_email',
    });
    const ch = channel({
      address: 'inbox@site.com',
      connection_uid: 'conn-cf',
      provider: 'cloudflare_email',
      provider_resource: null,
    });
    expect(channelFormDefaultsFromChannel(ch, [conn])).toEqual({
      connectionUid: 'conn-cf',
      localPart: 'inbox',
      accountId: '',
      zoneId: '',
    });
  });

  test('returns an empty connectionUid when the channel references a removed connection', () => {
    const conn = connection({ connection_uid: 'conn-resend' });
    const ch = channel({ connection_uid: 'conn-deleted' });
    expect(channelFormDefaultsFromChannel(ch, [conn]).connectionUid).toBe('');
  });

  test('returns empty defaults for a null channel without throwing', () => {
    expect(channelFormDefaultsFromChannel(null, [])).toEqual({
      connectionUid: '',
      localPart: '',
      accountId: '',
      zoneId: '',
    });
  });

  test('lowercases the derived localPart regardless of stored address casing', () => {
    const conn = connection({ connection_uid: 'conn-resend' });
    const ch = channel({ address: 'Support@Site.com' });
    expect(channelFormDefaultsFromChannel(ch, [conn]).localPart).toBe('support');
  });
});

describe('channelFormMatchesChannel', () => {
  test('matches when every editable field equals the persisted channel', () => {
    const conn = connection({ connection_uid: 'conn-resend' });
    expect(
      matches({
        channel: channel({ address: 'support@site.com', connection_uid: 'conn-resend' }),
        connections: [conn],
        selectableConnections: [conn],
        connectionUid: 'conn-resend',
        localPart: 'support',
      }),
    ).toBe(true);
  });

  test('does not match when the local part was edited (the stale-cancel bug condition)', () => {
    const conn = connection({ connection_uid: 'conn-resend' });
    expect(
      matches({
        channel: channel({ address: 'support@site.com', connection_uid: 'conn-resend' }),
        connections: [conn],
        selectableConnections: [conn],
        connectionUid: 'conn-resend',
        localPart: 'help',
      }),
    ).toBe(false);
  });

  test('does not match when the selected connection differs from the channel connection', () => {
    const a = connection({ connection_uid: 'conn-a' });
    const b = connection({ connection_uid: 'conn-b' });
    expect(
      matches({
        channel: channel({ connection_uid: 'conn-a' }),
        connections: [a, b],
        selectableConnections: [a, b],
        connectionUid: 'conn-b',
        localPart: 'support',
      }),
    ).toBe(false);
  });

  test('returns false for a null channel', () => {
    expect(matches({ channel: null })).toBe(false);
  });

  test('matches a fully-aligned cloudflare channel and rejects drifted account or zone', () => {
    const conn = connection({ connection_uid: 'conn-cf', provider: 'cloudflare_email' });
    const ch = channel({
      address: 'inbox@site.com',
      connection_uid: 'conn-cf',
      provider: 'cloudflare_email',
      provider_resource: { accountId: 'acct-1', zoneId: 'zone-1' },
    });
    expect(
      matches({
        channel: ch,
        connections: [conn],
        selectableConnections: [conn],
        connectionUid: 'conn-cf',
        localPart: 'inbox',
        accountId: 'acct-1',
        zoneId: 'zone-1',
      }),
    ).toBe(true);
    expect(
      matches({
        channel: ch,
        connections: [conn],
        selectableConnections: [conn],
        connectionUid: 'conn-cf',
        localPart: 'inbox',
        accountId: 'acct-other',
        zoneId: 'zone-1',
      }),
    ).toBe(false);
    expect(
      matches({
        channel: ch,
        connections: [conn],
        selectableConnections: [conn],
        connectionUid: 'conn-cf',
        localPart: 'inbox',
        accountId: 'acct-1',
        zoneId: 'zone-other',
      }),
    ).toBe(false);
  });

  test('ignores account and zone for a non-cloudflare selected connection', () => {
    const conn = connection({ connection_uid: 'conn-resend', provider: 'resend' });
    expect(
      matches({
        channel: channel({ address: 'support@site.com', connection_uid: 'conn-resend' }),
        connections: [conn],
        selectableConnections: [conn],
        connectionUid: 'conn-resend',
        localPart: 'support',
        accountId: 'anything',
        zoneId: 'anything',
      }),
    ).toBe(true);
  });
});

describe('cancel discards stale edits (bug regression)', () => {
  test('re-deriving defaults from the channel after cancel restores formMatchesChannel without a channel/connections refresh', () => {
    // The resync effect only fires on channel.updated_at or connections changes.
    // Cancel must therefore re-derive form defaults synchronously, not via the
    // effect. This test proves the round-trip holds with the SAME channel and
    // connection list the form already had (no refetch, no identity change).
    const conn = connection({ connection_uid: 'conn-resend', status: 'active' });
    const selectable = [conn];
    const ch = channel({ address: 'support@site.com', connection_uid: 'conn-resend' });

    // Step 1: admin edits the local part, diverging the form from the channel.
    const staleEdited = {
      connectionUid: 'conn-resend',
      localPart: 'help',
      accountId: '',
      zoneId: '',
    };
    expect(
      channelFormMatchesChannel({
        channel: ch,
        connections: selectable,
        selectableConnections: selectable,
        siteDomain: 'site.com',
        ...staleEdited,
      }),
    ).toBe(false);

    // Step 2: cancel re-derives defaults from the unchanged channel.
    const afterCancel = channelFormDefaultsFromChannel(ch, selectable);

    // Step 3: the form now matches the channel, so review.mutate() will NOT PUT
    // (the receive sub-panel "Review pending changes" path calls review.mutate()
    // directly, gated only by !formMatchesChannel — true here, so no PUT fires).
    expect(
      channelFormMatchesChannel({
        channel: ch,
        connections: selectable,
        selectableConnections: selectable,
        siteDomain: 'site.com',
        ...afterCancel,
      }),
    ).toBe(true);
  });

  test('the cloudflare cancel round-trip restores account and zone as well as the address', () => {
    const conn = connection({ connection_uid: 'conn-cf', provider: 'cloudflare_email' });
    const selectable = [conn];
    const ch = channel({
      address: 'inbox@site.com',
      connection_uid: 'conn-cf',
      provider: 'cloudflare_email',
      provider_resource: { accountId: 'acct-1', zoneId: 'zone-1' },
    });

    const staleEdited = {
      connectionUid: 'conn-cf',
      localPart: 'help',
      accountId: 'acct-other',
      zoneId: 'zone-other',
    };
    expect(
      channelFormMatchesChannel({
        channel: ch,
        connections: selectable,
        selectableConnections: selectable,
        siteDomain: 'site.com',
        ...staleEdited,
      }),
    ).toBe(false);

    const afterCancel = channelFormDefaultsFromChannel(ch, selectable);
    expect(afterCancel).toEqual({
      connectionUid: 'conn-cf',
      localPart: 'inbox',
      accountId: 'acct-1',
      zoneId: 'zone-1',
    });
    expect(
      channelFormMatchesChannel({
        channel: ch,
        connections: selectable,
        selectableConnections: selectable,
        siteDomain: 'site.com',
        ...afterCancel,
      }),
    ).toBe(true);
  });

  test('cancel cannot regress to matching when the channel reference itself is orphaned (connection removed)', () => {
    // If the persisted channel points at a connection that no longer exists,
    // re-deriving defaults yields an empty connectionUid and the form correctly
    // remains non-matching — a real misconfiguration should still surface.
    const conn = connection({ connection_uid: 'conn-resend' });
    const selectable = [conn];
    const ch = channel({ connection_uid: 'conn-gone' });

    const afterCancel = channelFormDefaultsFromChannel(ch, selectable);
    expect(afterCancel.connectionUid).toBe('');
    expect(
      channelFormMatchesChannel({
        channel: ch,
        connections: selectable,
        selectableConnections: selectable,
        siteDomain: 'site.com',
        ...afterCancel,
      }),
    ).toBe(false);
  });
});
