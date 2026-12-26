import { describe, expect, it } from 'bun:test';

import {
  domainFromEmail,
  emailChannelInputSchema,
  emailProvisionInputSchema,
  normalizeEmailAddress,
  normalizeEmailReturnTo,
} from './contracts';

describe('Email Integration v2 contracts', () => {
  it('normalizes addresses and derives the provider domain', () => {
    expect(normalizeEmailAddress('  Support@Example.COM ')).toBe('support@example.com');
    expect(domainFromEmail('Support@Mail.Example.COM')).toBe('mail.example.com');
  });

  it('keeps OAuth redirects inside the Arcops application', () => {
    expect(normalizeEmailReturnTo('/settings/integrations?tab=email')).toBe(
      '/settings/integrations?tab=email',
    );
    expect(normalizeEmailReturnTo('//example.com/steal')).toBe('/settings/integrations');
    expect(normalizeEmailReturnTo('https://example.com/steal')).toBe('/settings/integrations');
    expect(normalizeEmailReturnTo(`/${'x'.repeat(2_048)}`)).toBe('/settings/integrations');
  });

  it('requires a connection and a valid email address without accepting extra fields', () => {
    expect(
      emailChannelInputSchema.safeParse({
        connection_uid: 'epc_12345',
        address: 'support@example.com',
      }).success,
    ).toBe(true);
    expect(
      emailChannelInputSchema.safeParse({
        connection_uid: 'epc_12345',
        address: 'not-an-email',
      }).success,
    ).toBe(false);
    expect(
      emailChannelInputSchema.safeParse({
        connection_uid: 'epc_12345',
        address: 'support@example.com',
        credential: 'must-not-cross-the-boundary',
      }).success,
    ).toBe(false);
  });

  it('requires an explicit confirmation and a full sha256 plan hash', () => {
    const valid = { plan_hash: 'a'.repeat(64), plan_expires_at: '2026-08-01T12:10:00.000Z' };
    expect(emailProvisionInputSchema.safeParse({ ...valid, confirm: true }).success).toBe(true);
    expect(
      emailProvisionInputSchema.safeParse({ ...valid, confirm: true, replace_existing_route: true })
        .success,
    ).toBe(true);
    expect(emailProvisionInputSchema.safeParse({ ...valid, confirm: false }).success).toBe(false);
    expect(
      emailProvisionInputSchema.safeParse({ ...valid, plan_hash: 'short', confirm: true }).success,
    ).toBe(false);
    expect(
      emailProvisionInputSchema.safeParse({
        ...valid,
        plan_expires_at: 'not-a-date',
        confirm: true,
      }).success,
    ).toBe(false);
  });
});
