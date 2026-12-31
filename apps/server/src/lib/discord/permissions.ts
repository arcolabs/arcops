// Discord permission bitfield helpers (BigInt) for least-privilege verification.
// Computes effective channel permissions from guild roles + channel overwrites
// following Discord's documented resolution order:
//   base (@everyone | member roles) -> @everyone overwrite -> role overwrites -> member overwrite.

export const DISCORD_PERMISSION_BITS = {
  BAN_MEMBERS: 1n << 2n,
  ADMINISTRATOR: 1n << 3n,
  VIEW_CHANNEL: 1n << 10n,
  SEND_MESSAGES: 1n << 11n,
  MANAGE_MESSAGES: 1n << 13n,
  READ_MESSAGE_HISTORY: 1n << 16n,
  MANAGE_THREADS: 1n << 34n,
  CREATE_PUBLIC_THREADS: 1n << 35n,
  CREATE_PRIVATE_THREADS: 1n << 36n,
  SEND_MESSAGES_IN_THREADS: 1n << 38n,
  MODERATE_MEMBERS: 1n << 40n,
} as const;

export type DiscordPermissionName = keyof typeof DISCORD_PERMISSION_BITS;

export const REQUIRED_DISCORD_BOT_PERMISSIONS = [
  'VIEW_CHANNEL',
  'READ_MESSAGE_HISTORY',
  'SEND_MESSAGES',
  'SEND_MESSAGES_IN_THREADS',
  'MANAGE_MESSAGES',
  'MANAGE_THREADS',
  'MODERATE_MEMBERS',
] as const satisfies readonly DiscordPermissionName[];

export const TICKET_PANEL_REQUIRED_DISCORD_PERMISSIONS = [
  'VIEW_CHANNEL',
  'SEND_MESSAGES',
  'CREATE_PRIVATE_THREADS',
  'SEND_MESSAGES_IN_THREADS',
  'MANAGE_THREADS',
  'READ_MESSAGE_HISTORY',
] as const satisfies readonly DiscordPermissionName[];

export const OPTIONAL_DISCORD_BOT_PERMISSIONS = [
  'BAN_MEMBERS',
  'CREATE_PUBLIC_THREADS',
] as const satisfies readonly DiscordPermissionName[];

export type DiscordRoleLike = {
  id: string;
  permissions: string | bigint;
};

export type DiscordPermissionOverwriteLike = {
  id: string;
  // 0 = role, 1 = member (Discord REST v10 numeric overwrite type)
  type: 0 | 1 | number;
  allow: string | bigint;
  deny: string | bigint;
};

const ALL_DISCORD_PERMISSIONS = [
  ...REQUIRED_DISCORD_BOT_PERMISSIONS,
  ...TICKET_PANEL_REQUIRED_DISCORD_PERMISSIONS,
  ...OPTIONAL_DISCORD_BOT_PERMISSIONS,
].reduce((acc, name) => acc | DISCORD_PERMISSION_BITS[name], DISCORD_PERMISSION_BITS.ADMINISTRATOR);

function toBigIntBits(raw: string | bigint | null | undefined): bigint {
  if (typeof raw === 'bigint') return raw >= 0n ? raw : 0n;
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed || !/^\d+$/.test(trimmed)) return 0n;
    return BigInt(trimmed);
  }
  return 0n;
}

export function hasDiscordPermission(bits: bigint, permission: DiscordPermissionName): boolean {
  if ((bits & DISCORD_PERMISSION_BITS.ADMINISTRATOR) === DISCORD_PERMISSION_BITS.ADMINISTRATOR) {
    return true;
  }
  const flag = DISCORD_PERMISSION_BITS[permission];
  return (bits & flag) === flag;
}

export function computeDiscordBasePermissions(params: {
  guildId: string;
  memberRoleIds: readonly string[];
  roles: readonly DiscordRoleLike[];
  isOwner?: boolean;
}): bigint {
  if (params.isOwner) return ALL_DISCORD_PERMISSIONS;

  const roleMap = new Map<string, bigint>();
  for (const role of params.roles) {
    roleMap.set(role.id, toBigIntBits(role.permissions));
  }

  let permissions = roleMap.get(params.guildId) ?? 0n;
  for (const roleId of params.memberRoleIds) {
    permissions |= roleMap.get(roleId) ?? 0n;
  }

  if (
    (permissions & DISCORD_PERMISSION_BITS.ADMINISTRATOR) ===
    DISCORD_PERMISSION_BITS.ADMINISTRATOR
  ) {
    return ALL_DISCORD_PERMISSIONS;
  }
  return permissions;
}

export function computeDiscordChannelPermissions(params: {
  guildId: string;
  memberId: string;
  memberRoleIds: readonly string[];
  roles: readonly DiscordRoleLike[];
  overwrites?: readonly DiscordPermissionOverwriteLike[];
  isOwner?: boolean;
}): bigint {
  let permissions = computeDiscordBasePermissions({
    guildId: params.guildId,
    memberRoleIds: params.memberRoleIds,
    roles: params.roles,
    isOwner: params.isOwner,
  });

  if (
    (permissions & DISCORD_PERMISSION_BITS.ADMINISTRATOR) ===
    DISCORD_PERMISSION_BITS.ADMINISTRATOR
  ) {
    return ALL_DISCORD_PERMISSIONS;
  }

  const overwrites = params.overwrites ?? [];
  const memberRoleSet = new Set(params.memberRoleIds);

  // 1. Apply @everyone overwrite (overwrite id matches guildId).
  const everyoneOverwrite = overwrites.find((o) => o.id === params.guildId);
  if (everyoneOverwrite) {
    permissions &= ~toBigIntBits(everyoneOverwrite.deny);
    permissions |= toBigIntBits(everyoneOverwrite.allow);
  }

  // 2. Apply aggregated role overwrites for all roles held by the member.
  let roleAllow = 0n;
  let roleDeny = 0n;
  for (const overwrite of overwrites) {
    if (overwrite.id === params.guildId) continue;
    if (overwrite.type === 0 && memberRoleSet.has(overwrite.id)) {
      roleAllow |= toBigIntBits(overwrite.allow);
      roleDeny |= toBigIntBits(overwrite.deny);
    }
  }
  permissions &= ~roleDeny;
  permissions |= roleAllow;

  // 3. Apply member-specific overwrite (highest precedence).
  const memberOverwrite = overwrites.find((o) => o.type === 1 && o.id === params.memberId);
  if (memberOverwrite) {
    permissions &= ~toBigIntBits(memberOverwrite.deny);
    permissions |= toBigIntBits(memberOverwrite.allow);
  }

  return permissions;
}

export interface DiscordChannelPermissionReport {
  ok: boolean;
  permissionsBitfield: string;
  hasAdministrator: boolean;
  missingRequired: DiscordPermissionName[];
  optionalPresent: DiscordPermissionName[];
}

export function checkDiscordBotChannelPermissions(params: {
  guildId: string;
  memberId: string;
  memberRoleIds: readonly string[];
  roles: readonly DiscordRoleLike[];
  overwrites?: readonly DiscordPermissionOverwriteLike[];
  isOwner?: boolean;
  requiredPermissions?: readonly DiscordPermissionName[];
}): DiscordChannelPermissionReport {
  const effective = computeDiscordChannelPermissions(params);
  const hasAdministrator =
    (effective & DISCORD_PERMISSION_BITS.ADMINISTRATOR) === DISCORD_PERMISSION_BITS.ADMINISTRATOR;

  const requiredList = params.requiredPermissions ?? REQUIRED_DISCORD_BOT_PERMISSIONS;
  const missingRequired: DiscordPermissionName[] = [];
  for (const perm of requiredList) {
    if (!hasDiscordPermission(effective, perm)) {
      missingRequired.push(perm);
    }
  }

  const optionalPresent: DiscordPermissionName[] = [];
  for (const perm of OPTIONAL_DISCORD_BOT_PERMISSIONS) {
    if (hasDiscordPermission(effective, perm)) {
      optionalPresent.push(perm);
    }
  }

  return {
    ok: missingRequired.length === 0,
    permissionsBitfield: effective.toString(),
    hasAdministrator,
    missingRequired,
    optionalPresent,
  };
}
