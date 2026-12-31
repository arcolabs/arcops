import { describe, expect, test } from 'bun:test';
import {
  formatTelegramIdList,
  formatTelegramTerms,
  isTelegramBotPermissionReportCurrent,
  parseTelegramIdListInput,
  parseTelegramTermsInput,
  telegramBotConfigVersion,
  telegramBotPrivacyReadyForGroups,
  validateTelegramTimingWindow,
} from './telegram-settings-state';

describe('parseTelegramIdListInput', () => {
  test('parses positive, negative, and comma/whitespace-separated integer IDs', () => {
    expect(
      parseTelegramIdListInput('-1001234567890, 99887766\n-1001234567890', 'Allowed chat IDs'),
    ).toEqual([-1001234567890, 99887766]);
    expect(parseTelegramIdListInput('', 'Allowed chat IDs')).toEqual([]);
  });

  test('rejects invalid or zero IDs', () => {
    expect(() => parseTelegramIdListInput('-100abc', 'Allowed chat IDs')).toThrow(
      'Allowed chat IDs must contain valid integer IDs',
    );
    expect(() => parseTelegramIdListInput('0', 'Admin user IDs')).toThrow(
      'Admin user IDs must contain non-zero safe integer IDs',
    );
  });
});

describe('parseTelegramTermsInput & formatting', () => {
  test('deduplicates trimmed forbidden terms and formats lists cleanly', () => {
    expect(parseTelegramTermsInput('internal-v1,  secret_vendor \n internal-v1')).toEqual([
      'internal-v1',
      'secret_vendor',
    ]);
    expect(formatTelegramIdList([-1001, 42])).toBe('-1001, 42');
    expect(formatTelegramTerms(['foo', 'bar'])).toBe('foo, bar');
  });
});

describe('validateTelegramTimingWindow', () => {
  test('accepts valid bounds and rejects out-of-range windows', () => {
    expect(() => validateTelegramTimingWindow(45, 120)).not.toThrow();
    expect(() => validateTelegramTimingWindow(4, 120)).toThrow();
    expect(() => validateTelegramTimingWindow(60, 30)).toThrow();
    expect(() => validateTelegramTimingWindow(60, 601)).toThrow();
  });
});

describe('telegramBotPrivacyReadyForGroups', () => {
  test('flags Privacy Mode ON when negative group chat IDs are configured', () => {
    const blocked = telegramBotPrivacyReadyForGroups({
      can_read_all_group_messages: false,
      allowed_chat_ids: [-100123456],
    });
    expect(blocked.monitorsGroups).toBe(true);
    expect(blocked.ready).toBe(false);

    const dmOnly = telegramBotPrivacyReadyForGroups({
      can_read_all_group_messages: false,
      allowed_chat_ids: [],
    });
    expect(dmOnly.monitorsGroups).toBe(false);
    expect(dmOnly.ready).toBe(true);

    const ready = telegramBotPrivacyReadyForGroups({
      can_read_all_group_messages: true,
      allowed_chat_ids: [-100123456],
    });
    expect(ready.ready).toBe(true);
  });
});

describe('telegramBotConfigVersion & permission freshness', () => {
  test('invalidates cached permission report when allowed_chat_ids or updated_at changes', () => {
    const v1 = telegramBotConfigVersion({
      id: 7,
      updated_at: '2026-12-26T00:00:00.000Z',
      allowed_chat_ids: [-100111],
    });
    const entry = { version: v1, report: { chats: [{ chat_id: -100111, ok: true }] } };
    expect(isTelegramBotPermissionReportCurrent(entry, v1)).toBe(true);

    const v2 = telegramBotConfigVersion({
      id: 7,
      updated_at: '2026-12-26T00:00:00.000Z',
      allowed_chat_ids: [-100222],
    });
    expect(isTelegramBotPermissionReportCurrent(entry, v2)).toBe(false);

    const v3 = telegramBotConfigVersion({
      id: 7,
      updated_at: '2026-12-26T00:05:00.000Z',
      allowed_chat_ids: [-100111],
    });
    expect(isTelegramBotPermissionReportCurrent(entry, v3)).toBe(false);
    expect(isTelegramBotPermissionReportCurrent(undefined, v1)).toBe(false);
  });
});
