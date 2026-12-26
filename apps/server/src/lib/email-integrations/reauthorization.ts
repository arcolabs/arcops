import crypto from 'node:crypto';
import { and, eq, ne } from 'drizzle-orm';

import {
  emailProviderConnections,
  emailSiteChannels,
  type EmailChannelProviderResource,
  type EmailConnectionExternalAccount,
} from '@/db/schema';
import { systemDb } from '@/lib/db/tenant';
import type { EmailProviderName } from './contracts';
import { EmailIntegrationError } from './contracts';
import { findResendDomain, listCloudflareZones } from './provider-api';

export type BoundChannel = {
  id: number;
  channelUid: string;
  bindingVersion: number;
  status: string;
  domain: string;
  providerResourceJson: EmailChannelProviderResource | null;
};

export type EmailReauthorizationProof = {
  connectionId: number;
  connectionUid: string;
  authorizationVersion: number;
  channelFingerprint: string;
};

export function emailChannelFingerprint(channels: BoundChannel[]): string {
  const normalized = channels
    .map((channel) => ({
      id: channel.id,
      channelUid: channel.channelUid,
      bindingVersion: channel.bindingVersion,
      status: channel.status,
      domain: channel.domain,
      providerResourceJson: channel.providerResourceJson,
    }))
    .sort((left, right) => left.id - right.id);
  return crypto.createHash('sha256').update(JSON.stringify(normalized)).digest('hex');
}

export function validateEmailReauthorizationScopes(
  requiredScopes: string[],
  candidateScopes: string[],
): void {
  const granted = new Set(candidateScopes);
  if (requiredScopes.some((scope) => !granted.has(scope))) {
    compatibilityError(
      'The new authorization does not preserve every permission used by the existing connection.',
    );
  }
}

function compatibilityError(message: string): never {
  throw new EmailIntegrationError('grant_binding_mismatch', message, 409);
}

async function validateCloudflareCandidate(input: {
  accessToken: string;
  externalAccount: EmailConnectionExternalAccount;
  channels: BoundChannel[];
}): Promise<void> {
  const grantedAccounts = new Set(
    (input.externalAccount.accounts ?? []).map((account) => account.id),
  );
  const required = new Map<string, Set<string>>();
  for (const channel of input.channels) {
    const accountId = channel.providerResourceJson?.accountId;
    const zoneId = channel.providerResourceJson?.zoneId;
    if (!accountId || !zoneId) {
      compatibilityError(
        'An existing Cloudflare email binding is missing its account or zone identity.',
      );
    }
    if (!grantedAccounts.has(accountId)) {
      compatibilityError(
        'The new Cloudflare authorization does not include every account used by existing email bindings.',
      );
    }
    const zones = required.get(accountId) ?? new Set<string>();
    zones.add(zoneId);
    required.set(accountId, zones);
  }
  for (const [accountId, requiredZones] of required) {
    const visibleZones = new Set(
      (
        await listCloudflareZones({
          accessToken: input.accessToken,
          accountId,
        })
      ).map((zone) => zone.id),
    );
    if ([...requiredZones].some((zoneId) => !visibleZones.has(zoneId))) {
      compatibilityError(
        'The new Cloudflare authorization cannot access every zone used by existing email bindings.',
      );
    }
  }
}

async function validateResendCandidate(input: {
  accessToken: string;
  channels: BoundChannel[];
}): Promise<void> {
  const domains = [...new Set(input.channels.map((channel) => channel.domain))].sort();
  for (const domain of domains) {
    if (!(await findResendDomain(input.accessToken, domain))) {
      compatibilityError(
        'The new Resend authorization cannot access every domain used by existing email bindings.',
      );
    }
  }
}

export async function validateEmailReauthorizationCandidate(input: {
  provider: EmailProviderName;
  accessToken: string;
  externalAccount: EmailConnectionExternalAccount;
  channels: BoundChannel[];
}): Promise<void> {
  if (input.provider === 'cloudflare_email') {
    return validateCloudflareCandidate(input);
  }
  return validateResendCandidate(input);
}

export async function prepareEmailReauthorization(input: {
  orgId: string;
  provider: EmailProviderName;
  accessToken: string;
  scopes: string[];
  externalAccount: EmailConnectionExternalAccount;
  connectionUid?: string | null;
  providerAccountKey?: string | null;
}): Promise<EmailReauthorizationProof | null> {
  const [connection] = input.connectionUid
    ? await systemDb
        .select({
          id: emailProviderConnections.id,
          connectionUid: emailProviderConnections.connectionUid,
          authorizationVersion: emailProviderConnections.authorizationVersion,
          scopesJson: emailProviderConnections.scopesJson,
          status: emailProviderConnections.status,
        })
        .from(emailProviderConnections)
        .where(
          and(
            eq(emailProviderConnections.orgId, input.orgId),
            eq(emailProviderConnections.provider, input.provider),
            eq(emailProviderConnections.connectionUid, input.connectionUid),
          ),
        )
        .limit(1)
    : input.providerAccountKey
      ? await systemDb
          .select({
            id: emailProviderConnections.id,
            connectionUid: emailProviderConnections.connectionUid,
            authorizationVersion: emailProviderConnections.authorizationVersion,
            scopesJson: emailProviderConnections.scopesJson,
            status: emailProviderConnections.status,
          })
          .from(emailProviderConnections)
          .where(
            and(
              eq(emailProviderConnections.orgId, input.orgId),
              eq(emailProviderConnections.provider, input.provider),
              eq(emailProviderConnections.providerAccountKey, input.providerAccountKey),
              ne(emailProviderConnections.status, 'disconnected'),
            ),
          )
          .limit(1)
      : [];
  if (
    !connection ||
    (connection.status !== 'reconnect_required' && connection.status !== 'active')
  ) {
    return null;
  }

  validateEmailReauthorizationScopes(connection.scopesJson, input.scopes);

  const channels = await systemDb
    .select({
      id: emailSiteChannels.id,
      channelUid: emailSiteChannels.channelUid,
      bindingVersion: emailSiteChannels.bindingVersion,
      status: emailSiteChannels.status,
      domain: emailSiteChannels.domain,
      providerResourceJson: emailSiteChannels.providerResourceJson,
    })
    .from(emailSiteChannels)
    .where(
      and(
        eq(emailSiteChannels.orgId, input.orgId),
        eq(emailSiteChannels.connectionId, connection.id),
        eq(emailSiteChannels.status, 'active'),
      ),
    );

  await validateEmailReauthorizationCandidate({
    provider: input.provider,
    accessToken: input.accessToken,
    externalAccount: input.externalAccount,
    channels,
  });

  return {
    connectionId: connection.id,
    connectionUid: connection.connectionUid,
    authorizationVersion: connection.authorizationVersion,
    channelFingerprint: emailChannelFingerprint(channels),
  };
}
