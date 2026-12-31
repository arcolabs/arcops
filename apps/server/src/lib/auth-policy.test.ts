import { describe, expect, test } from 'bun:test';

import {
  evaluateOrganizationSlugMutation,
  isBootstrapFirstAdminUser,
  isCanonicalOrgSlug,
  isReservedAdminOrgSlug,
  isSelfHostedMode,
  parsePlatformAdminBaIds,
  PLATFORM_ADMIN_ORG_ID_SETTING_KEY,
  readExplicitInviteAdminOrgSlug,
  readExplicitPlatformAdminOrgId,
  resolveCrossSubDomainCookiePolicy,
  shouldEnforceInviteOnly,
} from '@/lib/auth-policy';

describe('isSelfHostedMode', () => {
  test('returns true only for ARCOPS_SELF_HOSTED=1 or true', () => {
    expect(isSelfHostedMode({})).toBe(false);
    expect(isSelfHostedMode({ ARCOPS_SELF_HOSTED: '0' })).toBe(false);
    expect(isSelfHostedMode({ ARCOPS_SELF_HOSTED: 'false' })).toBe(false);
    expect(isSelfHostedMode({ ARCOPS_SELF_HOSTED: '1' })).toBe(true);
    expect(isSelfHostedMode({ ARCOPS_SELF_HOSTED: 'true' })).toBe(true);
  });
});

describe('resolveCrossSubDomainCookiePolicy', () => {
  test('defaults to host-only cookies when AUTH_COOKIE_DOMAIN is unset', () => {
    expect(
      resolveCrossSubDomainCookiePolicy({
        baseURL: 'https://arcops.cc',
        authCookieDomain: undefined,
        selfHosted: false,
      }),
    ).toEqual({ enabled: false });
  });

  test('forces host-only cookies in self-hosted mode even if AUTH_COOKIE_DOMAIN is set', () => {
    expect(
      resolveCrossSubDomainCookiePolicy({
        baseURL: 'https://ops.example.com',
        authCookieDomain: 'ops.example.com',
        selfHosted: true,
      }),
    ).toEqual({ enabled: false });
  });

  test('enables cross-subdomain cookies when configured domain matches baseURL host or parent', () => {
    expect(
      resolveCrossSubDomainCookiePolicy({
        baseURL: 'https://arcops.cc',
        authCookieDomain: 'arcops.cc',
        selfHosted: false,
      }),
    ).toEqual({ enabled: true, domain: 'arcops.cc' });

    expect(
      resolveCrossSubDomainCookiePolicy({
        baseURL: 'https://app.example.com:8443',
        authCookieDomain: '.EXAMPLE.COM',
        selfHosted: false,
      }),
    ).toEqual({ enabled: true, domain: 'example.com' });
  });

  test('disables cross-subdomain cookies when baseURL does not match configured domain', () => {
    expect(
      resolveCrossSubDomainCookiePolicy({
        baseURL: 'https://evil-arcops.cc',
        authCookieDomain: 'arcops.cc',
        selfHosted: false,
      }),
    ).toEqual({ enabled: false });
  });
});

describe('self-hosted first-admin bootstrap invite bypass', () => {
  test('bypasses INVITE_ONLY when self-hosted and user table is empty', () => {
    expect(
      shouldEnforceInviteOnly({
        inviteOnlyEnv: '1',
        selfHosted: true,
        hasExistingUsers: false,
      }),
    ).toBe(false);
  });

  test('enforces INVITE_ONLY once at least one user exists in self-hosted mode', () => {
    expect(
      shouldEnforceInviteOnly({
        inviteOnlyEnv: '1',
        selfHosted: true,
        hasExistingUsers: true,
      }),
    ).toBe(true);
  });

  test('enforces INVITE_ONLY even on empty user table when not self-hosted', () => {
    expect(
      shouldEnforceInviteOnly({
        inviteOnlyEnv: '1',
        selfHosted: false,
        hasExistingUsers: false,
      }),
    ).toBe(true);
  });

  test('leaves invite gate off when INVITE_ONLY is unset or 0', () => {
    expect(
      shouldEnforceInviteOnly({
        inviteOnlyEnv: undefined,
        selfHosted: true,
        hasExistingUsers: true,
      }),
    ).toBe(false);
    expect(
      shouldEnforceInviteOnly({
        inviteOnlyEnv: '0',
        selfHosted: false,
        hasExistingUsers: true,
      }),
    ).toBe(false);
  });

  test('identifies only the earliest self-hosted user as the bootstrap first admin', () => {
    expect(
      isBootstrapFirstAdminUser({
        selfHosted: true,
        userId: 'user-1',
        oldestUsers: [{ id: 'user-1' }],
      }),
    ).toBe(true);
    expect(
      isBootstrapFirstAdminUser({
        selfHosted: true,
        userId: 'user-2',
        oldestUsers: [{ id: 'user-1' }],
      }),
    ).toBe(false);
    expect(
      isBootstrapFirstAdminUser({
        selfHosted: false,
        userId: 'user-1',
        oldestUsers: [{ id: 'user-1' }],
      }),
    ).toBe(false);
  });
});

describe('platform admin env policy helpers', () => {
  test('uses stable app_settings key for persisted self-hosted platform admin org', () => {
    expect(PLATFORM_ADMIN_ORG_ID_SETTING_KEY).toBe('platform_admin_org_id');
  });

  test('parsePlatformAdminBaIds trims and ignores empty segments', () => {
    expect(parsePlatformAdminBaIds({})).toEqual([]);
    expect(parsePlatformAdminBaIds({ ARCOPS_PLATFORM_ADMIN_BA_IDS: ' , , ' })).toEqual([]);
    expect(
      parsePlatformAdminBaIds({ ARCOPS_PLATFORM_ADMIN_BA_IDS: ' user-a, user-b , ,user-c ' }),
    ).toEqual(['user-a', 'user-b', 'user-c']);
  });

  test('readExplicitPlatformAdminOrgId and readExplicitInviteAdminOrgSlug fail closed on blank values', () => {
    expect(readExplicitPlatformAdminOrgId({})).toBeNull();
    expect(readExplicitPlatformAdminOrgId({ PLATFORM_ADMIN_ORG_ID: '   ' })).toBeNull();
    expect(readExplicitPlatformAdminOrgId({ PLATFORM_ADMIN_ORG_ID: ' org-uuid-1 ' })).toBe(
      'org-uuid-1',
    );

    expect(readExplicitInviteAdminOrgSlug({})).toBeNull();
    expect(readExplicitInviteAdminOrgSlug({ INVITE_ADMIN_ORG_SLUG: '   ' })).toBeNull();
    expect(readExplicitInviteAdminOrgSlug({ INVITE_ADMIN_ORG_SLUG: ' Arco ' })).toBe('arco');
  });

  test('isReservedAdminOrgSlug blocks only explicitly configured INVITE_ADMIN_ORG_SLUG (case-insensitive)', () => {
    expect(isReservedAdminOrgSlug('arco-labs', {})).toBe(false);
    expect(isReservedAdminOrgSlug('arco', { INVITE_ADMIN_ORG_SLUG: '   ' })).toBe(false);
    expect(isReservedAdminOrgSlug('arco', { INVITE_ADMIN_ORG_SLUG: 'arco' })).toBe(true);
    expect(isReservedAdminOrgSlug('ARCO', { INVITE_ADMIN_ORG_SLUG: ' arco ' })).toBe(true);
    expect(isReservedAdminOrgSlug('arco-labs', { INVITE_ADMIN_ORG_SLUG: 'arco' })).toBe(false);
  });

  test('evaluateOrganizationSlugMutation enforces canonical slugs on create and immutability on update', () => {
    expect(isCanonicalOrgSlug('valid-org-1')).toBe(true);
    expect(isCanonicalOrgSlug('ARCO')).toBe(false);
    expect(isCanonicalOrgSlug('bad_slug')).toBe(false);

    expect(
      evaluateOrganizationSlugMutation({
        action: 'update',
        slug: undefined,
        env: { INVITE_ADMIN_ORG_SLUG: 'arco' },
      }),
    ).toEqual({ allowed: true });
    expect(
      evaluateOrganizationSlugMutation({
        action: 'update',
        slug: 'my-org',
        currentSlug: 'my-org',
        env: { INVITE_ADMIN_ORG_SLUG: 'arco' },
      }),
    ).toEqual({ allowed: true });
    expect(
      evaluateOrganizationSlugMutation({
        action: 'update',
        slug: 'arco',
        currentSlug: 'arco',
        env: { INVITE_ADMIN_ORG_SLUG: 'arco' },
      }),
    ).toEqual({ allowed: true });
    expect(
      evaluateOrganizationSlugMutation({
        action: 'update',
        slug: 'ARCO',
        currentSlug: 'my-org',
        env: { INVITE_ADMIN_ORG_SLUG: 'arco' },
      }),
    ).toMatchObject({ allowed: false, code: 'RESERVED_SLUG' });
    expect(
      evaluateOrganizationSlugMutation({
        action: 'update',
        slug: 'other-org',
        currentSlug: 'my-org',
        env: {},
      }),
    ).toMatchObject({ allowed: false, code: 'ORGANIZATION_SLUG_IMMUTABLE' });
    expect(
      evaluateOrganizationSlugMutation({
        action: 'create',
        slug: 'ARCO',
        env: { INVITE_ADMIN_ORG_SLUG: 'arco' },
      }),
    ).toMatchObject({ allowed: false, code: 'INVALID_ORG_SLUG' });
    expect(
      evaluateOrganizationSlugMutation({
        action: 'create',
        slug: 'arco',
        env: { INVITE_ADMIN_ORG_SLUG: 'arco' },
      }),
    ).toMatchObject({ allowed: false, code: 'RESERVED_SLUG' });
    expect(
      evaluateOrganizationSlugMutation({
        action: 'create',
        slug: 'normal-org',
        env: { INVITE_ADMIN_ORG_SLUG: 'arco' },
      }),
    ).toEqual({ allowed: true });
  });
});
