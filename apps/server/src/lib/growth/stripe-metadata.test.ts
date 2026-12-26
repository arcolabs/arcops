import { describe, expect, it } from 'bun:test';
import { parseStripeGrowthIdentityMetadata } from './stripe-metadata';

describe('Stripe growth identity metadata', () => {
  it('trims bounded identity fields', () => {
    expect(
      parseStripeGrowthIdentityMetadata({
        arcops_user_id: ' user_42 ',
        arcops_account_id: ' acct_7 ',
        arcops_account_name: ' Acme ',
        arcops_plan: ' pro ',
      }),
    ).toEqual({
      userExternalId: 'user_42',
      accountExternalId: 'acct_7',
      accountName: 'Acme',
      accountPlan: 'pro',
    });
  });

  it('ignores empty or oversized optional metadata instead of poisoning reconciliation', () => {
    expect(
      parseStripeGrowthIdentityMetadata({
        arcops_user_id: 'x'.repeat(201),
        arcops_account_id: ' ',
        arcops_account_name: 'orphaned name',
        arcops_plan: 'y'.repeat(101),
      }),
    ).toEqual({
      userExternalId: null,
      accountExternalId: null,
      accountName: null,
      accountPlan: null,
    });
  });
});
