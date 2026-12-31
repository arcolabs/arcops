import { describe, expect, mock, test } from 'bun:test';

mock.module('@/db/client', () => ({ db: {} }));

const { validateSiteAgentPolicyPatch } = await import('./site-agent-policy');

describe('validateSiteAgentPolicyPatch community moderation keys', () => {
  test('accepts valid telegramModeration and discordModeration patches', () => {
    expect(
      validateSiteAgentPolicyPatch({
        rateLimitsJson: {
          telegramModeration: {
            mode: 'dry_run',
            piiAutoRedact: true,
            autoRestrictThreshold: 0.95,
            flagReviewThreshold: 0.75,
          },
          discordModeration: {
            mode: 'semi_auto',
            piiAutoRedact: false,
            autoTimeoutThreshold: 0.9,
            flagReviewThreshold: 0.9,
          },
        },
      }),
    ).toEqual({ ok: true });

    expect(
      validateSiteAgentPolicyPatch({
        rateLimitsJson: {
          telegramModeration: { mode: 'off' },
          discordModeration: { piiAutoRedact: true },
        },
      }),
    ).toEqual({ ok: true });
  });

  test('rejects invalid shapes, modes, booleans, and threshold bounds', () => {
    expect(
      validateSiteAgentPolicyPatch({
        rateLimitsJson: { telegramModeration: 'semi_auto' },
      }).ok,
    ).toBe(false);
    expect(
      validateSiteAgentPolicyPatch({
        rateLimitsJson: { discordModeration: { mode: 'auto_ban' } },
      }).ok,
    ).toBe(false);
    expect(
      validateSiteAgentPolicyPatch({
        rateLimitsJson: { telegramModeration: { piiAutoRedact: 'yes' } },
      }).ok,
    ).toBe(false);
    expect(
      validateSiteAgentPolicyPatch({
        rateLimitsJson: { telegramModeration: { autoRestrictThreshold: 0.79 } },
      }).ok,
    ).toBe(false);
    expect(
      validateSiteAgentPolicyPatch({
        rateLimitsJson: { discordModeration: { autoTimeoutThreshold: 1.0 } },
      }).ok,
    ).toBe(false);
    expect(
      validateSiteAgentPolicyPatch({
        rateLimitsJson: { telegramModeration: { flagReviewThreshold: 0.49 } },
      }).ok,
    ).toBe(false);
    expect(
      validateSiteAgentPolicyPatch({
        rateLimitsJson: { discordModeration: { flagReviewThreshold: 0.99 } },
      }).ok,
    ).toBe(false);
    expect(
      validateSiteAgentPolicyPatch({
        rateLimitsJson: {
          telegramModeration: {
            autoRestrictThreshold: 0.85,
            flagReviewThreshold: 0.9,
          },
        },
      }).ok,
    ).toBe(false);
    expect(
      validateSiteAgentPolicyPatch({
        rateLimitsJson: {
          discordModeration: {
            autoTimeoutThreshold: 0.85,
            flagReviewThreshold: 0.86,
          },
        },
      }).ok,
    ).toBe(false);
  });
});
