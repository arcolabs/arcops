import { describe, expect, it } from 'bun:test';

import { emailReceiveAddressInputSchema } from './contracts';
import {
  aggregateReceiveChannelStatus,
  authoritativeChannelDomain,
  isDomainLegalForSite,
  matchInboundRecipient,
  plusBaseAddress,
} from './addresses-core';

describe('Cloudflare subaddressing', () => {
  it('strips the first + suffix from the local part', () => {
    expect(plusBaseAddress('support+customer-123@example.com')).toBe('support@example.com');
    expect(plusBaseAddress('a+b+c@example.com')).toBe('a@example.com');
    expect(plusBaseAddress('support@example.com')).toBe('support@example.com');
    expect(plusBaseAddress('Support+Order@Example.COM')).toBe('support@example.com');
  });

  it('matches the exact configured address before falling back to the base', () => {
    const candidates = [
      { address: 'support@example.com' },
      { address: 'billing+archive@example.com' },
    ];
    // Explicitly configured plus address wins over the base fallback.
    expect(matchInboundRecipient('billing+archive@example.com', candidates)).toEqual({
      address: 'billing+archive@example.com',
      matchedBy: 'exact',
    });
    // Unconfigured tag falls back to the base address.
    expect(matchInboundRecipient('support+order-123@example.com', candidates)).toEqual({
      address: 'support@example.com',
      matchedBy: 'plus_fallback',
    });
    // No base candidate -> no match.
    expect(matchInboundRecipient('sales@example.com', candidates)).toBeNull();
    // A plain exact match never needs the fallback.
    expect(matchInboundRecipient('support@example.com', candidates)).toEqual({
      address: 'support@example.com',
      matchedBy: 'exact',
    });
  });
});

describe('site domain safety boundary', () => {
  it('only accepts domains that belong to the site', () => {
    expect(isDomainLegalForSite('example.com', 'example.com')).toBe(true);
    expect(isDomainLegalForSite('example.com', 'mail.example.com')).toBe(true);
    expect(isDomainLegalForSite('example.com', 'app.example.com')).toBe(true);
    expect(isDomainLegalForSite('app.example.com', 'example.com')).toBe(true);
    expect(isDomainLegalForSite('example.com', 'example.net')).toBe(false);
    expect(isDomainLegalForSite('example.com', 'notexample.com')).toBe(false);
  });

  it('derives the authoritative domain from the site for fresh channels', () => {
    expect(authoritativeChannelDomain({ siteDomain: 'example.com' })).toBe('example.com');
    expect(
      authoritativeChannelDomain({
        siteDomain: 'example.com',
        existingDomain: 'mail.example.com',
      }),
    ).toBe('mail.example.com');
    expect(
      authoritativeChannelDomain({
        siteDomain: 'example.com',
        existingDomain: 'foreign.com',
      }),
    ).toBe('example.com');
  });
});

describe('aggregate receiving channel status', () => {
  it('keeps the channel usable while any address is active', () => {
    expect(aggregateReceiveChannelStatus([{ status: 'active' }, { status: 'draft' }])).toBe(
      'active',
    );
    expect(aggregateReceiveChannelStatus([{ status: 'active' }, { status: 'error' }])).toBe(
      'active',
    );
  });

  it('only disables the channel when every address is disabled', () => {
    expect(aggregateReceiveChannelStatus([{ status: 'disabled' }])).toBe('disabled');
    expect(aggregateReceiveChannelStatus([{ status: 'disabled' }, { status: 'active' }])).toBe(
      'active',
    );
  });

  it('surfaces errors when no address is live', () => {
    expect(aggregateReceiveChannelStatus([{ status: 'error' }, { status: 'draft' }])).toBe('error');
    expect(aggregateReceiveChannelStatus([{ status: 'pending_provider' }])).toBe(
      'pending_provider',
    );
    expect(aggregateReceiveChannelStatus([])).toBe('draft');
  });
});

describe('receive address input contract', () => {
  it('accepts a local prefix and rejects full addresses or foreign domains', () => {
    expect(emailReceiveAddressInputSchema.safeParse({ local_part: 'legal' }).success).toBe(true);
    expect(
      emailReceiveAddressInputSchema.safeParse({ local_part: 'billing+archive' }).success,
    ).toBe(true);
    expect(
      emailReceiveAddressInputSchema.safeParse({ local_part: 'legal@example.com' }).success,
    ).toBe(false);
    expect(emailReceiveAddressInputSchema.safeParse({ local_part: 'has space' }).success).toBe(
      false,
    );
    expect(emailReceiveAddressInputSchema.safeParse({ address: 'legal@example.com' }).success).toBe(
      false,
    );
    expect(emailReceiveAddressInputSchema.safeParse({ local_part: '' }).success).toBe(false);
  });
});
