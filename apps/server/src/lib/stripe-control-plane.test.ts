import { beforeEach, describe, expect, it } from 'bun:test';

import {
  hashStripeClaimConfirmation,
  requiredStripeClaimConfirmationRoles,
  stripeClaimCandidateSetDigest,
  stripeAccountFingerprint,
  stripeIntegrationV2Enabled,
  StripeControlPlaneError,
} from './stripe-control-plane';

describe('Stripe v2 control-plane primitives', () => {
  beforeEach(() => {
    process.env.PROVIDER_FINGERPRINT_KEY = 'a'.repeat(64);
    delete process.env.STRIPE_INTEGRATION_V2_ENABLED;
  });

  it('derives a stable opaque account fingerprint', () => {
    const first = stripeAccountFingerprint('acct_123ABC');
    const second = stripeAccountFingerprint('acct_123ABC');
    expect(first).toBe(second);
    expect(first).toMatch(/^[a-f0-9]{64}$/);
    expect(first).not.toContain('acct_123ABC');
  });

  it('changes the fingerprint when the provider account changes', () => {
    expect(stripeAccountFingerprint('acct_first')).not.toBe(
      stripeAccountFingerprint('acct_second'),
    );
  });

  it('rejects a raw or malformed provider marker', () => {
    expect(() => stripeAccountFingerprint('acct_123/secret')).toThrow(StripeControlPlaneError);
    try {
      stripeAccountFingerprint('not-an-account');
    } catch (error) {
      expect(error).toBeInstanceOf(StripeControlPlaneError);
      expect((error as StripeControlPlaneError).code).toBe('credential_invalid');
    }
  });

  it('requires the dedicated fingerprint key', () => {
    delete process.env.PROVIDER_FINGERPRINT_KEY;
    expect(() => stripeAccountFingerprint('acct_123')).toThrow(StripeControlPlaneError);
  });

  it('keeps Stripe v2 behind an explicit rollback flag', () => {
    expect(stripeIntegrationV2Enabled()).toBe(false);
    process.env.STRIPE_INTEGRATION_V2_ENABLED = '1';
    expect(stripeIntegrationV2Enabled()).toBe(true);
    process.env.STRIPE_INTEGRATION_V2_ENABLED = '0';
    expect(stripeIntegrationV2Enabled()).toBe(false);
  });

  it('binds confirmation material to the intent role and candidate', () => {
    const target = hashStripeClaimConfirmation('intent-a', 'a'.repeat(24), 'target');
    expect(target).toMatch(/^[a-f0-9]{64}$/);
    expect(hashStripeClaimConfirmation('intent-a', 'a'.repeat(24), 'platform')).not.toBe(target);
    expect(hashStripeClaimConfirmation('intent-a', 'a'.repeat(24), 'candidate', 1)).not.toBe(
      hashStripeClaimConfirmation('intent-a', 'a'.repeat(24), 'candidate', 2),
    );
  });

  it('requires every party for transfer and every candidate for conflict resolution', () => {
    expect(requiredStripeClaimConfirmationRoles('transfer', 0)).toEqual([
      'source',
      'target',
      'platform',
    ]);
    expect(requiredStripeClaimConfirmationRoles('resolve_conflict', 2)).toEqual([
      'target',
      'platform',
      'candidate',
      'candidate',
    ]);
  });

  it('computes a canonical candidate-set CAS digest', () => {
    const first = stripeClaimCandidateSetDigest([
      { id: 2, orgId: 'org-b', observedClaimVersion: 3 },
      { id: 1, orgId: 'org-a', observedClaimVersion: 3 },
    ]);
    const reordered = stripeClaimCandidateSetDigest([
      { id: 1, orgId: 'org-a', observedClaimVersion: 3 },
      { id: 2, orgId: 'org-b', observedClaimVersion: 3 },
    ]);
    expect(first).toBe(reordered);
    expect(first).not.toBe(
      stripeClaimCandidateSetDigest([{ id: 1, orgId: 'org-a', observedClaimVersion: 4 }]),
    );
  });
});
