import { describe, expect, test } from 'bun:test';

import type { EmailConnection } from '@/ui/query-options';
import {
  emailConnectionAccountLabel,
  encodeGooglePropertyOptionValue,
  resolveBoundGa4OptionValue,
  resolveBoundGscOptionValue,
} from './multi-workspace-oauth-state';

function makeEmailConnection(overrides: Partial<EmailConnection> = {}): EmailConnection {
  return {
    connection_uid: 'epc_1',
    provider: 'cloudflare_email',
    auth_mode: 'oauth',
    scopes: [],
    token_expires_at: null,
    external_account: null,
    status: 'active',
    health: { status: 'ok', checked_at: null, error: null },
    channels: { send: 0, receive: 0 },
    connected_at: '2026-12-01T00:00:00.000Z',
    updated_at: '2026-12-01T00:00:00.000Z',
    disconnected_at: null,
    ...overrides,
  };
}

describe('emailConnectionAccountLabel', () => {
  test('prefers account_label, then external_account.label, then accounts, then provider_account_key', () => {
    expect(
      emailConnectionAccountLabel(
        makeEmailConnection({
          account_label: 'Primary CF Org',
          external_account: { label: 'Fallback' },
        }),
      ),
    ).toBe('Primary CF Org');

    expect(
      emailConnectionAccountLabel(
        makeEmailConnection({
          accounts: [
            { id: 'a1', name: 'Personal CF' },
            { id: 'a2', name: 'Client CF' },
          ],
        }),
      ),
    ).toBe('Personal CF, Client CF');

    expect(
      emailConnectionAccountLabel(
        makeEmailConnection({
          provider_account_key: 'cf_acct_99',
        }),
      ),
    ).toBe('cf_acct_99');

    expect(
      emailConnectionAccountLabel(
        makeEmailConnection({
          provider: 'resend',
          external_account: { label: 'Resend account' },
        }),
      ),
    ).toBe('Authorized Resend team');
  });
});

describe('multi-account Google property option encoding and resolution', () => {
  test('disambiguates identical GSC properties across two Google accounts', () => {
    const data = {
      siteDomain: 'example.com',
      boundProperty: 'sc-domain:example.com',
      boundConnectionId: 22,
      boundConnectionUid: 'gsc_conn_2',
      properties: [
        {
          siteUrl: 'sc-domain:example.com',
          permissionLevel: 'siteFullUser',
          connection_id: 11,
          connection_uid: 'gsc_conn_1',
          google_email: 'one@gmail.com',
        },
        {
          siteUrl: 'sc-domain:example.com',
          permissionLevel: 'siteOwner',
          connection_id: 22,
          connection_uid: 'gsc_conn_2',
          google_email: 'two@gmail.com',
        },
      ],
    };

    expect(encodeGooglePropertyOptionValue('sc-domain:example.com', 'gsc_conn_1')).toBe(
      'gsc_conn_1::sc-domain:example.com',
    );
    expect(resolveBoundGscOptionValue(data)).toBe('gsc_conn_2::sc-domain:example.com');
  });

  test('disambiguates identical GA4 properties across two Google accounts', () => {
    const data = {
      connected: true,
      googleEmail: 'two@gmail.com',
      boundProperty: {
        propertyId: 'properties/12345',
        displayName: 'Example GA4',
        googleEmail: 'two@gmail.com',
        connection_id: 22,
        connection_uid: 'gsc_conn_2',
      },
      ga4Properties: [
        {
          propertyId: 'properties/12345',
          displayName: 'Example GA4',
          accountName: 'Acct 1',
          connection_id: 11,
          connection_uid: 'gsc_conn_1',
          google_email: 'one@gmail.com',
        },
        {
          propertyId: 'properties/12345',
          displayName: 'Example GA4',
          accountName: 'Acct 2',
          connection_id: 22,
          connection_uid: 'gsc_conn_2',
          google_email: 'two@gmail.com',
        },
      ],
    };

    expect(resolveBoundGa4OptionValue(data)).toBe('gsc_conn_2::properties/12345');
  });

  test('falls back cleanly when bound connection is absent from loaded properties', () => {
    expect(
      resolveBoundGscOptionValue({
        siteDomain: 'example.com',
        boundProperty: 'sc-domain:example.com',
        boundConnectionUid: 'gsc_conn_offline',
        properties: [],
      }),
    ).toBe('gsc_conn_offline::sc-domain:example.com');

    expect(
      resolveBoundGa4OptionValue({
        connected: true,
        googleEmail: 'offline@gmail.com',
        boundProperty: {
          propertyId: 'properties/999',
          displayName: 'Offline GA4',
          googleEmail: 'offline@gmail.com',
          connectionUid: 'gsc_conn_offline',
        },
        ga4Properties: [],
      }),
    ).toBe('gsc_conn_offline::properties/999');
  });
});
