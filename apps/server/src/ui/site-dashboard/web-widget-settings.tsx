import { useEffect, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';

import { readJson } from '@/ui/inbox';
import { siteWebWidgetQueryOptions, type WebWidgetAdminConfig } from '@/ui/query-options';
import {
  AppActionButton,
  AppBanner,
  AppCopyButton,
  AppField,
  AppSection,
  AppSwitchRow,
} from './connect-app-primitives';

const HEX_COLOR_RE = /^#[0-9a-fA-F]{6}$/;

function buildHmacSnippet(publicKey: string): string {
  return `const crypto = require('crypto');

const ts = Math.floor(Date.now() / 1000).toString();
const externalUserId = currentUser.id;
const email = (currentUser.email ?? '').trim().toLowerCase();
const name = (currentUser.name ?? '').trim();
const canonical = ['v1', '${publicKey}', ts, externalUserId, email, name].join('\\n');
const sig = crypto
  .createHmac('sha256', process.env.ARCOPS_WIDGET_SECRET)
  .update(canonical)
  .digest('hex');`;
}

function parseStrictInt(raw: string): number | null {
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) return null;
  const n = Number(trimmed);
  return Number.isSafeInteger(n) ? n : null;
}

export function WebWidgetSettings({
  workspaceId,
  siteId,
  siteDomain,
}: {
  workspaceId: string;
  siteId: number;
  siteDomain: string;
}) {
  const qc = useQueryClient();
  const query = useQuery({
    ...siteWebWidgetQueryOptions(workspaceId, siteId),
    enabled: Boolean(workspaceId && siteId > 0),
  });

  const [enabled, setEnabled] = useState(false);
  const [originsText, setOriginsText] = useState('');
  const [accentColor, setAccentColor] = useState('#111111');
  const [appearance, setAppearance] = useState<'auto' | 'light' | 'dark'>('auto');
  const [position, setPosition] = useState<'bottom-right' | 'bottom-left'>('bottom-right');
  const [title, setTitle] = useState('');
  const [greeting, setGreeting] = useState('');
  const [hideBranding, setHideBranding] = useState(false);
  const [allowGuest, setAllowGuest] = useState(false);
  const [maxAttachmentMbInput, setMaxAttachmentMbInput] = useState('10');
  const [graceHoursInput, setGraceHoursInput] = useState('24');
  const [initializedSiteId, setInitializedSiteId] = useState<number | null>(null);
  const [isDirty, setIsDirty] = useState(false);
  const [oneTimeSecret, setOneTimeSecret] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const widget = query.data?.widget;

  const hydrateFromWidget = (w: WebWidgetAdminConfig) => {
    setEnabled(w.enabled);
    setOriginsText(w.allowedOrigins.join('\n'));
    setAccentColor(w.theme.accentColor || '#111111');
    setAppearance(w.theme.appearance || 'auto');
    setPosition(w.theme.position || 'bottom-right');
    setTitle(w.theme.title || '');
    setGreeting(w.theme.greeting || '');
    setHideBranding(Boolean(w.theme.hideBranding));
    setAllowGuest(w.requireVerifiedIdentity === false);
    setMaxAttachmentMbInput(String(Math.round(w.maxAttachmentBytes / (1024 * 1024))));
  };

  useEffect(() => {
    if (initializedSiteId !== siteId) {
      setOneTimeSecret(null);
      setFeedback(null);
      setErrorMsg(null);
      setGraceHoursInput('24');
      setIsDirty(false);
      if (widget) {
        hydrateFromWidget(widget);
        setInitializedSiteId(siteId);
      } else {
        setInitializedSiteId(null);
      }
      return;
    }
    if (widget && !isDirty) {
      hydrateFromWidget(widget);
    }
  }, [widget, siteId, initializedSiteId, isDirty]);

  const trimmedAccent = accentColor.trim();
  const accentError =
    trimmedAccent !== '' && !HEX_COLOR_RE.test(trimmedAccent)
      ? 'Enter a 6-digit hex color like #111111.'
      : null;

  const parsedMaxMb = parseStrictInt(maxAttachmentMbInput);
  const maxMbError =
    parsedMaxMb === null || parsedMaxMb < 1 || parsedMaxMb > 20
      ? 'Enter a whole number between 1 and 20.'
      : null;

  const parsedGraceHours = parseStrictInt(graceHoursInput);
  const graceHoursError =
    parsedGraceHours === null || parsedGraceHours < 0 || parsedGraceHours > 168
      ? 'Enter a whole number between 0 and 168.'
      : null;

  const saveMutation = useMutation({
    mutationFn: async () => {
      if (query.isError) {
        throw new Error('Reload widget settings before saving.');
      }
      if (trimmedAccent !== '' && !HEX_COLOR_RE.test(trimmedAccent)) {
        throw new Error('Accent color must be a 6-digit hex value (for example #111111).');
      }
      const nextMaxMb = parseStrictInt(maxAttachmentMbInput);
      if (nextMaxMb === null || nextMaxMb < 1 || nextMaxMb > 20) {
        throw new Error('Max attachment size must be a whole number between 1 and 20 MB.');
      }
      const allowedOrigins = originsText
        .split(/\r?\n|,/)
        .map((s) => s.trim())
        .filter(Boolean);
      const theme: WebWidgetAdminConfig['theme'] = {
        accentColor: trimmedAccent ? trimmedAccent : undefined,
        appearance,
        position,
        title: title.trim() || null,
        greeting: greeting.trim() || null,
        hideBranding,
      };
      const res = await fetch(`/api/sites/${siteId}/widget`, {
        method: 'PUT',
        credentials: 'include',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          enabled,
          allowedOrigins,
          theme,
          requireVerifiedIdentity: !allowGuest,
          maxAttachmentBytes: nextMaxMb * 1024 * 1024,
        }),
      });
      return readJson<{ widget: WebWidgetAdminConfig; signingSecret?: string }>(res);
    },
    onSuccess: (data) => {
      setErrorMsg(null);
      hydrateFromWidget(data.widget);
      setInitializedSiteId(siteId);
      setIsDirty(false);
      if (data.signingSecret) {
        setOneTimeSecret(data.signingSecret);
        setFeedback('Widget created. Copy the signing secret now; it will not be shown again.');
      } else {
        setFeedback('Widget settings saved.');
      }
      qc.setQueryData<{ widget: WebWidgetAdminConfig }>(
        ['workspace', workspaceId, 'site', siteId, 'web-widget'],
        (prev) => ({ ...(prev ?? {}), widget: data.widget }),
      );
      qc.invalidateQueries({ queryKey: ['workspace', workspaceId, 'site', siteId, 'web-widget'] });
    },
    onError: (err: Error) => {
      setFeedback(null);
      setErrorMsg(err.message);
    },
  });

  const rotateMutation = useMutation({
    mutationFn: async (vars: { graceHours: number }) => {
      const res = await fetch(`/api/sites/${siteId}/widget/rotate-secret`, {
        method: 'POST',
        credentials: 'include',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ graceHours: vars.graceHours }),
      });
      return readJson<{ widget: WebWidgetAdminConfig; signingSecret: string }>(res);
    },
    onSuccess: (data, vars) => {
      setErrorMsg(null);
      setOneTimeSecret(data.signingSecret);
      setFeedback(
        vars.graceHours > 0
          ? `Signing secret rotated (v${data.widget.secretVersion}). Previous secret valid for ${vars.graceHours}h.`
          : `Signing secret rotated (v${data.widget.secretVersion}). Previous sessions revoked immediately.`,
      );
      qc.setQueryData<{ widget: WebWidgetAdminConfig }>(
        ['workspace', workspaceId, 'site', siteId, 'web-widget'],
        (prev) => ({ ...(prev ?? {}), widget: data.widget }),
      );
      qc.invalidateQueries({ queryKey: ['workspace', workspaceId, 'site', siteId, 'web-widget'] });
    },
    onError: (err: Error) => {
      setFeedback(null);
      setErrorMsg(err.message);
    },
  });

  if (query.isPending) {
    return (
      <div aria-busy="true" style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
        <span className="skeleton" />
        <span className="skeleton" />
      </div>
    );
  }

  if (query.isError) {
    return (
      <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
        <AppBanner tone="error">
          <div
            style={{
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              gap: 10,
              flexWrap: 'wrap',
            }}
          >
            <span>
              {query.error instanceof Error
                ? query.error.message
                : 'Could not load web widget settings.'}{' '}
              Saving is disabled until settings load.
            </span>
            <AppActionButton
              variant="secondary"
              size="sm"
              disabled={query.isFetching}
              onClick={() => void query.refetch()}
            >
              {query.isFetching ? 'Retrying...' : 'Retry'}
            </AppActionButton>
          </div>
        </AppBanner>
        <div>
          <AppActionButton variant="primary" disabled>
            Save widget settings
          </AppActionButton>
        </div>
      </div>
    );
  }

  const colorPickerValue = HEX_COLOR_RE.test(trimmedAccent) ? trimmedAccent : '#111111';
  const isLoopbackSnippet = Boolean(
    widget?.embedSnippet &&
    /https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(?::\d+)?\//i.test(widget.embedSnippet),
  );

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
      {errorMsg && (
        <AppBanner tone="error">
          <strong>Action failed.</strong> {errorMsg}
        </AppBanner>
      )}
      {feedback && <AppBanner tone="success">{feedback}</AppBanner>}

      {oneTimeSecret && (
        <AppBanner tone="success">
          <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
            <strong style={{ fontSize: 13 }}>Signing secret (shown once)</strong>
            <pre className="ww-code-block">{oneTimeSecret}</pre>
            <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
              <AppCopyButton
                text={oneTimeSecret}
                label="Copy secret"
                copiedLabel="Copied"
                ariaLabel="Copy signing secret"
              />
              <AppActionButton size="sm" variant="ghost" onClick={() => setOneTimeSecret(null)}>
                Dismiss
              </AppActionButton>
            </div>
          </div>
        </AppBanner>
      )}

      <AppSwitchRow
        id={`ww-enabled-${siteId}`}
        label="Enable embeddable support widget"
        description="HMAC-SHA256 verified iframe widget synced to Unified Inbox."
        checked={enabled}
        onChange={(checked) => {
          setEnabled(checked);
          setIsDirty(true);
        }}
      />

      <AppSection title="Configuration" ariaLabel="Widget configuration">
        <AppField
          htmlFor={`ww-origins-${siteId}`}
          label="Allowed parent origins (one https:// origin per line)"
          hint={`Leave blank to fall back to site allowed origins or https://${siteDomain}. Wildcards are rejected.`}
        >
          <textarea
            id={`ww-origins-${siteId}`}
            rows={3}
            className="ww-field-input"
            value={originsText}
            onChange={(e) => {
              setOriginsText(e.target.value);
              setIsDirty(true);
            }}
            placeholder={`https://${siteDomain}\nhttps://www.${siteDomain}`}
          />
        </AppField>

        <div
          style={{
            display: 'grid',
            gridTemplateColumns: 'repeat(auto-fit, minmax(160px, 1fr))',
            gap: 12,
            alignItems: 'end',
          }}
        >
          <AppField htmlFor={`ww-title-${siteId}`} label="Widget title">
            <input
              id={`ww-title-${siteId}`}
              type="text"
              className="ww-field-input"
              value={title}
              onChange={(e) => {
                setTitle(e.target.value);
                setIsDirty(true);
              }}
              placeholder="Support"
              maxLength={60}
            />
          </AppField>

          <AppField htmlFor={`ww-accent-${siteId}`} label="Accent color" error={accentError}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              <input
                type="color"
                aria-label="Pick accent color"
                value={colorPickerValue}
                onChange={(e) => {
                  setAccentColor(e.target.value);
                  setIsDirty(true);
                }}
                style={{
                  width: 34,
                  height: 32,
                  padding: 2,
                  borderRadius: 8,
                  border: '1px solid oklch(89% 0.004 260)',
                  background: 'var(--surface)',
                  cursor: 'pointer',
                  flex: 'none',
                }}
              />
              <input
                id={`ww-accent-${siteId}`}
                type="text"
                className="ww-field-input"
                value={accentColor}
                onChange={(e) => {
                  setAccentColor(e.target.value);
                  setIsDirty(true);
                }}
                placeholder="#111111"
                maxLength={7}
              />
            </div>
          </AppField>

          <AppField htmlFor={`ww-appearance-${siteId}`} label="Appearance">
            <select
              id={`ww-appearance-${siteId}`}
              className="ww-field-input"
              value={appearance}
              onChange={(e) => {
                const v = e.target.value;
                setAppearance(v === 'dark' ? 'dark' : v === 'light' ? 'light' : 'auto');
                setIsDirty(true);
              }}
            >
              <option value="auto">Auto (match system)</option>
              <option value="light">Light</option>
              <option value="dark">Dark</option>
            </select>
          </AppField>

          <AppField htmlFor={`ww-position-${siteId}`} label="Position">
            <select
              id={`ww-position-${siteId}`}
              className="ww-field-input"
              value={position}
              onChange={(e) => {
                setPosition(e.target.value === 'bottom-left' ? 'bottom-left' : 'bottom-right');
                setIsDirty(true);
              }}
            >
              <option value="bottom-right">Bottom right</option>
              <option value="bottom-left">Bottom left</option>
            </select>
          </AppField>

          <AppField htmlFor={`ww-max-mb-${siteId}`} label="Max attachment (MB)" error={maxMbError}>
            <input
              id={`ww-max-mb-${siteId}`}
              type="number"
              className="ww-field-input"
              min={1}
              max={20}
              value={maxAttachmentMbInput}
              onChange={(e) => {
                setMaxAttachmentMbInput(e.target.value);
                setIsDirty(true);
              }}
            />
          </AppField>
        </div>

        <AppField htmlFor={`ww-greeting-${siteId}`} label="Greeting">
          <input
            id={`ww-greeting-${siteId}`}
            type="text"
            className="ww-field-input"
            value={greeting}
            onChange={(e) => {
              setGreeting(e.target.value);
              setIsDirty(true);
            }}
            placeholder="How can we help?"
            maxLength={240}
          />
        </AppField>

        <AppSwitchRow
          id={`ww-hide-branding-${siteId}`}
          label='Hide "Powered by Arcops" branding'
          description="Remove the footer attribution link for white-label or brand-isolated sites."
          checked={hideBranding}
          onChange={(checked) => {
            setHideBranding(checked);
            setIsDirty(true);
          }}
        />

        <AppSwitchRow
          id={`ww-allow-guest-${siteId}`}
          label="Allow guest visitors (pre-sales)"
          description="Let signed-out visitors start a chat. Guests must provide an email and cannot upload attachments. White-label sites skip platform email fallback."
          checked={allowGuest}
          onChange={(checked) => {
            setAllowGuest(checked);
            setIsDirty(true);
          }}
        />

        <div style={{ display: 'flex', gap: 8 }}>
          <AppActionButton
            variant="primary"
            onClick={() => saveMutation.mutate()}
            disabled={saveMutation.isPending || query.isError}
          >
            {saveMutation.isPending
              ? 'Saving...'
              : widget?.configured
                ? 'Save widget settings'
                : 'Create widget'}
          </AppActionButton>
        </div>
      </AppSection>

      {widget?.configured && widget.embedSnippet && (
        <AppSection
          title="Credentials & Embed"
          ariaLabel="Credentials and embed code"
          action={
            <span style={{ fontSize: 12, color: 'var(--text-2)' }}>
              Secret v{widget.secretVersion}
            </span>
          }
        >
          <div style={{ display: 'flex', flexDirection: 'column', gap: 5 }}>
            <div style={{ fontSize: 12, fontWeight: 540 }}>Public key</div>
            <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
              <pre className="ww-code-block" style={{ flex: 1 }}>
                {widget.publicKey}
              </pre>
              <AppCopyButton
                text={widget.publicKey || ''}
                label="Copy"
                copiedLabel="Copied"
                ariaLabel="Copy public key"
              />
            </div>
          </div>

          <div style={{ display: 'flex', flexDirection: 'column', gap: 5 }}>
            <div
              style={{
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                gap: 8,
              }}
            >
              <span style={{ fontSize: 12, fontWeight: 540 }}>Embed snippet</span>
              <AppCopyButton
                text={widget.embedSnippet}
                label="Copy snippet"
                copiedLabel="Copied"
                ariaLabel="Copy embed snippet"
              />
            </div>
            <pre className="ww-code-block">{widget.embedSnippet}</pre>
            {isLoopbackSnippet && (
              <AppBanner tone="info" role="note">
                This snippet points to a local development origin. Deploy to your public Arcops host
                before embedding on a live site.
              </AppBanner>
            )}
          </div>

          <div style={{ display: 'flex', flexDirection: 'column', gap: 5 }}>
            <div
              style={{
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                gap: 8,
              }}
            >
              <span style={{ fontSize: 12, fontWeight: 540 }}>
                Server HMAC-SHA256 signing example (Node.js)
              </span>
              <AppCopyButton
                text={buildHmacSnippet(widget.publicKey || '')}
                label="Copy code"
                copiedLabel="Copied"
                ariaLabel="Copy HMAC signing example"
              />
            </div>
            <pre className="ww-code-block">{buildHmacSnippet(widget.publicKey || '')}</pre>
          </div>

          <div
            style={{
              display: 'flex',
              gap: 10,
              alignItems: 'flex-end',
              flexWrap: 'wrap',
              paddingTop: 4,
            }}
          >
            <AppField
              htmlFor={`ww-grace-${siteId}`}
              label="Rotation grace (hours)"
              error={graceHoursError}
            >
              <input
                id={`ww-grace-${siteId}`}
                type="number"
                className="ww-field-input"
                min={0}
                max={168}
                value={graceHoursInput}
                onChange={(e) => setGraceHoursInput(e.target.value)}
                style={{ width: 100 }}
              />
            </AppField>
            <AppActionButton
              size="sm"
              variant="secondary"
              disabled={
                rotateMutation.isPending || parsedGraceHours === null || Boolean(graceHoursError)
              }
              onClick={() => {
                if (parsedGraceHours === null || graceHoursError) return;
                rotateMutation.mutate({ graceHours: parsedGraceHours });
              }}
            >
              {rotateMutation.isPending ? 'Rotating...' : 'Rotate signing secret'}
            </AppActionButton>
          </div>
          {widget.prevSecretExpiresAt && (
            <span style={{ fontSize: 11.5, color: 'var(--text-2)' }}>
              Previous secret accepted until {new Date(widget.prevSecretExpiresAt).toLocaleString()}
            </span>
          )}
        </AppSection>
      )}
    </div>
  );
}
