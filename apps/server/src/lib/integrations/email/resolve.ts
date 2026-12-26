// src/lib/integrations/email/resolve.ts
//
// Email-provider resolution for a site. Lookup order:
//   1. Email Integration v2 active sending channel, when the v2 flag is on
//   2. site_integrations row (site_id, provider_type='email', status='active')
//      -> emailProviderFromRow (factory.ts) -> provider instance
//   3. NO row -> null: the caller may use a complete owner-bound legacy
//      per-site Cloudflare credential pair; global environment credentials are
//      never consulted.
// Rows in any other status are treated as absent. Compatibility and legacy
// paths remain deliberate rollout paths until the later cleanup migration, but
// each path is still bound to the target site's organization.
//
// DB access goes through systemDb (system-level seam, same pattern as
// src/lib/events/transports/lark.ts): the lookup is keyed by an
// already-authorized siteId. V2 adds an exact provider authorization + channel
// generation binding so durable work can never cross a reconnect/reconfigure.

import { createHash } from 'node:crypto';

import { and, eq } from 'drizzle-orm';

import { systemDb } from '@/lib/db/tenant';
import {
  emailReceiveAddresses,
  emailProviderConnections,
  emailSiteChannels,
  siteIntegrations,
  sites,
} from '@/db/schema';
import { emailV2Enabled, EmailIntegrationError } from '@/lib/email-integrations/contracts';
import { connectionAccessToken } from '@/lib/email-integrations/connections';
import {
  parseV2EmailProviderBindingKey,
  v2EmailProviderBindingKey,
} from '@/lib/email-integrations/bindings';
import type { EmailProvider } from '../types';
import { emailProviderFromRow } from './factory';
import { ResendEmailProvider } from './resend';
import { CloudflareEmailProvider } from './cloudflare';

export { emailProviderFromRow, type EmailIntegrationRow } from './factory';

// Resolve the active email integration for a site. Returns null when no
// active row exists (the caller may evaluate the owner-bound legacy path). A
// row that exists but fails construction throws `integration_config_*` (loud,
// never a silent wrong-account fallback).
function compatibilityBindingKey(row: {
  id: number;
  provider: string;
  encryptedConfig: string | null;
  ciphertextKeyId?: string | null;
}): string {
  const digest = createHash('sha256')
    .update('arcops-email-compatibility-v1\0')
    .update(String(row.id))
    .update('\0')
    .update(row.provider)
    .update('\0')
    .update(row.encryptedConfig ?? '')
    .digest('hex');
  return `compatibility:${row.id}:${digest}`;
}

export async function resolveCompatibilityEmailSendIntegration(
  siteId: number,
): Promise<{ provider: EmailProvider; address: null; bindingKey: string } | null> {
  const [row] = await systemDb
    .select({
      id: siteIntegrations.id,
      provider: siteIntegrations.provider,
      encryptedConfig: siteIntegrations.encryptedConfig,
      ciphertextKeyId: siteIntegrations.ciphertextKeyId,
    })
    .from(siteIntegrations)
    .innerJoin(
      sites,
      and(eq(sites.id, siteIntegrations.siteId), eq(sites.orgId, siteIntegrations.orgId)),
    )
    .where(
      and(
        eq(sites.id, siteId),
        eq(siteIntegrations.providerType, 'email'),
        eq(siteIntegrations.status, 'active'),
      ),
    )
    .limit(1);
  if (!row) return null;
  return {
    provider: emailProviderFromRow(row),
    address: null,
    bindingKey: compatibilityBindingKey(row),
  };
}

export async function resolveCompatibilityEmailIntegration(
  siteId: number,
): Promise<EmailProvider | null> {
  return (await resolveCompatibilityEmailSendIntegration(siteId))?.provider ?? null;
}

async function resolveV2SendingIntegration(
  siteId: number,
): Promise<{ provider: EmailProvider; address: string; bindingKey: string } | null> {
  const [row] = await systemDb
    .select({
      orgId: emailSiteChannels.orgId,
      connectionUid: emailProviderConnections.connectionUid,
      provider: emailProviderConnections.provider,
      channelUid: emailSiteChannels.channelUid,
      bindingVersion: emailSiteChannels.bindingVersion,
      address: emailSiteChannels.address,
      domain: emailSiteChannels.domain,
      providerResource: emailSiteChannels.providerResourceJson,
    })
    .from(emailSiteChannels)
    .innerJoin(
      emailProviderConnections,
      and(
        eq(emailProviderConnections.orgId, emailSiteChannels.orgId),
        eq(emailProviderConnections.id, emailSiteChannels.connectionId),
      ),
    )
    .where(
      and(
        eq(emailSiteChannels.siteId, siteId),
        eq(emailSiteChannels.direction, 'send'),
        eq(emailSiteChannels.status, 'active'),
        eq(emailProviderConnections.status, 'active'),
      ),
    )
    .limit(1);
  if (row) {
    const access = await connectionAccessToken({
      orgId: row.orgId,
      connectionUid: row.connectionUid,
    });
    return {
      provider: makeV2SendProvider({
        row,
        access,
        invalid: {
          accountMissing: () => new Error('email_v2_cloudflare_account_missing'),
          unknownProvider: (provider) => new Error(`email_v2_unknown_provider: ${provider}`),
        },
      }),
      address: row.address,
      bindingKey: v2EmailProviderBindingKey({
        connectionUid: row.connectionUid,
        authorizationVersion: access.connection.authorizationVersion,
        channelUid: row.channelUid,
        bindingVersion: row.bindingVersion,
      }),
    };
  }
  // An active send channel whose connection is not active (reconnect_required,
  // disconnecting, …) must fail loudly. Falling through to the
  // compatibility/legacy paths would either cross into another grant or
  // surface a misleading "not configured" error for a site that IS configured.
  const [stranded] = await systemDb
    .select({ connectionStatus: emailProviderConnections.status })
    .from(emailSiteChannels)
    .innerJoin(
      emailProviderConnections,
      and(
        eq(emailProviderConnections.orgId, emailSiteChannels.orgId),
        eq(emailProviderConnections.id, emailSiteChannels.connectionId),
      ),
    )
    .where(
      and(
        eq(emailSiteChannels.siteId, siteId),
        eq(emailSiteChannels.direction, 'send'),
        eq(emailSiteChannels.status, 'active'),
      ),
    )
    .limit(1);
  if (stranded) throw new Error('email_provider_reconnect_required');
  return null;
}

// Shared v2 send-provider construction. The two call sites differ only in
// their error vocabulary for a structurally invalid channel (fresh resolve
// throws plain config errors; the bound-delivery path must answer 409
// provider_binding_retired so the delivery is not retried forever).
function makeV2SendProvider(input: {
  row: { provider: string; domain: string; providerResource: unknown };
  access: { accessToken: string; credentials: { webhookSigningSecret?: string | null } };
  invalid: {
    accountMissing: () => Error;
    unknownProvider: (provider: string) => Error;
  };
}): EmailProvider {
  const { row, access, invalid } = input;
  if (row.provider === 'resend') {
    if (!access.credentials.webhookSigningSecret) {
      throw new EmailIntegrationError(
        'resend_terminal_readback_missing',
        'The Resend terminal webhook must be provisioned before this channel can send.',
        409,
      );
    }
    return new ResendEmailProvider({
      apiKey: access.accessToken,
      signingSecret: access.credentials.webhookSigningSecret,
      fromDomain: row.domain,
    });
  }
  if (row.provider === 'cloudflare_email') {
    const accountId = (row.providerResource as { accountId?: string } | null)?.accountId;
    if (!accountId) throw invalid.accountMissing();
    return new CloudflareEmailProvider({ accountId, token: access.accessToken });
  }
  throw invalid.unknownProvider(row.provider);
}

export async function resolveBoundV2SendingIntegration(
  siteId: number,
  bindingKey: string,
): Promise<{ provider: EmailProvider; address: string; bindingKey: string }> {
  const binding = parseV2EmailProviderBindingKey(bindingKey);
  if (!binding) {
    throw new EmailIntegrationError(
      'provider_binding_retired',
      'The accepted email provider binding is invalid or no longer available.',
      409,
    );
  }
  const [row] = await systemDb
    .select({
      orgId: emailSiteChannels.orgId,
      connectionUid: emailProviderConnections.connectionUid,
      connectionStatus: emailProviderConnections.status,
      authorizationVersion: emailProviderConnections.authorizationVersion,
      provider: emailProviderConnections.provider,
      channelUid: emailSiteChannels.channelUid,
      channelStatus: emailSiteChannels.status,
      bindingVersion: emailSiteChannels.bindingVersion,
      address: emailSiteChannels.address,
      domain: emailSiteChannels.domain,
      providerResource: emailSiteChannels.providerResourceJson,
    })
    .from(emailSiteChannels)
    .innerJoin(
      emailProviderConnections,
      and(
        eq(emailProviderConnections.orgId, emailSiteChannels.orgId),
        eq(emailProviderConnections.id, emailSiteChannels.connectionId),
      ),
    )
    .where(
      and(
        eq(emailSiteChannels.siteId, siteId),
        eq(emailSiteChannels.direction, 'send'),
        eq(emailSiteChannels.channelUid, binding.channelUid),
        eq(emailProviderConnections.connectionUid, binding.connectionUid),
      ),
    )
    .limit(1);
  if (
    !row ||
    row.authorizationVersion !== binding.authorizationVersion ||
    row.bindingVersion !== binding.bindingVersion ||
    row.connectionStatus !== 'active' ||
    row.channelStatus === 'disabled'
  ) {
    throw new EmailIntegrationError(
      'provider_binding_retired',
      'The provider authorization or channel generation used at acceptance is no longer usable.',
      409,
    );
  }
  if (row.channelStatus !== 'active') {
    throw new EmailIntegrationError(
      'provider_binding_paused',
      'The accepted email channel is temporarily unavailable and will retry after health recovers.',
      409,
    );
  }
  const access = await connectionAccessToken({
    orgId: row.orgId,
    connectionUid: row.connectionUid,
  });
  if (access.connection.authorizationVersion !== binding.authorizationVersion) {
    throw new EmailIntegrationError(
      'provider_binding_retired',
      'The provider authorization used at acceptance has been replaced.',
      409,
    );
  }
  return {
    provider: makeV2SendProvider({
      row,
      access,
      invalid: {
        accountMissing: () =>
          new EmailIntegrationError(
            'provider_binding_retired',
            'The accepted Cloudflare channel no longer has an account binding.',
            409,
          ),
        unknownProvider: () =>
          new EmailIntegrationError(
            'provider_binding_retired',
            'The accepted email provider is no longer supported.',
            409,
          ),
      },
    }),
    address: row.address,
    bindingKey,
  };
}

export async function resolveEmailSendIntegration(
  siteId: number,
): Promise<{ provider: EmailProvider; address: string | null; bindingKey: string } | null> {
  if (emailV2Enabled()) {
    const v2 = await resolveV2SendingIntegration(siteId);
    if (v2) return v2;
  }
  return resolveCompatibilityEmailSendIntegration(siteId);
}

// siteId is authorized by the inbox route or frozen on its durable delivery.
export async function activeSenderAlias(siteId: number, address: string): Promise<boolean> {
  const [row] = await systemDb
    .select({ id: emailReceiveAddresses.id })
    .from(emailReceiveAddresses)
    .innerJoin(
      emailSiteChannels,
      and(
        eq(emailSiteChannels.id, emailReceiveAddresses.channelId),
        eq(emailSiteChannels.orgId, emailReceiveAddresses.orgId),
        eq(emailSiteChannels.siteId, emailReceiveAddresses.siteId),
      ),
    )
    .innerJoin(
      emailProviderConnections,
      and(
        eq(emailProviderConnections.id, emailSiteChannels.connectionId),
        eq(emailProviderConnections.orgId, emailSiteChannels.orgId),
      ),
    )
    .where(
      and(
        eq(emailReceiveAddresses.siteId, siteId),
        eq(emailReceiveAddresses.address, address),
        eq(emailReceiveAddresses.status, 'active'),
        eq(emailReceiveAddresses.desiredEnabled, true),
        eq(emailSiteChannels.direction, 'receive'),
        eq(emailSiteChannels.status, 'active'),
        eq(emailProviderConnections.status, 'active'),
      ),
    )
    .limit(1);
  return !!row;
}
