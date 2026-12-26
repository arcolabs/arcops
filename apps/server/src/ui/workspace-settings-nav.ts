export const WORKSPACE_SETTINGS_SECTIONS = [
  { value: 'general', label: 'Workspace', path: '/settings/general' },
  { value: 'members', label: 'Members', path: '/settings/members' },
  { value: 'integrations', label: 'Integrations', path: '/settings/integrations' },
  { value: 'destinations', label: 'Destinations', path: '/settings/destinations' },
  { value: 'api-keys', label: 'Agent access', path: '/settings/api-keys' },
  { value: 'billing', label: 'Billing', path: '/settings/billing' },
  { value: 'audit', label: 'Activity', path: '/settings/audit' },
] as const;

export type WorkspaceSettingsSection = (typeof WORKSPACE_SETTINGS_SECTIONS)[number]['value'];

export function isWorkspaceSettingsSection(value: string): value is WorkspaceSettingsSection {
  return WORKSPACE_SETTINGS_SECTIONS.some((section) => section.value === value);
}

export function workspaceSettingsSection(pathname: string): WorkspaceSettingsSection {
  if (pathname.startsWith('/settings/integrations')) return 'integrations';
  if (pathname.startsWith('/settings/destinations')) return 'destinations';
  return WORKSPACE_SETTINGS_SECTIONS.find(({ path }) => pathname === path)?.value ?? 'general';
}
