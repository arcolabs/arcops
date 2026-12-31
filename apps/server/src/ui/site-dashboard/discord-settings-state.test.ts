import { describe, expect, test } from 'bun:test';
import {
  discordBotConfigVersion,
  formatDiscordBotRoutingSummary,
  formatDiscordPermissionLabel,
  groupDiscordGuildChannels,
  isDiscordBotPermissionReportCurrent,
  parseDiscordSnowflakeInput,
  parseDiscordSnowflakeListInput,
  parseDiscordTermsInput,
  toggleStringId,
  validateDiscordTimingWindow,
} from './discord-settings-state';

describe('discord-settings-state', () => {
  test('validates and deduplicates Discord snowflake IDs', () => {
    expect(parseDiscordSnowflakeInput(' 123456789012345678 ', 'Guild ID')).toBe(
      '123456789012345678',
    );
    expect(() => parseDiscordSnowflakeInput('abc', 'Guild ID')).toThrow(/15-22 digit/);

    expect(
      parseDiscordSnowflakeListInput(
        '123456789012345678, 234567890123456789\n123456789012345678',
        'Public channels',
      ),
    ).toEqual(['123456789012345678', '234567890123456789']);
    expect(() => parseDiscordSnowflakeListInput('12345', 'Public channels')).toThrow(
      /Invalid Discord ID/,
    );
  });

  test('parses forbidden terms and validates timing windows', () => {
    expect(parseDiscordTermsInput('promo, free nitro\npromo ; scam')).toEqual([
      'promo',
      'free nitro',
      'scam',
    ]);
    expect(() => validateDiscordTimingWindow(5, 90)).not.toThrow();
    expect(() => validateDiscordTimingWindow(30, 90)).not.toThrow();
    expect(() => validateDiscordTimingWindow(4, 90)).toThrow(/5 and 300/);
    expect(() => validateDiscordTimingWindow(120, 60)).toThrow(/Max hold/);
    expect(() => validateDiscordTimingWindow(-1, 60)).toThrow(/5 and 300/);
  });

  test('tracks bot config version to invalidate stale permission reports', () => {
    const base = {
      id: 7,
      guild_id: '123456789012345678',
      updated_at: '2026-12-26T10:00:00.000Z',
      ticket_category_ids: ['111111111111111111'],
      forum_channel_ids: [],
      public_channel_ids: ['222222222222222222'],
      guard_only_channel_ids: [],
      ticket_panel_channel_id: null,
    };
    const v1 = discordBotConfigVersion(base);
    const v2 = discordBotConfigVersion({
      ...base,
      public_channel_ids: ['333333333333333333'],
    });
    expect(isDiscordBotPermissionReportCurrent({ version: v1, report: { channels: [] } }, v1)).toBe(
      true,
    );
    expect(isDiscordBotPermissionReportCurrent({ version: v1, report: { channels: [] } }, v2)).toBe(
      false,
    );
  });

  test('groups guild channels into categories, forums, and text channels sorted by position', () => {
    const grouped = groupDiscordGuildChannels([
      { id: '20', name: 'general', type: 0, parent_id: '10', position: 2 },
      { id: '10', name: 'Support', type: 4, parent_id: null, position: 1 },
      { id: '30', name: 'news', type: 5, parent_id: null, position: 0 },
      { id: '40', name: 'help-forum', type: 15, parent_id: '10', position: 3 },
      { id: '50', name: 'voice', type: 2, parent_id: null, position: 4 },
    ]);
    expect(grouped.categories.map((c) => c.id)).toEqual(['10']);
    expect(grouped.forums.map((c) => c.id)).toEqual(['40']);
    expect(grouped.textChannels.map((c) => c.id)).toEqual(['30', '20']);
  });

  test('toggles IDs and formats routing summary and permission labels', () => {
    expect(toggleStringId(['1', '2'], '2')).toEqual(['1']);
    expect(toggleStringId(['1'], '3')).toEqual(['1', '3']);
    expect(
      formatDiscordBotRoutingSummary({
        ticket_category_ids: ['1'],
        forum_channel_ids: [],
        public_channel_ids: ['2', '3'],
        guard_only_channel_ids: ['4'],
        staff_role_ids: ['5'],
        trusted_role_ids: [],
      }),
    ).toBe('1 ticket cat · 2 public ch · 1 guard-only · 1 staff role');
    expect(
      formatDiscordBotRoutingSummary({
        ticket_category_ids: [],
        forum_channel_ids: [],
        public_channel_ids: [],
        guard_only_channel_ids: [],
        staff_role_ids: [],
        trusted_role_ids: [],
      }),
    ).toBe('No channels selected yet');
    expect(formatDiscordPermissionLabel('SEND_MESSAGES_IN_THREADS')).toBe(
      'Send Messages In Threads',
    );
  });
});
