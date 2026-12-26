import crypto from 'node:crypto';
import { and, eq, inArray } from 'drizzle-orm';

import { emailSiteChannels, siteIntegrations, sites } from '@/db/schema';
import { decrypt } from '@/lib/crypto';
import { systemDb } from '@/lib/db/tenant';
import {
  parseConfig,
  type CloudflareEmailConfig,
  type ResendEmailConfig,
} from '@/lib/integrations/config-schemas';
import type { EmailCredentialBundle, EmailProviderName } from './contracts';
import { EmailIntegrationError } from './contracts';
import { presentEmailConnection, saveApiTokenEmailConnection } from './connections';

function newChannelUid(): string {
  return `esc_${crypto.randomUUID().replaceAll('-', '')}`;
}

function decodeIntegrationConfig(
  provider: EmailProviderName,
  encryptedConfig: string | null,
  ciphertextKeyId?: string | null,
) {
  const plaintext = decrypt(encryptedConfig, ciphertextKeyId);
  if (!plaintext) {
    throw new EmailIntegrationError(
      'legacy_credentials_decrypt_failed',
      'Legacy provider credentials could not be decrypted.',
      500,
    );
  }
  try {
    return parseConfig(provider, JSON.parse(plaintext));
  } catch {
    throw new EmailIntegrationError(
      'legacy_credentials_invalid',
      'Legacy provider credentials have an invalid format.',
      409,
    );
  }
}

export async function listLegacyEmailSources(orgId: string) {
  const siteRows = await systemDb
    .select({
      id: sites.id,
      name: sites.name,
      domain: sites.domain,
      cfEmailAccountId: sites.cfEmailAccountId,
      cfEmailTokenEncrypted: sites.cfEmailTokenEncrypted,
      cfEmailTokenCiphertextKeyId: sites.cfEmailTokenCiphertextKeyId,
    })
    .from(sites)
    .where(eq(sites.orgId, orgId));
  const integrations =
    siteRows.length > 0
      ? await systemDb
          .select({ siteId: siteIntegrations.siteId, provider: siteIntegrations.provider })
          .from(siteIntegrations)
          .where(
            and(
              eq(siteIntegrations.orgId, orgId),
              eq(siteIntegrations.providerType, 'email'),
              eq(siteIntegrations.status, 'active'),
              inArray(
                siteIntegrations.siteId,
                siteRows.map((site) => site.id),
              ),
            ),
          )
      : [];
  return siteRows.map((site) => {
    const providers = new Set<EmailProviderName>();
    for (const integration of integrations) {
      if (integration.siteId !== site.id) continue;
      if (integration.provider === 'resend' || integration.provider === 'cloudflare_email') {
        providers.add(integration.provider);
      }
    }
    if (site.cfEmailAccountId && site.cfEmailTokenEncrypted) {
      providers.add('cloudflare_email');
    }
    return {
      id: site.id,
      name: site.name,
      domain: site.domain,
      providers: [...providers],
    };
  });
}

export async function adoptLegacyEmailCredentials(input: {
  orgId: string;
  userId: string;
  provider: EmailProviderName;
  sourceSiteId: number;
  sharedSiteIds: number[];
}) {
  const sharedIds = [...new Set(input.sharedSiteIds)];
  if (!sharedIds.includes(input.sourceSiteId)) {
    throw new EmailIntegrationError(
      'legacy_source_not_confirmed',
      'The source site must be included in the confirmed shared site list.',
      422,
    );
  }
  const sharedSites = await systemDb
    .select({
      id: sites.id,
      domain: sites.domain,
      cfEmailAccountId: sites.cfEmailAccountId,
      cfEmailTokenEncrypted: sites.cfEmailTokenEncrypted,
      cfEmailTokenCiphertextKeyId: sites.cfEmailTokenCiphertextKeyId,
    })
    .from(sites)
    .where(and(eq(sites.orgId, input.orgId), inArray(sites.id, sharedIds)));
  if (sharedSites.length !== sharedIds.length) {
    throw new EmailIntegrationError(
      'legacy_site_selection_invalid',
      'One or more selected sites are outside this workspace.',
      404,
    );
  }
  const sourceSite = sharedSites.find((site) => site.id === input.sourceSiteId);
  if (!sourceSite)
    throw new EmailIntegrationError('site_not_found', 'Source site was not found.', 404);
  const [integration] = await systemDb
    .select({
      provider: siteIntegrations.provider,
      encryptedConfig: siteIntegrations.encryptedConfig,
      ciphertextKeyId: siteIntegrations.ciphertextKeyId,
    })
    .from(siteIntegrations)
    .where(
      and(
        eq(siteIntegrations.orgId, input.orgId),
        eq(siteIntegrations.siteId, input.sourceSiteId),
        eq(siteIntegrations.providerType, 'email'),
        eq(siteIntegrations.provider, input.provider),
        eq(siteIntegrations.status, 'active'),
      ),
    )
    .limit(1);
  let bundle: EmailCredentialBundle;
  let accountId: string | undefined;
  if (input.provider === 'resend') {
    if (!integration) {
      throw new EmailIntegrationError(
        'legacy_resend_not_found',
        'The source site has no active legacy Resend integration.',
        404,
      );
    }
    const config = decodeIntegrationConfig(
      'resend',
      integration.encryptedConfig,
      integration.ciphertextKeyId,
    ) as ResendEmailConfig;
    bundle = {
      accessToken: config.apiKey,
      tokenType: 'Bearer',
      scope: ['legacy_api_token'],
    };
  } else {
    if (integration) {
      const config = decodeIntegrationConfig(
        'cloudflare_email',
        integration.encryptedConfig,
        integration.ciphertextKeyId,
      ) as CloudflareEmailConfig;
      accountId = config.accountId;
      bundle = {
        accessToken: config.token,
        tokenType: 'Bearer',
        scope: ['legacy_api_token'],
        accountId,
      };
    } else {
      accountId = sourceSite.cfEmailAccountId || undefined;
      const accessToken = sourceSite.cfEmailTokenEncrypted
        ? decrypt(sourceSite.cfEmailTokenEncrypted, sourceSite.cfEmailTokenCiphertextKeyId)
        : null;
      if (!accountId || !accessToken) {
        throw new EmailIntegrationError(
          'legacy_cloudflare_not_found',
          'The source site has no complete legacy Cloudflare credentials.',
          404,
        );
      }
      bundle = {
        accessToken,
        tokenType: 'Bearer',
        scope: ['legacy_api_token'],
        accountId,
      };
    }
  }
  const connection = await saveApiTokenEmailConnection({
    orgId: input.orgId,
    userId: input.userId,
    provider: input.provider,
    bundle,
    externalAccount:
      input.provider === 'cloudflare_email' && accountId
        ? { label: 'Legacy Cloudflare account', accounts: [{ id: accountId, name: accountId }] }
        : { label: 'Legacy Resend account' },
  });
  const adoptedSites = await systemDb.transaction(async (tx) => {
    const adopted = new Map<number, Array<'send' | 'receive'>>();
    for (const site of sharedSites) {
      for (const direction of ['send', 'receive'] as const) {
        const inserted = await tx
          .insert(emailSiteChannels)
          .values({
            channelUid: newChannelUid(),
            orgId: input.orgId,
            siteId: site.id,
            direction,
            connectionId: connection.id,
            address: `support@${site.domain.toLowerCase()}`,
            domain: site.domain.toLowerCase(),
            status: 'draft',
            providerResourceJson: accountId ? { accountId } : null,
          })
          .onConflictDoNothing({
            target: [emailSiteChannels.siteId, emailSiteChannels.direction],
          })
          .returning({ id: emailSiteChannels.id });
        if (inserted.length > 0) {
          adopted.set(site.id, [...(adopted.get(site.id) ?? []), direction]);
        }
      }
    }
    return sharedSites.flatMap((site) => {
      const directions = adopted.get(site.id);
      return directions ? [{ id: site.id, domain: site.domain, directions }] : [];
    });
  });
  const channelCounts = adoptedSites.reduce(
    (counts, site) => {
      for (const direction of site.directions) counts[direction] += 1;
      return counts;
    },
    { send: 0, receive: 0 },
  );
  return {
    connection: presentEmailConnection(connection, channelCounts),
    adopted_sites: adoptedSites,
  };
}
