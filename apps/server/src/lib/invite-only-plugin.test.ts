import { describe, expect, test } from 'bun:test';
import { organization } from 'better-auth/plugins';

import { namespacedInviteOnly } from '@/lib/invite-only-plugin';

describe('namespacedInviteOnly', () => {
  test('does not shadow organization invitation endpoints', () => {
    const organizationPlugin = organization({});
    const inviteOnlyPlugin = namespacedInviteOnly({});
    const organizationEndpointNames = Object.keys(organizationPlugin.endpoints);
    const inviteOnlyEndpointNames = Object.keys(inviteOnlyPlugin.endpoints);

    expect(
      organizationEndpointNames.filter((name) => inviteOnlyEndpointNames.includes(name)),
    ).toEqual([]);
    expect(organizationPlugin.endpoints.createInvitation.path).toBe('/organization/invite-member');
    expect(organizationPlugin.endpoints.listInvitations.path).toBe(
      '/organization/list-invitations',
    );
    expect(inviteOnlyPlugin.endpoints.inviteOnlyCreateInvitation.path).toBe('/invite-only/create');
    expect(inviteOnlyPlugin.endpoints.inviteOnlyListInvitations.path).toBe('/invite-only/list');
  });
});
