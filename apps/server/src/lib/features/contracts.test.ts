import { afterEach, describe, expect, test } from 'bun:test';

import {
  canonicalFeatureKey,
  devBypassEnabled,
  featureGrantKeys,
  featureKillSwitchOn,
  FEATURE_KEYS,
  isFeatureKey,
  isSelfHosted,
  productionFeatureDefaultEnabled,
  selfHostedFeatureDefaultEnabled,
} from '@/lib/features/contracts';

// The resolver reads process.env per-call (so ops can flip a kill-switch
// without a redeploy), which means these tests mutate and restore env inline.
const SAVED = {
  NODE_ENV: process.env.NODE_ENV,
  ARCOPS_SELF_HOSTED: process.env.ARCOPS_SELF_HOSTED,
  FEATURES_DEV_BYPASS: process.env.FEATURES_DEV_BYPASS,
  FEATURES_REQUIRE_GRANT: process.env.FEATURES_REQUIRE_GRANT,
  INBOX_EMPLOYEE_ENABLED: process.env.INBOX_EMPLOYEE_ENABLED,
  UNIFIED_INBOX_ENABLED: process.env.UNIFIED_INBOX_ENABLED,
};

afterEach(() => {
  for (const [key, value] of Object.entries(SAVED)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

function asProduction() {
  process.env.NODE_ENV = 'production';
}
function asDevelopment() {
  process.env.NODE_ENV = 'test';
}

describe('feature key registry', () => {
  test('unified_inbox and legacy inbox_employee are registered keys and validate', () => {
    expect(FEATURE_KEYS).toContain('unified_inbox');
    expect(FEATURE_KEYS).toContain('inbox_employee');
    expect(isFeatureKey('unified_inbox')).toBe(true);
    expect(isFeatureKey('inbox_employee')).toBe(true);
    expect(isFeatureKey('seo_employee')).toBe(false);
    expect(isFeatureKey(undefined)).toBe(false);
    expect(canonicalFeatureKey('inbox_employee')).toBe('unified_inbox');
    expect(canonicalFeatureKey('unified_inbox')).toBe('unified_inbox');
    expect(featureGrantKeys('unified_inbox')).toEqual(['unified_inbox', 'inbox_employee']);
    expect(featureGrantKeys('inbox_employee')).toEqual(['inbox_employee', 'unified_inbox']);
  });
});

describe('kill-switch', () => {
  test('explicit env=1 turns the feature on in production', () => {
    asProduction();
    delete process.env.ARCOPS_SELF_HOSTED;
    process.env.INBOX_EMPLOYEE_ENABLED = '1';
    expect(featureKillSwitchOn('inbox_employee')).toBe(true);
    expect(featureKillSwitchOn('unified_inbox')).toBe(true);
  });

  test('explicit env=0 turns the feature off in production', () => {
    asProduction();
    delete process.env.ARCOPS_SELF_HOSTED;
    process.env.INBOX_EMPLOYEE_ENABLED = '0';
    expect(featureKillSwitchOn('inbox_employee')).toBe(false);
    expect(featureKillSwitchOn('unified_inbox')).toBe(false);
  });

  test('production default when the env is unset is ON for unified_inbox', () => {
    asProduction();
    delete process.env.ARCOPS_SELF_HOSTED;
    delete process.env.FEATURES_REQUIRE_GRANT;
    delete process.env.INBOX_EMPLOYEE_ENABLED;
    delete process.env.UNIFIED_INBOX_ENABLED;
    expect(featureKillSwitchOn('inbox_employee')).toBe(true);
    expect(featureKillSwitchOn('unified_inbox')).toBe(true);
    expect(productionFeatureDefaultEnabled('unified_inbox')).toBe(true);
    expect(productionFeatureDefaultEnabled('inbox_employee')).toBe(true);
  });

  test('explicit UNIFIED_INBOX_ENABLED=0 disables in cloud production', () => {
    asProduction();
    delete process.env.ARCOPS_SELF_HOSTED;
    process.env.UNIFIED_INBOX_ENABLED = '0';
    expect(featureKillSwitchOn('unified_inbox')).toBe(false);
    expect(featureKillSwitchOn('inbox_employee')).toBe(false);
  });

  test('FEATURES_REQUIRE_GRANT=1 suppresses production default-on while keeping kill-switch on', () => {
    asProduction();
    delete process.env.ARCOPS_SELF_HOSTED;
    delete process.env.UNIFIED_INBOX_ENABLED;
    delete process.env.INBOX_EMPLOYEE_ENABLED;
    process.env.FEATURES_REQUIRE_GRANT = '1';
    expect(featureKillSwitchOn('unified_inbox')).toBe(true);
    expect(productionFeatureDefaultEnabled('unified_inbox')).toBe(false);
    expect(productionFeatureDefaultEnabled('inbox_employee')).toBe(false);
  });

  test('ARCOPS_SELF_HOSTED=1 defaults unified_inbox ON even in production', () => {
    asProduction();
    process.env.ARCOPS_SELF_HOSTED = '1';
    delete process.env.INBOX_EMPLOYEE_ENABLED;
    delete process.env.UNIFIED_INBOX_ENABLED;
    expect(isSelfHosted()).toBe(true);
    expect(featureKillSwitchOn('unified_inbox')).toBe(true);
    expect(featureKillSwitchOn('inbox_employee')).toBe(true);
    expect(selfHostedFeatureDefaultEnabled('unified_inbox')).toBe(true);
    expect(selfHostedFeatureDefaultEnabled('inbox_employee')).toBe(true);
  });

  test('explicit UNIFIED_INBOX_ENABLED=0 still overrides ARCOPS_SELF_HOSTED=1', () => {
    asProduction();
    process.env.ARCOPS_SELF_HOSTED = '1';
    process.env.UNIFIED_INBOX_ENABLED = '0';
    expect(featureKillSwitchOn('unified_inbox')).toBe(false);
  });

  test('development default when the env is unset is ON', () => {
    asDevelopment();
    delete process.env.ARCOPS_SELF_HOSTED;
    delete process.env.INBOX_EMPLOYEE_ENABLED;
    delete process.env.UNIFIED_INBOX_ENABLED;
    expect(featureKillSwitchOn('inbox_employee')).toBe(true);
    expect(featureKillSwitchOn('unified_inbox')).toBe(true);
  });
});

describe('dev bypass', () => {
  test('active by default outside production', () => {
    asDevelopment();
    delete process.env.FEATURES_DEV_BYPASS;
    expect(devBypassEnabled()).toBe(true);
  });

  test('explicitly disabled outside production with =0', () => {
    asDevelopment();
    process.env.FEATURES_DEV_BYPASS = '0';
    expect(devBypassEnabled()).toBe(false);
  });

  test('NEVER active in production, even forced to =1', () => {
    asProduction();
    process.env.FEATURES_DEV_BYPASS = '1';
    expect(devBypassEnabled()).toBe(false);
  });
});
