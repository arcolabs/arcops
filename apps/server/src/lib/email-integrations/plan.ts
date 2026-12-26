import crypto from 'node:crypto';

import type { EmailDnsRecord } from '@/db/schema';
import type { EmailDirection, EmailProviderName } from './contracts';

export type EmailProvisionPlan = {
  version: 1;
  channel_uid: string;
  connection_uid: string;
  provider: EmailProviderName;
  direction: EmailDirection;
  address: string;
  domain: string;
  provider_revision: Record<string, unknown>;
  proposed_writes: Array<{ operation: string; target: string; input?: Record<string, unknown> }>;
  dns_records: EmailDnsRecord[];
  conflicts: Array<{ code: string; message: string; details?: Record<string, unknown> }>;
  expires_at: string;
};

function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([key, item]) => [key, canonicalize(item)]),
    );
  }
  return value;
}

export function emailPlanHash(plan: EmailProvisionPlan): string {
  return crypto
    .createHash('sha256')
    .update(JSON.stringify(canonicalize(plan)))
    .digest('hex');
}

export function unresolvedEmailPlanConflicts(
  plan: EmailProvisionPlan,
  confirmation: { replaceExistingRoute?: boolean },
): EmailProvisionPlan['conflicts'] {
  return plan.conflicts.filter(
    (conflict) =>
      conflict.code !== 'cloudflare_address_rule_conflict' ||
      conflict.details?.resolution !== 'replace_existing_route' ||
      confirmation.replaceExistingRoute !== true,
  );
}
