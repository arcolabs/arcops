import { useEffect, useMemo, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { ShieldCheckIcon } from '@phosphor-icons/react';

import { siteAgentPolicyQueryOptions } from '@/ui/query-options';
import { apiFetch } from '@/ui/query-request';
import {
  buildCommunityModerationPolicyPatch,
  DEFAULT_COMMUNITY_MODERATION_POLICY,
  isCommunityModerationPolicyDirty,
  parseCommunityModerationPolicyFromRateLimits,
  type CommunityModerationChannel,
  type CommunityModerationMode,
  type CommunityModerationPolicyDraft,
} from './community-moderation-policy-state';
import {
  AppActionButton,
  AppBanner,
  AppField,
  AppSection,
  AppSwitchRow,
} from './connect-app-primitives';

const MODE_OPTIONS: ReadonlyArray<{
  value: CommunityModerationMode;
  label: string;
  description: string;
}> = [
  {
    value: 'off',
    label: 'Off',
    description: 'Disable automatic anti-spam detection and enforcement.',
  },
  {
    value: 'dry_run',
    label: 'Dry Run',
    description:
      'Log anti-spam matches without deleting or muting (PII auto-redact is controlled separately below).',
  },
  {
    value: 'semi_auto',
    label: 'Semi-Auto',
    description: 'Auto-delete and mute 24h above auto threshold; flag middle band for review.',
  },
];

function parseThresholdInput(raw: string): number | null {
  const trimmed = raw.trim();
  if (trimmed === '') return null;
  const n = Number(trimmed);
  return Number.isFinite(n) ? n : null;
}

export function CommunityModerationPolicy({
  workspaceId,
  siteId,
  channel,
}: {
  workspaceId: string;
  siteId: number;
  channel: CommunityModerationChannel;
}) {
  const queryClient = useQueryClient();
  const policyQuery = useQuery({
    ...siteAgentPolicyQueryOptions(workspaceId, siteId),
    enabled: Boolean(workspaceId && siteId > 0),
  });

  const parsed = useMemo(
    () =>
      parseCommunityModerationPolicyFromRateLimits(
        policyQuery.data?.policy?.rateLimitsJson ?? null,
        channel,
      ),
    [policyQuery.data?.policy?.rateLimitsJson, channel],
  );

  const [draft, setDraft] = useState<CommunityModerationPolicyDraft>(
    DEFAULT_COMMUNITY_MODERATION_POLICY,
  );
  const [savedSnapshot, setSavedSnapshot] = useState<CommunityModerationPolicyDraft>(
    DEFAULT_COMMUNITY_MODERATION_POLICY,
  );
  const [initializedKey, setInitializedKey] = useState<string>('');
  const [autoThresholdInput, setAutoThresholdInput] = useState('0.95');
  const [flagThresholdInput, setFlagThresholdInput] = useState('0.75');
  const [statusMessage, setStatusMessage] = useState<{
    text: string;
    tone: 'success' | 'error';
  } | null>(null);

  const scopeKey = `${siteId}:${channel}`;
  const parsedAuto = parseThresholdInput(autoThresholdInput);
  const parsedFlag = parseThresholdInput(flagThresholdInput);

  const autoThresholdError =
    parsedAuto === null
      ? 'Enter a number between 0.80 and 0.99.'
      : parsedAuto < 0.8 || parsedAuto > 0.99
        ? 'Must be between 0.80 and 0.99.'
        : null;

  const flagThresholdError =
    parsedFlag === null
      ? 'Enter a number between 0.50 and 0.98.'
      : parsedFlag < 0.5 || parsedFlag > 0.98
        ? 'Must be between 0.50 and 0.98.'
        : parsedAuto !== null && parsedFlag > parsedAuto
          ? 'Must be less than or equal to the auto threshold.'
          : null;

  const hasValidationError = Boolean(autoThresholdError || flagThresholdError);

  const autoInputChanged =
    parsedAuto === null ||
    Math.round(parsedAuto * 100) !== Math.round(savedSnapshot.autoThreshold * 100);
  const flagInputChanged =
    parsedFlag === null ||
    Math.round(parsedFlag * 100) !== Math.round(savedSnapshot.flagReviewThreshold * 100);

  const isDirty =
    isCommunityModerationPolicyDirty(draft, savedSnapshot) || autoInputChanged || flagInputChanged;
  const canEdit = policyQuery.isSuccess && initializedKey === scopeKey;

  useEffect(() => {
    if (!policyQuery.isSuccess) return;
    if (initializedKey !== scopeKey || !isDirty) {
      setDraft(parsed.policy);
      setSavedSnapshot(parsed.policy);
      setAutoThresholdInput(parsed.policy.autoThreshold.toFixed(2));
      setFlagThresholdInput(parsed.policy.flagReviewThreshold.toFixed(2));
      setInitializedKey(scopeKey);
      if (initializedKey !== scopeKey) {
        setStatusMessage(null);
      }
    }
  }, [policyQuery.isSuccess, scopeKey, initializedKey, isDirty, parsed.policy]);

  const savePolicy = useMutation({
    mutationFn: async () => {
      const nextAuto = parseThresholdInput(autoThresholdInput);
      const nextFlag = parseThresholdInput(flagThresholdInput);
      if (nextAuto === null || nextAuto < 0.8 || nextAuto > 0.99) {
        throw new Error('Auto threshold must be between 0.80 and 0.99.');
      }
      if (nextFlag === null || nextFlag < 0.5 || nextFlag > 0.98) {
        throw new Error('Flag for review threshold must be between 0.50 and 0.98.');
      }
      if (nextFlag > nextAuto) {
        throw new Error(
          'Flag for review threshold must be less than or equal to the auto threshold.',
        );
      }
      const nextDraft: CommunityModerationPolicyDraft = {
        ...draft,
        autoThreshold: Math.round(nextAuto * 100) / 100,
        flagReviewThreshold: Math.round(nextFlag * 100) / 100,
      };
      const patch = buildCommunityModerationPolicyPatch(channel, nextDraft);
      await apiFetch(`/api/sites/${siteId}/agent-policy`, {
        method: 'PATCH',
        body: JSON.stringify(patch),
      });
      return nextDraft;
    },
    onSuccess: async (savedDraft) => {
      setDraft(savedDraft);
      setSavedSnapshot(savedDraft);
      setAutoThresholdInput(savedDraft.autoThreshold.toFixed(2));
      setFlagThresholdInput(savedDraft.flagReviewThreshold.toFixed(2));
      setStatusMessage({
        text: `Saved ${channel === 'telegram' ? 'Telegram' : 'Discord'} moderation policy (${savedDraft.mode}).`,
        tone: 'success',
      });
      await queryClient.invalidateQueries({
        queryKey: siteAgentPolicyQueryOptions(workspaceId, siteId).queryKey,
      });
    },
    onError: (err) => {
      const raw = err instanceof Error ? err.message : 'Failed to save moderation policy.';
      const msg = /403|admin/i.test(raw)
        ? 'Only workspace admins can update moderation policy settings.'
        : raw;
      setStatusMessage({ text: msg, tone: 'error' });
    },
  });

  const activeModeMeta = MODE_OPTIONS.find((m) => m.value === draft.mode) ?? MODE_OPTIONS[2]!;
  const thresholdLabel = channel === 'telegram' ? 'Auto-mute threshold' : 'Auto-timeout threshold';
  const canSave = canEdit && isDirty && !hasValidationError && !savePolicy.isPending;

  return (
    <AppSection
      title={
        <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
          <ShieldCheckIcon size={15} aria-hidden="true" />
          <span>Community Moderation Policy</span>
          <span
            style={{
              padding: '1px 7px',
              borderRadius: 999,
              fontSize: 11.5,
              fontWeight: 600,
              background: parsed.isCustom ? 'oklch(94% 0.03 260)' : 'oklch(94% 0.005 260)',
              color: parsed.isCustom ? 'oklch(38% 0.14 260)' : 'oklch(38% 0.01 260)',
            }}
          >
            {parsed.isCustom ? 'Custom' : 'Default'}
          </span>
          <span
            style={{
              padding: '1px 7px',
              borderRadius: 999,
              fontSize: 11.5,
              fontWeight: 600,
              background:
                draft.mode === 'semi_auto'
                  ? 'oklch(94% 0.04 155)'
                  : draft.mode === 'dry_run'
                    ? 'oklch(95% 0.05 85)'
                    : 'oklch(94% 0.005 260)',
              color:
                draft.mode === 'semi_auto'
                  ? 'oklch(34% 0.1 155)'
                  : draft.mode === 'dry_run'
                    ? 'oklch(40% 0.12 75)'
                    : 'oklch(38% 0.01 260)',
            }}
          >
            {activeModeMeta.label}
          </span>
        </span>
      }
      description={
        <>
          {activeModeMeta.description}{' '}
          {!parsed.isCustom && (
            <span>
              Tip: For a newly connected large group, start in Dry Run for 24h before switching to
              Semi-Auto.
            </span>
          )}
        </>
      }
      action={
        <AppActionButton
          variant={isDirty && !hasValidationError ? 'primary' : 'secondary'}
          size="sm"
          disabled={!canSave}
          onClick={() => {
            if (!canSave) return;
            setStatusMessage(null);
            savePolicy.mutate();
          }}
        >
          {savePolicy.isPending ? 'Saving...' : 'Save Policy'}
        </AppActionButton>
      }
      ariaLabel="Community Moderation Policy"
    >
      <div
        style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}
        role="group"
        aria-label="Moderation mode"
      >
        {MODE_OPTIONS.map((opt) => {
          const selected = draft.mode === opt.value;
          return (
            <AppActionButton
              key={opt.value}
              variant={selected ? 'primary' : 'secondary'}
              size="sm"
              aria-pressed={selected}
              disabled={!canEdit || savePolicy.isPending}
              onClick={() => {
                setStatusMessage(null);
                setDraft((prev) => ({ ...prev, mode: opt.value }));
              }}
            >
              {opt.label}
            </AppActionButton>
          );
        })}
      </div>

      <AppSwitchRow
        id={`cmp-pii-${channel}-${siteId}`}
        label="Auto-redact sensitive PII in public groups and channels"
        description="Removes detected sensitive identifiers and posts a 60s auto-deleting notice."
        checked={draft.piiAutoRedact}
        disabled={!canEdit || savePolicy.isPending}
        onChange={(checked) => {
          setStatusMessage(null);
          setDraft((prev) => ({ ...prev, piiAutoRedact: checked }));
        }}
      />

      <div
        style={{
          display: 'grid',
          gridTemplateColumns: 'repeat(auto-fit, minmax(180px, 1fr))',
          gap: 10,
          alignItems: 'end',
        }}
      >
        <AppField
          htmlFor={`cmp-auto-${channel}-${siteId}`}
          label={`${thresholdLabel} (0.80-0.99)`}
          error={autoThresholdError}
        >
          <input
            id={`cmp-auto-${channel}-${siteId}`}
            type="number"
            className="ww-field-input"
            min={0.8}
            max={0.99}
            step={0.01}
            disabled={!canEdit || savePolicy.isPending}
            value={autoThresholdInput}
            onChange={(e) => {
              setStatusMessage(null);
              const raw = e.target.value;
              setAutoThresholdInput(raw);
              const n = parseThresholdInput(raw);
              if (n !== null) {
                setDraft((prev) => ({ ...prev, autoThreshold: n }));
              }
            }}
          />
        </AppField>

        <AppField
          htmlFor={`cmp-flag-${channel}-${siteId}`}
          label="Flag for review threshold (0.50-0.98)"
          error={flagThresholdError}
        >
          <input
            id={`cmp-flag-${channel}-${siteId}`}
            type="number"
            className="ww-field-input"
            min={0.5}
            max={0.98}
            step={0.01}
            disabled={!canEdit || savePolicy.isPending}
            value={flagThresholdInput}
            onChange={(e) => {
              setStatusMessage(null);
              const raw = e.target.value;
              setFlagThresholdInput(raw);
              const n = parseThresholdInput(raw);
              if (n !== null) {
                setDraft((prev) => ({ ...prev, flagReviewThreshold: n }));
              }
            }}
          />
        </AppField>
      </div>

      {statusMessage && <AppBanner tone={statusMessage.tone}>{statusMessage.text}</AppBanner>}

      {policyQuery.isError && (
        <AppBanner tone="error">
          <div
            style={{
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              gap: 8,
              flexWrap: 'wrap',
            }}
          >
            <span>
              {policyQuery.error instanceof Error
                ? policyQuery.error.message
                : 'Could not load current moderation policy.'}{' '}
              Editing and saving are disabled until it loads.
            </span>
            <AppActionButton
              variant="secondary"
              size="sm"
              disabled={policyQuery.isFetching}
              onClick={() => void policyQuery.refetch()}
            >
              {policyQuery.isFetching ? 'Retrying...' : 'Retry'}
            </AppActionButton>
          </div>
        </AppBanner>
      )}
    </AppSection>
  );
}
