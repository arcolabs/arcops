import { describe, expect, test } from 'bun:test';

import { organizationRoles } from '@/lib/org-access';

describe('organizationRoles', () => {
  test('keeps owner and admin workspace management permissions', () => {
    expect(organizationRoles.owner.authorize({ invitation: ['create'] }).success).toBe(true);
    expect(organizationRoles.admin.authorize({ invitation: ['create'] }).success).toBe(true);
    expect(organizationRoles.member.authorize({ invitation: ['create'] }).success).toBe(false);
  });

  test('adds the intended API key permissions to every role', () => {
    expect(organizationRoles.owner.authorize({ apiKey: ['create', 'delete'] }).success).toBe(true);
    expect(organizationRoles.admin.authorize({ apiKey: ['create', 'delete'] }).success).toBe(true);
    expect(organizationRoles.member.authorize({ apiKey: ['create'] }).success).toBe(true);
    expect(organizationRoles.member.authorize({ apiKey: ['delete'] }).success).toBe(false);
  });
});
