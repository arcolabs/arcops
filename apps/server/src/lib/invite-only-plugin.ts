import { inviteOnly, type InviteOnlyPluginOptions } from 'better-auth-invitation-only';

// Better Auth merges endpoint maps by key. The invite-only plugin reuses the
// organization plugin's createInvitation/listInvitations keys, which otherwise
// removes the workspace invitation routes while leaving both plugins enabled.
export function namespacedInviteOnly(options: InviteOnlyPluginOptions) {
  const plugin = inviteOnly(options);
  const { createInvitation, listInvitations, ...endpoints } = plugin.endpoints;

  return {
    ...plugin,
    endpoints: {
      ...endpoints,
      inviteOnlyCreateInvitation: createInvitation,
      inviteOnlyListInvitations: listInvitations,
    },
  };
}
