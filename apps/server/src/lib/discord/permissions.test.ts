import { describe, expect, test } from 'bun:test';
import {
  checkDiscordBotChannelPermissions,
  computeDiscordChannelPermissions,
  DISCORD_PERMISSION_BITS,
  REQUIRED_DISCORD_BOT_PERMISSIONS,
} from './permissions';

const GUILD_ID = '100000000000000001';
const BOT_ID = '200000000000000002';
const MOD_ROLE_ID = '300000000000000003';

const ALL_REQUIRED_BITS = REQUIRED_DISCORD_BOT_PERMISSIONS.reduce(
  (acc, name) => acc | DISCORD_PERMISSION_BITS[name],
  0n,
);

describe('Discord permission bitfield helpers', () => {
  test('verifies exact 7 required least-privilege bits and reports optional bits', () => {
    expect([...REQUIRED_DISCORD_BOT_PERMISSIONS]).toEqual([
      'VIEW_CHANNEL',
      'READ_MESSAGE_HISTORY',
      'SEND_MESSAGES',
      'SEND_MESSAGES_IN_THREADS',
      'MANAGE_MESSAGES',
      'MANAGE_THREADS',
      'MODERATE_MEMBERS',
    ]);

    const okReport = checkDiscordBotChannelPermissions({
      guildId: GUILD_ID,
      memberId: BOT_ID,
      memberRoleIds: [MOD_ROLE_ID],
      roles: [
        { id: GUILD_ID, permissions: DISCORD_PERMISSION_BITS.VIEW_CHANNEL.toString() },
        {
          id: MOD_ROLE_ID,
          permissions: (
            ALL_REQUIRED_BITS | DISCORD_PERMISSION_BITS.CREATE_PUBLIC_THREADS
          ).toString(),
        },
      ],
    });
    expect(okReport.ok).toBe(true);
    expect(okReport.hasAdministrator).toBe(false);
    expect(okReport.missingRequired).toEqual([]);
    expect(okReport.optionalPresent).toEqual(['CREATE_PUBLIC_THREADS']);
  });

  test('applies channel overwrite precedence: @everyone -> aggregated roles -> member', () => {
    const effective = computeDiscordChannelPermissions({
      guildId: GUILD_ID,
      memberId: BOT_ID,
      memberRoleIds: [MOD_ROLE_ID],
      roles: [{ id: GUILD_ID, permissions: ALL_REQUIRED_BITS.toString() }],
      overwrites: [
        // @everyone denies SEND_MESSAGES and MANAGE_MESSAGES
        {
          id: GUILD_ID,
          type: 0,
          allow: '0',
          deny: (
            DISCORD_PERMISSION_BITS.SEND_MESSAGES | DISCORD_PERMISSION_BITS.MANAGE_MESSAGES
          ).toString(),
        },
        // role re-allows SEND_MESSAGES only
        {
          id: MOD_ROLE_ID,
          type: 0,
          allow: DISCORD_PERMISSION_BITS.SEND_MESSAGES.toString(),
          deny: '0',
        },
        // member overwrite re-allows MANAGE_MESSAGES and denies MODERATE_MEMBERS
        {
          id: BOT_ID,
          type: 1,
          allow: DISCORD_PERMISSION_BITS.MANAGE_MESSAGES.toString(),
          deny: DISCORD_PERMISSION_BITS.MODERATE_MEMBERS.toString(),
        },
      ],
    });

    const report = checkDiscordBotChannelPermissions({
      guildId: GUILD_ID,
      memberId: BOT_ID,
      memberRoleIds: [MOD_ROLE_ID],
      roles: [{ id: GUILD_ID, permissions: ALL_REQUIRED_BITS.toString() }],
      overwrites: [
        {
          id: GUILD_ID,
          type: 0,
          allow: '0',
          deny: (
            DISCORD_PERMISSION_BITS.SEND_MESSAGES | DISCORD_PERMISSION_BITS.MANAGE_MESSAGES
          ).toString(),
        },
        {
          id: MOD_ROLE_ID,
          type: 0,
          allow: DISCORD_PERMISSION_BITS.SEND_MESSAGES.toString(),
          deny: '0',
        },
        {
          id: BOT_ID,
          type: 1,
          allow: DISCORD_PERMISSION_BITS.MANAGE_MESSAGES.toString(),
          deny: DISCORD_PERMISSION_BITS.MODERATE_MEMBERS.toString(),
        },
      ],
    });

    expect((effective & DISCORD_PERMISSION_BITS.SEND_MESSAGES) !== 0n).toBe(true);
    expect((effective & DISCORD_PERMISSION_BITS.MANAGE_MESSAGES) !== 0n).toBe(true);
    expect(report.ok).toBe(false);
    expect(report.missingRequired).toEqual(['MODERATE_MEMBERS']);
  });

  test('ADMINISTRATOR bypasses overwrites and reports hasAdministrator=true', () => {
    const report = checkDiscordBotChannelPermissions({
      guildId: GUILD_ID,
      memberId: BOT_ID,
      memberRoleIds: [MOD_ROLE_ID],
      roles: [
        { id: GUILD_ID, permissions: '0' },
        { id: MOD_ROLE_ID, permissions: DISCORD_PERMISSION_BITS.ADMINISTRATOR.toString() },
      ],
      overwrites: [{ id: GUILD_ID, type: 0, allow: '0', deny: ALL_REQUIRED_BITS.toString() }],
    });
    expect(report.ok).toBe(true);
    expect(report.hasAdministrator).toBe(true);
    expect(report.missingRequired).toEqual([]);
    expect(report.optionalPresent).toEqual(['BAN_MEMBERS', 'CREATE_PUBLIC_THREADS']);
    expect(
      (BigInt(report.permissionsBitfield) & DISCORD_PERMISSION_BITS.CREATE_PRIVATE_THREADS) !== 0n,
    ).toBe(true);
  });
});
