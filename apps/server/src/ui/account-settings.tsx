import { useEffect, useRef, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Badge } from '@cloudflare/kumo/components/badge';
import { Button } from '@cloudflare/kumo/components/button';
import { Input } from '@cloudflare/kumo/components/input';
import { LayerCard } from '@cloudflare/kumo/components/layer-card';
import { EnvelopeSimpleIcon, ImageIcon, LockIcon } from '@phosphor-icons/react';

import { DashboardError } from '@/ui/dashboard';
import { accountProfileQueryOptions, sessionQueryOptions } from '@/ui/query-options';
import { apiFetch, QueryRequestError } from '@/ui/query-request';

const MAX_IMAGE_BYTES = 1024 * 1024;
const IMAGE_TYPES = new Set(['image/png', 'image/jpeg', 'image/webp']);

export function AccountSettings() {
  const queryClient = useQueryClient();
  const profileQuery = useQuery(accountProfileQueryOptions());
  const fileRef = useRef<HTMLInputElement>(null);
  const [name, setName] = useState('');
  const [saved, setSaved] = useState(false);
  const [uploadError, setUploadError] = useState('');
  const profile = profileQuery.data?.profile;
  const trimmedName = name.trim();
  const nameDirty = Boolean(profile && trimmedName !== profile.name);

  const updateProfile = useMutation({
    mutationFn: () =>
      apiFetch('/api/auth/profile', {
        method: 'PATCH',
        body: JSON.stringify({ name: trimmedName }),
      }),
    onSuccess: async () => {
      setSaved(true);
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: accountProfileQueryOptions().queryKey }),
        queryClient.invalidateQueries({ queryKey: sessionQueryOptions().queryKey }),
      ]);
    },
  });

  const uploadAvatar = useMutation({
    mutationFn: async (file: File) => {
      const response = await fetch('/api/auth/profile/avatar', {
        method: 'POST',
        credentials: 'include',
        headers: { 'content-type': file.type },
        body: file,
      });
      const body = (await response.json().catch(() => null)) as {
        image?: string;
        message?: string;
      } | null;
      if (!response.ok) {
        throw new QueryRequestError(
          response.status,
          body?.message ?? `Avatar upload failed (${response.status}).`,
          body,
        );
      }
      return body;
    },
    onSuccess: async () => {
      setUploadError('');
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: accountProfileQueryOptions().queryKey }),
        queryClient.invalidateQueries({ queryKey: sessionQueryOptions().queryKey }),
      ]);
    },
  });

  useEffect(() => {
    if (profile) setName(profile.name);
  }, [profile?.id, profile?.name]);

  useEffect(() => {
    if (!saved) return;
    const timeout = window.setTimeout(() => setSaved(false), 2400);
    return () => window.clearTimeout(timeout);
  }, [saved]);

  const chooseAvatar = (file: File | undefined) => {
    if (!file) return;
    setUploadError('');
    if (!IMAGE_TYPES.has(file.type)) {
      setUploadError('Use a PNG, JPEG, or WebP image.');
      return;
    }
    if (file.size > MAX_IMAGE_BYTES) {
      setUploadError('Profile images must be no larger than 1 MB.');
      return;
    }
    uploadAvatar.mutate(file);
  };

  if (profileQuery.isPending) {
    return <div className="state">Loading account settings…</div>;
  }
  if (profileQuery.isError || !profile) {
    return (
      <DashboardError
        title="Account profile is unavailable"
        error={profileQuery.error}
        onRetry={() => void profileQuery.refetch()}
      />
    );
  }

  const initials = profile.name
    .split(/\s+/)
    .map((part) => part[0])
    .join('')
    .slice(0, 2)
    .toUpperCase();

  return (
    <div className="settings-dashboard">
      <LayerCard className="settings-surface arcops-account-card" render={<section />}>
        <div className="settings-surface-head account-profile-head">
          <AccountAvatar image={profile.image} initials={initials} />
          <div>
            <h2>Profile photo</h2>
            <p>Your identity across Arcops workspaces.</p>
          </div>
          <div className="account-avatar-action">
            <input
              ref={fileRef}
              className="visually-hidden"
              type="file"
              accept="image/png,image/jpeg,image/webp"
              onChange={(event) => {
                chooseAvatar(event.target.files?.[0]);
                event.currentTarget.value = '';
              }}
            />
            <Button
              variant="secondary"
              icon={ImageIcon}
              type="button"
              loading={uploadAvatar.isPending}
              disabled={uploadAvatar.isPending}
              onClick={() => fileRef.current?.click()}
            >
              Change photo
            </Button>
          </div>
        </div>
        {(uploadError || uploadAvatar.isError) && (
          <div className="form-error account-inline-error" role="alert">
            {uploadError ||
              (uploadAvatar.error instanceof Error
                ? uploadAvatar.error.message
                : 'Avatar upload failed.')}
          </div>
        )}

        <form
          className="workspace-profile-form"
          onSubmit={(event) => {
            event.preventDefault();
            if (trimmedName && nameDirty) updateProfile.mutate();
          }}
        >
          <div className="settings-field arcops-account-name-field">
            <p>Shown in member lists, invitations, and activity records.</p>
            <Input
              id="account-name"
              label="Display name"
              value={name}
              maxLength={100}
              disabled={updateProfile.isPending}
              onChange={(event) => {
                setName(event.target.value);
                setSaved(false);
                updateProfile.reset();
              }}
            />
          </div>

          <div className="settings-field settings-field-static">
            <div>
              <span className="settings-field-label">Email address</span>
              <p>Changing email requires a separate verification flow.</p>
            </div>
            <strong className="settings-static-value">{profile.email}</strong>
          </div>

          {updateProfile.isError && (
            <div className="form-error" role="alert">
              {updateProfile.error.message}
            </div>
          )}
          <div className="workspace-profile-actions">
            <span className="settings-save-status" role="status">
              {saved ? 'Changes saved' : ''}
            </span>
            <Button
              variant="primary"
              type="submit"
              loading={updateProfile.isPending}
              disabled={!trimmedName || !nameDirty || updateProfile.isPending}
            >
              Save changes
            </Button>
          </div>
        </form>
      </LayerCard>

      <LayerCard
        className="settings-surface account-auth-surface arcops-account-card"
        render={<section />}
      >
        <div className="settings-surface-title">
          <h2>Sign-in methods</h2>
          <p>Arcops uses passwordless authentication.</p>
        </div>
        <div className="account-methods">
          <AccountMethod
            icon={<EnvelopeSimpleIcon />}
            title="Email verification code"
            description={profile.email}
            active
          />
          <AccountMethod
            icon={<LockIcon />}
            title="Google"
            description={
              profile.providers.includes('google') ? 'Connected' : 'Available at sign in'
            }
            active={profile.providers.includes('google')}
          />
        </div>
      </LayerCard>
    </div>
  );
}

const AVATAR_PALETTES = [
  ['#FF5E1F', '#FFB800', '#171717'],
  ['#2563EB', '#38BDF8', '#0F172A'],
  ['#059669', '#34D399', '#064E3B'],
  ['#7C3AED', '#C084FC', '#1E1B4B'],
  ['#E11D48', '#FB7185', '#4C0519'],
] as const;

function DefaultUserAvatarSvg({ seed, initials }: { seed: string; initials: string }) {
  let hash = 0;
  for (let i = 0; i < seed.length; i += 1) {
    hash = (hash * 31 + seed.charCodeAt(i)) | 0;
  }
  const palette = AVATAR_PALETTES[Math.abs(hash) % AVATAR_PALETTES.length]!;
  const gradId = `arcops-avatar-grad-${Math.abs(hash % 10_000)}`;
  return (
    <svg
      viewBox="0 0 36 36"
      fill="none"
      role="img"
      aria-hidden="true"
      style={{ width: '100%', height: '100%', display: 'block' }}
    >
      <defs>
        <linearGradient id={gradId} x1="0%" y1="0%" x2="100%" y2="100%">
          <stop offset="0%" stopColor={palette[0]} />
          <stop offset="100%" stopColor={palette[1]} />
        </linearGradient>
      </defs>
      <rect width="36" height="36" rx="18" fill={`url(#${gradId})`} />
      <circle cx="28" cy="8" r="10" fill={palette[2]} fillOpacity="0.18" />
      <text
        x="50%"
        y="53%"
        dominantBaseline="central"
        textAnchor="middle"
        fill="#FFFFFF"
        fontSize="13.5"
        fontWeight="650"
        letterSpacing="-0.02em"
        fontFamily="inherit"
      >
        {(initials || 'U').slice(0, 2).toUpperCase()}
      </text>
    </svg>
  );
}

export function AccountAvatar({
  image,
  initials,
  className = '',
}: {
  image?: string | null;
  initials: string;
  className?: string;
}) {
  const [imageFailed, setImageFailed] = useState(false);
  useEffect(() => setImageFailed(false), [image]);

  return (
    <span className={`account-avatar account-avatar-image ${className}`.trim()} aria-hidden="true">
      {image && !imageFailed ? (
        <img src={image} alt="" onError={() => setImageFailed(true)} />
      ) : (
        <DefaultUserAvatarSvg seed={initials || 'Arcops'} initials={initials} />
      )}
    </span>
  );
}

function AccountMethod({
  icon,
  title,
  description,
  active,
}: {
  icon: React.ReactNode;
  title: string;
  description: string;
  active: boolean;
}) {
  return (
    <div className="account-method">
      <span className="account-method-icon" aria-hidden="true">
        {icon}
      </span>
      <div>
        <strong>{title}</strong>
        <span>{description}</span>
      </div>
      {active && (
        <Badge variant="neutral" appearance="dot">
          Active
        </Badge>
      )}
    </div>
  );
}
