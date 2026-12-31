export type CommunityModerationChannel = 'telegram' | 'discord';
export type CommunityModerationMode = 'off' | 'dry_run' | 'semi_auto';

export interface CommunityModerationPolicyDraft {
  mode: CommunityModerationMode;
  piiAutoRedact: boolean;
  autoThreshold: number;
  flagReviewThreshold: number;
}

export const DEFAULT_COMMUNITY_MODERATION_POLICY: CommunityModerationPolicyDraft = {
  mode: 'semi_auto',
  piiAutoRedact: true,
  autoThreshold: 0.95,
  flagReviewThreshold: 0.75,
};

function asPlainObject(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

function clampNumber(value: number, min: number, max: number, fallback: number): number {
  if (!Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, value));
}

export function parseCommunityModerationPolicyFromRateLimits(
  rateLimitsJson: unknown,
  channel: CommunityModerationChannel,
): { policy: CommunityModerationPolicyDraft; isCustom: boolean } {
  const root = asPlainObject(rateLimitsJson);
  const policyKey = channel === 'telegram' ? 'telegramModeration' : 'discordModeration';
  const autoKey = channel === 'telegram' ? 'autoRestrictThreshold' : 'autoTimeoutThreshold';
  const raw = asPlainObject(root?.[policyKey]);
  if (!raw) {
    return { policy: { ...DEFAULT_COMMUNITY_MODERATION_POLICY }, isCustom: false };
  }

  const mode: CommunityModerationMode =
    raw.mode === 'off' || raw.mode === 'dry_run' || raw.mode === 'semi_auto'
      ? raw.mode
      : DEFAULT_COMMUNITY_MODERATION_POLICY.mode;

  const piiAutoRedact =
    typeof raw.piiAutoRedact === 'boolean'
      ? raw.piiAutoRedact
      : DEFAULT_COMMUNITY_MODERATION_POLICY.piiAutoRedact;

  const autoThreshold =
    typeof raw[autoKey] === 'number'
      ? clampNumber(
          raw[autoKey] as number,
          0.8,
          0.99,
          DEFAULT_COMMUNITY_MODERATION_POLICY.autoThreshold,
        )
      : DEFAULT_COMMUNITY_MODERATION_POLICY.autoThreshold;

  const rawFlag =
    typeof raw.flagReviewThreshold === 'number'
      ? clampNumber(
          raw.flagReviewThreshold,
          0.5,
          0.98,
          DEFAULT_COMMUNITY_MODERATION_POLICY.flagReviewThreshold,
        )
      : DEFAULT_COMMUNITY_MODERATION_POLICY.flagReviewThreshold;

  return {
    policy: {
      mode,
      piiAutoRedact,
      autoThreshold,
      flagReviewThreshold: Math.min(rawFlag, autoThreshold),
    },
    isCustom: true,
  };
}

export function validateCommunityModerationPolicyDraft(
  draft: CommunityModerationPolicyDraft,
): void {
  if (draft.mode !== 'off' && draft.mode !== 'dry_run' && draft.mode !== 'semi_auto') {
    throw new Error('Moderation mode must be Off, Dry Run, or Semi-Auto.');
  }
  if (
    !Number.isFinite(draft.autoThreshold) ||
    draft.autoThreshold < 0.8 ||
    draft.autoThreshold > 0.99
  ) {
    throw new Error('Auto-mute/timeout threshold must be between 0.80 and 0.99.');
  }
  if (
    !Number.isFinite(draft.flagReviewThreshold) ||
    draft.flagReviewThreshold < 0.5 ||
    draft.flagReviewThreshold > 0.98
  ) {
    throw new Error('Flag for review threshold must be between 0.50 and 0.98.');
  }
  if (draft.flagReviewThreshold > draft.autoThreshold) {
    throw new Error(
      'Flag for review threshold must be less than or equal to the auto-mute threshold.',
    );
  }
}

export function buildCommunityModerationPolicyPatch(
  channel: CommunityModerationChannel,
  draft: CommunityModerationPolicyDraft,
): { rateLimitsJson: Record<string, unknown> } {
  validateCommunityModerationPolicyDraft(draft);
  const autoThreshold = Math.round(draft.autoThreshold * 100) / 100;
  const flagReviewThreshold = Math.round(draft.flagReviewThreshold * 100) / 100;
  if (channel === 'telegram') {
    return {
      rateLimitsJson: {
        telegramModeration: {
          mode: draft.mode,
          piiAutoRedact: draft.piiAutoRedact,
          autoRestrictThreshold: autoThreshold,
          flagReviewThreshold,
        },
      },
    };
  }
  return {
    rateLimitsJson: {
      discordModeration: {
        mode: draft.mode,
        piiAutoRedact: draft.piiAutoRedact,
        autoTimeoutThreshold: autoThreshold,
        flagReviewThreshold,
      },
    },
  };
}

export function isCommunityModerationPolicyDirty(
  draft: CommunityModerationPolicyDraft,
  saved: CommunityModerationPolicyDraft,
): boolean {
  return (
    draft.mode !== saved.mode ||
    draft.piiAutoRedact !== saved.piiAutoRedact ||
    Math.round(draft.autoThreshold * 100) !== Math.round(saved.autoThreshold * 100) ||
    Math.round(draft.flagReviewThreshold * 100) !== Math.round(saved.flagReviewThreshold * 100)
  );
}
