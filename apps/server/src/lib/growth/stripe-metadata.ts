import type Stripe from 'stripe';

export type StripeGrowthIdentityMetadata = {
  userExternalId: string | null;
  accountExternalId: string | null;
  accountName: string | null;
  accountPlan: string | null;
};

function boundedMetadataValue(
  metadata: Stripe.Metadata | null | undefined,
  key: string,
  maxLength: number,
): string | null {
  const value = metadata?.[key]?.trim();
  if (!value || value.length > maxLength) return null;
  return value;
}

// Stripe metadata crosses a system boundary even though the webhook itself is
// trusted. Invalid optional growth fields are ignored so a malformed handoff
// cannot poison the durable identity graph or make Stripe reconciliation retry
// forever.
export function parseStripeGrowthIdentityMetadata(
  metadata: Stripe.Metadata | null | undefined,
): StripeGrowthIdentityMetadata {
  const accountExternalId = boundedMetadataValue(metadata, 'arcops_account_id', 200);
  return {
    userExternalId: boundedMetadataValue(metadata, 'arcops_user_id', 200),
    accountExternalId,
    accountName: accountExternalId
      ? boundedMetadataValue(metadata, 'arcops_account_name', 200)
      : null,
    accountPlan: accountExternalId ? boundedMetadataValue(metadata, 'arcops_plan', 100) : null,
  };
}
