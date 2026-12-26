import { afterEach, describe, expect, test } from 'bun:test';

process.env.DATABASE_URL ||= 'postgresql://selfhost-decouple-test@127.0.0.1:1/test';

const SAVED = {
  ARCOPS_SELF_HOSTED: process.env.ARCOPS_SELF_HOSTED,
  ARCOPS_BILLING_ENFORCEMENT_ENABLED: process.env.ARCOPS_BILLING_ENFORCEMENT_ENABLED,
  ARCOPS_CHECKOUT_ENABLED: process.env.ARCOPS_CHECKOUT_ENABLED,
};

afterEach(() => {
  for (const [key, value] of Object.entries(SAVED)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

describe('self-hosted billing decoupling', () => {
  test('assertWorkspaceCapability allows all core capabilities when ARCOPS_SELF_HOSTED=1 even if billing enforcement env is set', async () => {
    process.env.ARCOPS_SELF_HOSTED = '1';
    process.env.ARCOPS_BILLING_ENFORCEMENT_ENABLED = '1';
    process.env.ARCOPS_CHECKOUT_ENABLED = '1';

    const { assertWorkspaceCapability } = await import('./service');

    for (const capability of [
      'add_product',
      'outbound_email_send',
      'custom_email_domain',
      'dataforseo_research',
      'x_api_publish',
      'mika_execution',
    ] as const) {
      const decision = await assertWorkspaceCapability('org-selfhost', capability);
      expect(decision.allowed).toBe(true);
    }
  });
});
