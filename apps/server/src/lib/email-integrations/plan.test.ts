import { describe, expect, it } from 'bun:test';

import { emailPlanHash, unresolvedEmailPlanConflicts, type EmailProvisionPlan } from './plan';

function plan(): EmailProvisionPlan {
  return {
    version: 1,
    channel_uid: 'esc_123',
    connection_uid: 'epc_123',
    provider: 'resend',
    direction: 'send',
    address: 'support@example.com',
    domain: 'example.com',
    provider_revision: {
      credential_version: 1,
      nested: { domain_status: 'pending', domain_id: null },
    },
    proposed_writes: [{ operation: 'resend.domain.create', target: 'example.com' }],
    dns_records: [],
    conflicts: [],
    expires_at: '2026-08-01T12:10:00.000Z',
  };
}

describe('email provisioning plan hash', () => {
  it('is stable across object key ordering', () => {
    const first = plan();
    const reordered = {
      ...first,
      provider_revision: {
        nested: { domain_id: null, domain_status: 'pending' },
        credential_version: 1,
      },
    };
    expect(emailPlanHash(first)).toBe(emailPlanHash(reordered));
  });

  it('changes when provider state, writes, or expiry changes', () => {
    const first = plan();
    expect(
      emailPlanHash({
        ...first,
        provider_revision: { ...first.provider_revision, credential_version: 2 },
      }),
    ).not.toBe(emailPlanHash(first));
    expect(emailPlanHash({ ...first, proposed_writes: [] })).not.toBe(emailPlanHash(first));
    expect(emailPlanHash({ ...first, expires_at: '2026-08-01T12:20:00.000Z' })).not.toBe(
      emailPlanHash(first),
    );
  });

  it('resolves only an explicitly confirmed Cloudflare route replacement', () => {
    const replaceable = {
      ...plan(),
      provider: 'cloudflare_email' as const,
      conflicts: [
        {
          code: 'cloudflare_address_rule_conflict',
          message: 'Existing route',
          details: { resolution: 'replace_existing_route' },
        },
      ],
    };
    expect(unresolvedEmailPlanConflicts(replaceable, {})).toHaveLength(1);
    expect(unresolvedEmailPlanConflicts(replaceable, { replaceExistingRoute: true })).toHaveLength(
      0,
    );
    expect(
      unresolvedEmailPlanConflicts(
        {
          ...replaceable,
          conflicts: [{ code: 'resend_existing_mx_conflict', message: 'Existing MX' }],
        },
        { replaceExistingRoute: true },
      ),
    ).toHaveLength(1);
  });
});
