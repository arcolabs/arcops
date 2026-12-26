import { describe, expect, it } from 'bun:test';

import {
  INTEGRATION_ENUM_REGISTRY,
  integrationBindingStatusSchema,
  integrationErrorCodeSchema,
  integrationGrantStatusSchema,
} from './contracts';

describe('integration control-plane shared contracts', () => {
  it('keeps every registry vocabulary internally unique', () => {
    for (const [name, values] of Object.entries(INTEGRATION_ENUM_REGISTRY)) {
      expect(new Set(values).size, name).toBe(values.length);
    }
  });

  it('exposes frozen lifecycle and error strings through schemas', () => {
    expect(integrationGrantStatusSchema.parse('revocation_failed')).toBe('revocation_failed');
    expect(integrationBindingStatusSchema.parse('provisioning')).toBe('provisioning');
    expect(integrationErrorCodeSchema.parse('provider_console_required')).toBe(
      'provider_console_required',
    );
    expect(integrationGrantStatusSchema.safeParse('healthy').success).toBe(false);
  });
});
