import { describe, expect, test } from 'bun:test';

import {
  buildCommunityModerationPolicyPatch,
  DEFAULT_COMMUNITY_MODERATION_POLICY,
  isCommunityModerationPolicyDirty,
  parseCommunityModerationPolicyFromRateLimits,
  validateCommunityModerationPolicyDraft,
} from './community-moderation-policy-state';

describe('community-moderation-policy-state', () => {
  test('returns default semi_auto policy when rate_limits_json key is absent', () => {
    expect(parseCommunityModerationPolicyFromRateLimits(null, 'telegram')).toEqual({
      policy: DEFAULT_COMMUNITY_MODERATION_POLICY,
      isCustom: false,
    });
    expect(parseCommunityModerationPolicyFromRateLimits({}, 'discord')).toEqual({
      policy: DEFAULT_COMMUNITY_MODERATION_POLICY,
      isCustom: false,
    });
  });

  test('parses and clamps telegram and discord policy shapes accurately', () => {
    const tg = parseCommunityModerationPolicyFromRateLimits(
      {
        telegramModeration: {
          mode: 'dry_run',
          piiAutoRedact: false,
          autoRestrictThreshold: 0.4,
          flagReviewThreshold: 0.99,
        },
      },
      'telegram',
    );
    expect(tg.isCustom).toBe(true);
    expect(tg.policy).toEqual({
      mode: 'dry_run',
      piiAutoRedact: false,
      autoThreshold: 0.8,
      flagReviewThreshold: 0.8,
    });

    const dc = parseCommunityModerationPolicyFromRateLimits(
      {
        discordModeration: {
          mode: 'off',
          piiAutoRedact: true,
          autoTimeoutThreshold: 0.92,
          flagReviewThreshold: 0.72,
        },
      },
      'discord',
    );
    expect(dc.isCustom).toBe(true);
    expect(dc.policy).toEqual({
      mode: 'off',
      piiAutoRedact: true,
      autoThreshold: 0.92,
      flagReviewThreshold: 0.72,
    });
  });

  test('validates bounds and builds channel-specific patches', () => {
    expect(() =>
      validateCommunityModerationPolicyDraft({
        mode: 'semi_auto',
        piiAutoRedact: true,
        autoThreshold: 0.79,
        flagReviewThreshold: 0.7,
      }),
    ).toThrow();
    expect(() =>
      validateCommunityModerationPolicyDraft({
        mode: 'semi_auto',
        piiAutoRedact: true,
        autoThreshold: 0.85,
        flagReviewThreshold: 0.9,
      }),
    ).toThrow();

    expect(
      buildCommunityModerationPolicyPatch('telegram', {
        mode: 'dry_run',
        piiAutoRedact: true,
        autoThreshold: 0.93,
        flagReviewThreshold: 0.74,
      }),
    ).toEqual({
      rateLimitsJson: {
        telegramModeration: {
          mode: 'dry_run',
          piiAutoRedact: true,
          autoRestrictThreshold: 0.93,
          flagReviewThreshold: 0.74,
        },
      },
    });

    expect(
      buildCommunityModerationPolicyPatch('discord', {
        mode: 'semi_auto',
        piiAutoRedact: false,
        autoThreshold: 0.95,
        flagReviewThreshold: 0.75,
      }),
    ).toEqual({
      rateLimitsJson: {
        discordModeration: {
          mode: 'semi_auto',
          piiAutoRedact: false,
          autoTimeoutThreshold: 0.95,
          flagReviewThreshold: 0.75,
        },
      },
    });
  });

  test('detects dirty state cleanly', () => {
    const base = { ...DEFAULT_COMMUNITY_MODERATION_POLICY };
    expect(isCommunityModerationPolicyDirty(base, base)).toBe(false);
    expect(isCommunityModerationPolicyDirty({ ...base, mode: 'dry_run' }, base)).toBe(true);
    expect(isCommunityModerationPolicyDirty({ ...base, piiAutoRedact: false }, base)).toBe(true);
    expect(isCommunityModerationPolicyDirty({ ...base, autoThreshold: 0.9 }, base)).toBe(true);
  });
});
