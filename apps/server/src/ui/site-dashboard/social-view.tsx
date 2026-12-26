import { useEffect, useMemo, useRef, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  ArrowClockwiseIcon,
  ArrowSquareOutIcon,
  ArrowUpRightIcon,
  CalendarBlankIcon,
  CaretDownIcon,
  CheckCircleIcon,
  CheckIcon,
  CopyIcon,
  DownloadSimpleIcon,
  EyeIcon,
  LinkSimpleIcon,
  MegaphoneIcon,
  PaperPlaneRightIcon,
  PencilSimpleIcon,
  PlusIcon,
  TrashIcon,
  UploadSimpleIcon,
  UsersThreeIcon,
  WarningCircleIcon,
} from '@phosphor-icons/react';

import { utcDayKey } from '@/lib/utc-day';
import { openConnectorPopup, subscribeConnectorCompletion } from '@/ui/connector-popup';
import { formatRelative } from '@/ui/format';
import { PreviewableImage } from '@/ui/semantic-markdown';
import { apiFetch } from '@/ui/query-request';
import {
  siteSocialQueryOptions,
  sitesQueryOptions,
  type SiteSocialArticle,
  type SiteSocialPayload,
  type SiteSocialPost,
  type SiteSocialPostKind,
  type SiteSocialReplySettings,
} from '@/ui/query-options';
import { SiteMark } from '@/ui/site-mark';
import { useWorkspaceRoute } from '@/ui/workspace-route';
import { GrokSelect } from '@/ui/grok-select';
import { V1SecondaryNavLayout, type V1SecondaryNavGroup } from './v1-secondary-nav';
import './v1-view.css';
import './employee-inbox-view.css';

function postJson(body: unknown): RequestInit {
  return {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  };
}

type SocialChannelId = 'all' | 'x' | 'youtube';
type SocialFilterId = 'all' | 'draft' | 'scheduled' | 'failed' | 'published';

function isVideoMediaUrl(url: string): boolean {
  try {
    return new URL(url).pathname.toLowerCase().endsWith('.mp4');
  } catch {
    return false;
  }
}

function formatCompactCount(n: number): string {
  if (!Number.isFinite(n)) return '0';
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}K`;
  return String(Math.trunc(n));
}

const REPLY_SETTINGS_OPTIONS: Array<{ value: SiteSocialReplySettings; label: string }> = [
  { value: 'everyone', label: 'Everyone can reply' },
  { value: 'following', label: 'Accounts you follow' },
  { value: 'verified', label: 'Verified accounts only' },
  { value: 'mentionedUsers', label: 'Mentioned accounts only' },
  { value: 'subscribers', label: 'Subscribers only' },
];

function replySettingLabel(val?: SiteSocialReplySettings): string | null {
  if (!val || val === 'everyone') return null;
  if (val === 'following') return 'Following can reply';
  if (val === 'verified') return 'Verified replies only';
  if (val === 'mentionedUsers') return 'Mentioned only';
  if (val === 'subscribers') return 'Subscribers only';
  return null;
}

function formatDateTimeLocal(iso: string): string {
  const d = new Date(iso);
  if (!Number.isFinite(d.getTime())) return '';
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function generateCampaignSlug(): string {
  const today = utcDayKey(new Date()).replaceAll('-', '');
  const rand = Math.random().toString(36).slice(2, 8);
  return `x_${today}_${rand}`;
}

function normalizeClientCampaignSlug(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]/g, '');
}

function buildUtmPlugUrl(domain: string | undefined, campaignSlug: string): string {
  const clean = (domain || 'example.com')
    .trim()
    .replace(/^https?:\/\//, '')
    .replace(/\/+$/, '');
  return `https://${clean}?utm_source=x&utm_medium=social&utm_campaign=${encodeURIComponent(campaignSlug)}`;
}

function formatArticleForCopy(article: SiteSocialArticle): string {
  const parts = [`# ${article.title}`];
  if (article.subtitle) parts.push(article.subtitle);
  parts.push(article.markdown);
  if (article.canonicalUrl) parts.push(`Source: ${article.canonicalUrl}`);
  return parts.join('\n\n');
}

export function SocialView({ workspaceId, siteId }: { workspaceId: string; siteId: number }) {
  const queryClient = useQueryClient();
  const route = useWorkspaceRoute();
  const [channel, setChannel] = useState<SocialChannelId>('x');
  const [statusFilter, setStatusFilter] = useState<SocialFilterId>('all');
  const [selectedProductId, setSelectedProductId] = useState<number>(siteId);
  const [productMenuOpen, setProductMenuOpen] = useState(false);

  // Manual / Advanced composer state
  const [composerOpen, setComposerOpen] = useState(false);
  const [composerMode, setComposerMode] = useState<SiteSocialPostKind>('post');
  const [composerTweets, setComposerTweets] = useState<string[]>(['']);
  const [composerMediaUrls, setComposerMediaUrls] = useState<string[]>([]);
  const [composerMediaAltTexts, setComposerMediaAltTexts] = useState<string[]>([]);
  const [composerUploading, setComposerUploading] = useState(false);
  const [composerReplySettings, setComposerReplySettings] =
    useState<SiteSocialReplySettings>('everyone');
  const [composerCommunity, setComposerCommunity] = useState('');
  const [composerScheduledFor, setComposerScheduledFor] = useState('');
  const [composerQuoteTweetId, setComposerQuoteTweetId] = useState('');
  const [composerCampaignSlug, setComposerCampaignSlug] = useState('');
  const [composerAutoPlugOpen, setComposerAutoPlugOpen] = useState(false);
  const [composerAutoPlugText, setComposerAutoPlugText] = useState('');
  const [composerAutoPlugDelay, setComposerAutoPlugDelay] = useState('15');
  const [composerAutoPlugMinLikes, setComposerAutoPlugMinLikes] = useState('');

  // X Article composer fields
  const [articleTitle, setArticleTitle] = useState('');
  const [articleSubtitle, setArticleSubtitle] = useState('');
  const [articleCoverUrl, setArticleCoverUrl] = useState('');
  const [articleMarkdown, setArticleMarkdown] = useState('');
  const [articleCanonicalUrl, setArticleCanonicalUrl] = useState('');

  // Mark-published inline prompt (X Articles or manual posts)
  const [markingPostUid, setMarkingPostUid] = useState<string | null>(null);
  const [markingPublishedUrl, setMarkingPublishedUrl] = useState('');

  // In-place draft editor state
  const [editingPostUid, setEditingPostUid] = useState<string | null>(null);
  const [editingTweets, setEditingTweets] = useState<string[]>([]);
  const [editingReplySettings, setEditingReplySettings] =
    useState<SiteSocialReplySettings>('everyone');
  const [editingCommunity, setEditingCommunity] = useState('');
  const [editingScheduledFor, setEditingScheduledFor] = useState('');
  const [editingInitialScheduledLocal, setEditingInitialScheduledLocal] = useState('');
  const [editingOriginalScheduledFor, setEditingOriginalScheduledFor] = useState<string | null>(
    null,
  );
  const [editingUpdatedAt, setEditingUpdatedAt] = useState<string | null>(null);
  const [editingCampaignSlug, setEditingCampaignSlug] = useState('');
  const [editingArticleTitle, setEditingArticleTitle] = useState('');
  const [editingArticleSubtitle, setEditingArticleSubtitle] = useState('');
  const [editingArticleCoverUrl, setEditingArticleCoverUrl] = useState('');
  const [editingArticleMarkdown, setEditingArticleMarkdown] = useState('');
  const [editingArticleCanonicalUrl, setEditingArticleCanonicalUrl] = useState('');
  const [expandedArticleUid, setExpandedArticleUid] = useState<string | null>(null);

  // Copy state & delete confirmation modal
  const [copiedPostUid, setCopiedPostUid] = useState<string | null>(null);
  const [confirmDeletePost, setConfirmDeletePost] = useState<SiteSocialPost | null>(null);

  useEffect(() => {
    if (siteId > 0) setSelectedProductId(siteId);
  }, [siteId]);

  const sitesQuery = useQuery({
    ...sitesQueryOptions(workspaceId, false),
    enabled: Boolean(workspaceId),
  });
  const allSites = useMemo(
    () => (sitesQuery.data?.sites ?? []).filter((s) => !s.archived_at),
    [sitesQuery.data?.sites],
  );
  const activeSite =
    allSites.find((s) => s.id === selectedProductId) ??
    allSites.find((s) => s.id === siteId) ??
    allSites[0];
  const effectiveSiteId = activeSite?.id ?? siteId;
  const effectiveSiteIdRef = useRef(effectiveSiteId);
  effectiveSiteIdRef.current = effectiveSiteId;

  useEffect(() => {
    setComposerOpen(false);
    setComposerMode('post');
    setComposerTweets(['']);
    setComposerMediaUrls([]);
    setComposerMediaAltTexts([]);
    setComposerUploading(false);
    setComposerReplySettings('everyone');
    setComposerCommunity('');
    setComposerScheduledFor('');
    setComposerQuoteTweetId('');
    setComposerCampaignSlug('');
    setComposerAutoPlugOpen(false);
    setComposerAutoPlugText('');
    setComposerAutoPlugDelay('15');
    setComposerAutoPlugMinLikes('');
    setArticleTitle('');
    setArticleSubtitle('');
    setArticleCoverUrl('');
    setArticleMarkdown('');
    setArticleCanonicalUrl('');
    setEditingPostUid(null);
    setEditingUpdatedAt(null);
    setMarkingPostUid(null);
    setMarkingPublishedUrl('');
    setPreviewingPostUid(null);
    setSocialActionError(null);
  }, [effectiveSiteId]);

  const socialQuery = useQuery({
    ...siteSocialQueryOptions(workspaceId, effectiveSiteId),
    enabled: Boolean(workspaceId && effectiveSiteId > 0),
  });

  const [socialActionError, setSocialActionError] = useState<string | null>(null);
  const [previewingPostUid, setPreviewingPostUid] = useState<string | null>(null);
  const [previewTheme, setPreviewTheme] = useState<'light' | 'dark'>('light');
  const [previewWidth, setPreviewWidth] = useState<390 | 600>(390);
  const [previewTweetIndex, setPreviewTweetIndex] = useState(0);

  const onSocialMutationError = (err: unknown, fallback: string) => {
    setSocialActionError(err instanceof Error && err.message ? err.message : fallback);
  };

  const invalidateSocial = async () => {
    await Promise.all([
      queryClient.invalidateQueries({
        queryKey: siteSocialQueryOptions(workspaceId, effectiveSiteId).queryKey,
      }),
      queryClient.invalidateQueries({
        queryKey: ['workspace', workspaceId, 'organic', 'work-cards'],
      }),
    ]);
  };

  useEffect(() => {
    if (!workspaceId || effectiveSiteId <= 0) return;
    const unsub = subscribeConnectorCompletion((event) => {
      if (event.provider !== 'x') return;
      if (!event.ok && event.error) {
        setSocialActionError(event.error);
        return;
      }
      setSocialActionError(null);
      void queryClient.invalidateQueries({
        queryKey: siteSocialQueryOptions(workspaceId, effectiveSiteId).queryKey,
      });
      void socialQuery.refetch();
    });
    const onFocus = () => {
      void queryClient.invalidateQueries({
        queryKey: siteSocialQueryOptions(workspaceId, effectiveSiteId).queryKey,
      });
    };
    window.addEventListener('focus', onFocus);
    return () => {
      unsub();
      window.removeEventListener('focus', onFocus);
    };
  }, [effectiveSiteId, queryClient, socialQuery, workspaceId]);

  const startXOAuth = useMutation({
    mutationFn: () =>
      apiFetch<{ authorizationUrl: string; state: string }>(
        `/api/sites/${effectiveSiteId}/social`,
        postJson({
          action: 'start_x_oauth',
          redirectUri: `${window.location.origin}/`,
        }),
      ),
    onSuccess: ({ authorizationUrl }) => {
      setSocialActionError(null);
      openConnectorPopup(authorizationUrl, 'arcops-x-oauth', {
        onClosed: () => {
          void invalidateSocial();
        },
      });
    },
  });

  const disconnectX = useMutation({
    mutationFn: () =>
      apiFetch<SiteSocialPayload>(
        `/api/sites/${effectiveSiteId}/social`,
        postJson({ action: 'disconnect_x' }),
      ),
    onSuccess: async () => {
      setSocialActionError(null);
      await invalidateSocial();
    },
    onError: (err) => onSocialMutationError(err, 'Could not disconnect X account.'),
  });

  const uploadSocialMediaFile = async (file: File, targetSiteId: number): Promise<string> => {
    const form = new FormData();
    form.set('file', file);
    const res = await fetch(`/api/sites/${targetSiteId}/social-media`, {
      method: 'POST',
      body: form,
      credentials: 'include',
    });
    const data = (await res.json().catch(() => null)) as {
      url?: string;
      error?: { message?: string };
    } | null;
    if (!res.ok || !data?.url) {
      throw new Error(data?.error?.message || `Media upload failed (HTTP ${res.status}).`);
    }
    return data.url;
  };

  const handleComposerMediaSelect = async (files: FileList | null) => {
    if (!files || files.length === 0) return;
    const uploadSiteId = effectiveSiteId;
    setComposerUploading(true);
    setSocialActionError(null);
    try {
      const file = files[0]!;
      const uploadedUrl = await uploadSocialMediaFile(file, uploadSiteId);
      if (effectiveSiteIdRef.current !== uploadSiteId) return;
      const isVideoOrGif = file.type === 'video/mp4' || file.type === 'image/gif';
      if (isVideoOrGif) {
        setComposerMediaUrls([uploadedUrl]);
        setComposerMediaAltTexts(['']);
      } else {
        setComposerMediaUrls((prev) => {
          const withoutVideo = prev.filter(
            (u) => !isVideoMediaUrl(u) && !u.toLowerCase().endsWith('.gif'),
          );
          return [...withoutVideo, uploadedUrl].slice(0, 4);
        });
        setComposerMediaAltTexts((prev) => [...prev, ''].slice(0, 4));
      }
    } catch (err) {
      if (effectiveSiteIdRef.current !== uploadSiteId) return;
      onSocialMutationError(err, 'Could not upload media file.');
    } finally {
      if (effectiveSiteIdRef.current === uploadSiteId) {
        setComposerUploading(false);
      }
    }
  };

  const handleArticleCoverSelect = async (files: FileList | null) => {
    if (!files || files.length === 0) return;
    const uploadSiteId = effectiveSiteId;
    setComposerUploading(true);
    setSocialActionError(null);
    try {
      const uploadedUrl = await uploadSocialMediaFile(files[0]!, uploadSiteId);
      if (effectiveSiteIdRef.current !== uploadSiteId) return;
      setArticleCoverUrl(uploadedUrl);
    } catch (err) {
      if (effectiveSiteIdRef.current !== uploadSiteId) return;
      onSocialMutationError(err, 'Could not upload cover image.');
    } finally {
      if (effectiveSiteIdRef.current === uploadSiteId) {
        setComposerUploading(false);
      }
    }
  };

  const createDraft = useMutation({
    mutationFn: (input: {
      kind: SiteSocialPostKind;
      tweets: string[];
      mediaUrls: string[];
      mediaAltTexts: string[];
      article?: SiteSocialArticle;
      replySettings: SiteSocialReplySettings;
      communityId: string | null;
      scheduledFor: string | null;
      quoteTweetId: string | null;
      campaignSlug: string | null;
      autoPlug: { text: string; delayMinutes: number; minLikes: number | null } | null;
    }) =>
      apiFetch<SiteSocialPayload & { post: SiteSocialPost }>(
        `/api/sites/${effectiveSiteId}/social`,
        postJson({
          action: 'create_draft',
          kind: input.kind,
          tweets: input.tweets,
          ...(input.mediaUrls.length > 0 ? { mediaUrls: input.mediaUrls } : {}),
          ...(input.mediaAltTexts.some(Boolean) ? { mediaAltTexts: input.mediaAltTexts } : {}),
          ...(input.article ? { article: input.article } : {}),
          platform: 'x',
          replySettings: input.replySettings,
          communityId: input.communityId,
          scheduledFor: input.scheduledFor,
          quoteTweetId: input.quoteTweetId,
          campaignSlug: input.campaignSlug,
          ...(input.autoPlug ? { autoPlug: input.autoPlug } : {}),
        }),
      ),
    onSuccess: async () => {
      setSocialActionError(null);
      setComposerMode('post');
      setComposerTweets(['']);
      setComposerMediaUrls([]);
      setComposerMediaAltTexts([]);
      setComposerReplySettings('everyone');
      setComposerCommunity('');
      setComposerScheduledFor('');
      setComposerQuoteTweetId('');
      setComposerCampaignSlug('');
      setComposerAutoPlugOpen(false);
      setComposerAutoPlugText('');
      setComposerAutoPlugDelay('15');
      setComposerAutoPlugMinLikes('');
      setArticleTitle('');
      setArticleSubtitle('');
      setArticleCoverUrl('');
      setArticleMarkdown('');
      setArticleCanonicalUrl('');
      setComposerOpen(false);
      await invalidateSocial();
    },
    onError: (err) => onSocialMutationError(err, 'Could not save social draft.'),
  });

  const markPublished = useMutation({
    mutationFn: (input: { postUid: string; publishedUrl: string }) =>
      apiFetch<SiteSocialPayload & { post: SiteSocialPost }>(
        `/api/sites/${effectiveSiteId}/social`,
        postJson({
          action: 'mark_published',
          postUid: input.postUid,
          publishedUrl: input.publishedUrl,
        }),
      ),
    onSuccess: async () => {
      setSocialActionError(null);
      setMarkingPostUid(null);
      setMarkingPublishedUrl('');
      await invalidateSocial();
    },
    onError: (err) => onSocialMutationError(err, 'Could not mark post as published.'),
  });

  const syncMetrics = useMutation({
    mutationFn: () =>
      apiFetch<{ state: SiteSocialPayload; syncedCount: number; failedCount: number }>(
        `/api/sites/${effectiveSiteId}/social`,
        postJson({ action: 'sync_metrics' }),
      ),
    onSuccess: async () => {
      setSocialActionError(null);
      await invalidateSocial();
    },
    onError: (err) => onSocialMutationError(err, 'Could not sync X metrics.'),
  });

  const updateDraft = useMutation({
    mutationFn: (input: {
      postUid: string;
      kind?: SiteSocialPostKind;
      tweets: string[];
      article?: SiteSocialArticle;
      replySettings: SiteSocialReplySettings;
      communityId: string | null;
      scheduledFor: string | null;
      campaignSlug?: string | null;
      expectedUpdatedAt?: string | null;
    }) =>
      apiFetch<SiteSocialPayload & { post: SiteSocialPost }>(
        `/api/sites/${effectiveSiteId}/social`,
        postJson({
          action: 'update_draft',
          postUid: input.postUid,
          ...(input.kind ? { kind: input.kind } : {}),
          tweets: input.tweets,
          ...(input.article ? { article: input.article } : {}),
          replySettings: input.replySettings,
          communityId: input.communityId,
          scheduledFor: input.scheduledFor,
          ...(input.campaignSlug !== undefined ? { campaignSlug: input.campaignSlug } : {}),
          ...(input.expectedUpdatedAt ? { expectedUpdatedAt: input.expectedUpdatedAt } : {}),
        }),
      ),
    onSuccess: async () => {
      setSocialActionError(null);
      setEditingPostUid(null);
      setEditingUpdatedAt(null);
      await invalidateSocial();
    },
    onError: async (err) => {
      onSocialMutationError(err, 'Could not update social draft.');
      await invalidateSocial();
    },
  });

  const publishPost = useMutation({
    mutationFn: (input: { postUid: string; expectedUpdatedAt: string }) =>
      apiFetch<SiteSocialPayload & { post: SiteSocialPost }>(
        `/api/sites/${effectiveSiteId}/social`,
        postJson({
          action: 'publish_post',
          postUid: input.postUid,
          expectedUpdatedAt: input.expectedUpdatedAt,
        }),
      ),
    onSuccess: async () => {
      setSocialActionError(null);
      await invalidateSocial();
    },
    onError: async (err) => {
      onSocialMutationError(err, 'Could not publish post to X.');
      await invalidateSocial();
    },
  });

  const deletePost = useMutation({
    mutationFn: (postUid: string) =>
      apiFetch<SiteSocialPayload>(
        `/api/sites/${effectiveSiteId}/social`,
        postJson({ action: 'delete_post', postUid }),
      ),
    onSuccess: async () => {
      setSocialActionError(null);
      await invalidateSocial();
    },
    onError: (err) => onSocialMutationError(err, 'Could not delete social post.'),
  });

  const xConnection = socialQuery.data?.x ?? null;
  const maxChars = xConnection?.maxCharsPerPost ?? (xConnection?.verified ? 4_000 : 280);
  const allPosts = socialQuery.data?.posts ?? [];
  const draftCount = allPosts.filter((p) => p.status === 'draft').length;
  const scheduledCount = allPosts.filter((p) => p.status === 'scheduled').length;
  const failedCount = allPosts.filter((p) => p.status === 'failed').length;
  const publishedCount = allPosts.filter((p) => p.status === 'published').length;

  const visiblePosts = allPosts.filter((post) => {
    if (channel === 'x' && post.platform !== 'x') return false;
    if (channel === 'youtube' && post.platform !== 'youtube') return false;
    if (statusFilter === 'draft' && post.status !== 'draft') return false;
    if (statusFilter === 'scheduled' && post.status !== 'scheduled') return false;
    if (statusFilter === 'failed' && post.status !== 'failed') return false;
    if (statusFilter === 'published' && post.status !== 'published') return false;
    return true;
  });

  const navGroups = useMemo<V1SecondaryNavGroup<SocialChannelId>[]>(
    () => [
      {
        label: 'Channels',
        items: [
          {
            id: 'x',
            label: 'X (Twitter)',
            icon: (
              <img
                src="/brand/providers/x.svg"
                alt=""
                width={15}
                height={15}
                style={{ width: 15, height: 15, borderRadius: 4 }}
              />
            ),
            badge: allPosts.filter((p) => p.platform === 'x').length || undefined,
            statusDot: xConnection?.connected ? 'ready' : null,
          },
          {
            id: 'youtube',
            label: 'YouTube',
            icon: (
              <img
                src="/brand/providers/youtube.svg"
                alt=""
                width={15}
                height={15}
                style={{ width: 15, height: 15 }}
              />
            ),
            badge: 'Soon',
          },
          {
            id: 'all',
            label: 'All Channels',
            icon: <MegaphoneIcon weight="regular" />,
          },
        ],
      },
    ],
    [allPosts, xConnection?.connected],
  );

  const headerTitle =
    channel === 'x' ? 'X (Twitter)' : channel === 'youtube' ? 'YouTube' : 'Social Channels';

  const handleConnectXClick = () => {
    startXOAuth.mutate();
  };

  return (
    <V1SecondaryNavLayout
      railTitle="Social"
      railHeader={
        <div style={{ position: 'relative', width: '100%' }}>
          <button
            type="button"
            onClick={() => setProductMenuOpen((v) => !v)}
            style={{
              display: 'flex',
              alignItems: 'center',
              gap: 9,
              width: '100%',
              height: 36,
              padding: '0 10px',
              borderRadius: 10,
              border: '1px solid oklch(91% 0.004 260)',
              background: '#fff',
              color: 'oklch(16% 0.01 260)',
              font: 'inherit',
              fontSize: 13.5,
              fontWeight: 600,
              textAlign: 'left',
              cursor: 'pointer',
              boxShadow: '0 1px 2px oklch(0% 0 0 / 0.03)',
            }}
            aria-expanded={productMenuOpen}
            aria-label="Switch product"
          >
            <SiteMark
              name={activeSite?.name || 'Product'}
              domain={activeSite?.domain}
              logoUrl={activeSite?.logo_url}
              size="small"
            />
            <span
              style={{
                flex: 1,
                minWidth: 0,
                overflow: 'hidden',
                textOverflow: 'ellipsis',
                whiteSpace: 'nowrap',
              }}
            >
              {activeSite?.name || activeSite?.domain || 'Select product'}
            </span>
            <CaretDownIcon
              size={13}
              style={{
                flex: 'none',
                color: 'oklch(50% 0.01 260)',
                transform: productMenuOpen ? 'rotate(180deg)' : undefined,
                transition: 'transform 120ms ease',
              }}
            />
          </button>

          {productMenuOpen && (
            <>
              <div
                style={{ position: 'fixed', inset: 0, zIndex: 30 }}
                onClick={() => setProductMenuOpen(false)}
              />
              <div
                style={{
                  position: 'absolute',
                  top: 'calc(100% + 6px)',
                  left: 0,
                  right: 0,
                  zIndex: 40,
                  background: '#fff',
                  border: '1px solid oklch(89% 0.004 260)',
                  borderRadius: 12,
                  padding: 5,
                  boxShadow: '0 10px 28px oklch(0% 0 0 / 0.1)',
                  display: 'flex',
                  flexDirection: 'column',
                  gap: 2,
                }}
              >
                {allSites.map((s) => {
                  const selected = s.id === effectiveSiteId;
                  return (
                    <button
                      key={s.id}
                      type="button"
                      onClick={() => {
                        setSelectedProductId(s.id);
                        setProductMenuOpen(false);
                        route.onSelectSite?.(s.id);
                      }}
                      style={{
                        display: 'flex',
                        alignItems: 'center',
                        gap: 8,
                        padding: '7px 9px',
                        borderRadius: 8,
                        border: 0,
                        background: selected ? 'oklch(96% 0.003 260)' : 'transparent',
                        color: 'oklch(18% 0.01 260)',
                        font: 'inherit',
                        fontSize: 12.5,
                        fontWeight: selected ? 600 : 500,
                        textAlign: 'left',
                        cursor: 'pointer',
                      }}
                    >
                      <SiteMark name={s.name} domain={s.domain} logoUrl={s.logo_url} size="small" />
                      <span
                        style={{
                          flex: 1,
                          minWidth: 0,
                          overflow: 'hidden',
                          textOverflow: 'ellipsis',
                          whiteSpace: 'nowrap',
                        }}
                      >
                        {s.name || s.domain}
                      </span>
                      {selected && <CheckIcon size={13} weight="bold" />}
                    </button>
                  );
                })}
              </div>
            </>
          )}
        </div>
      }
      railAriaLabel="Social channels navigation"
      groups={navGroups}
      activeId={channel}
      onSelect={(id) => setChannel(id as SocialChannelId)}
      headerTitle={headerTitle}
      headerScope={activeSite?.name || activeSite?.domain}
      wide
      headerActions={
        channel !== 'youtube' ? (
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <div
              style={{
                display: 'inline-flex',
                alignItems: 'center',
                padding: 2,
                borderRadius: 999,
                background: 'oklch(95.5% 0.003 260)',
              }}
            >
              {(
                [
                  ['all', `All (${allPosts.length})`],
                  ['draft', `Drafts (${draftCount})`],
                  ...(scheduledCount > 0
                    ? ([['scheduled', `Scheduled (${scheduledCount})`]] as const)
                    : []),
                  ...(failedCount > 0 ? ([['failed', `Failed (${failedCount})`]] as const) : []),
                  ['published', `Published (${publishedCount})`],
                ] as const
              ).map(([key, label]) => {
                const active = statusFilter === key;
                return (
                  <button
                    key={key}
                    type="button"
                    onClick={() => setStatusFilter(key)}
                    style={{
                      height: 26,
                      padding: '0 11px',
                      border: 0,
                      borderRadius: 999,
                      background: active ? '#fff' : 'transparent',
                      color: active ? 'oklch(16% 0.01 260)' : 'oklch(48% 0.01 260)',
                      font: 'inherit',
                      fontSize: 12,
                      fontWeight: active ? 600 : 520,
                      cursor: 'pointer',
                    }}
                  >
                    {label}
                  </button>
                );
              })}
            </div>

            {publishedCount > 0 && (
              <button
                type="button"
                disabled={syncMetrics.isPending}
                onClick={() => syncMetrics.mutate()}
                style={{
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: 6,
                  height: 30,
                  padding: '0 12px',
                  borderRadius: 999,
                  border: '1px solid oklch(89% 0.004 260)',
                  background: '#fff',
                  color: 'oklch(24% 0.01 260)',
                  font: 'inherit',
                  fontSize: 12,
                  fontWeight: 560,
                  cursor: 'pointer',
                }}
              >
                <ArrowClockwiseIcon size={13} />
                <span>{syncMetrics.isPending ? 'Syncing…' : 'Sync Metrics'}</span>
              </button>
            )}

            <button
              type="button"
              onClick={() => setComposerOpen((v) => !v)}
              style={{
                display: 'inline-flex',
                alignItems: 'center',
                gap: 6,
                height: 30,
                padding: '0 13px',
                borderRadius: 999,
                border: 0,
                background: '#18181b',
                color: '#fff',
                font: 'inherit',
                fontSize: 12,
                fontWeight: 600,
                cursor: 'pointer',
              }}
            >
              <PlusIcon size={13} weight="bold" />
              <span>New post</span>
            </button>
          </div>
        ) : null
      }
    >
      {channel === 'youtube' ? (
        <div
          style={{
            padding: '40px 28px',
            borderRadius: 16,
            border: '1px solid oklch(92% 0.003 260)',
            background: 'var(--surface)',
            display: 'flex',
            flexDirection: 'column',
            alignItems: 'center',
            textAlign: 'center',
            gap: 10,
          }}
        >
          <img
            src="/brand/providers/youtube.svg"
            alt=""
            width={34}
            height={34}
            style={{ width: 34, height: 34, marginBottom: 4 }}
          />
          <strong style={{ fontSize: 15, color: 'oklch(18% 0.01 260)' }}>
            YouTube for {activeSite?.name || 'this product'} is coming next
          </strong>
          <p
            style={{
              margin: 0,
              maxWidth: 460,
              fontSize: 13,
              lineHeight: 1.5,
              color: 'oklch(48% 0.01 260)',
            }}
          >
            Draft and manage video titles, descriptions, chapters, and community posts for your
            product’s official YouTube channel.
          </p>
        </div>
      ) : socialQuery.isPending ? (
        <div
          style={{ display: 'flex', flexDirection: 'column', gap: 14 }}
          aria-busy="true"
          aria-label="Loading social posts"
        >
          <div
            style={{
              padding: '13px 18px',
              borderRadius: 14,
              border: '1px solid oklch(92% 0.003 260)',
              background: 'var(--surface)',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              gap: 12,
            }}
            aria-hidden="true"
          >
            <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
              <span className="skeleton" style={{ width: 22, height: 22, borderRadius: 6 }} />
              <span className="skeleton" style={{ width: 220, height: 13, borderRadius: 6 }} />
            </div>
            <span className="skeleton" style={{ width: 84, height: 28, borderRadius: 999 }} />
          </div>
          {Array.from({ length: 2 }, (_, idx) => (
            <div
              key={idx}
              style={{
                padding: '18px 20px',
                borderRadius: 16,
                border: '1px solid oklch(91% 0.004 260)',
                background: 'var(--surface)',
                display: 'flex',
                flexDirection: 'column',
                gap: 12,
              }}
              aria-hidden="true"
            >
              <div
                style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}
              >
                <div style={{ display: 'flex', alignItems: 'center', gap: 9 }}>
                  <span className="skeleton" style={{ width: 24, height: 24, borderRadius: 6 }} />
                  <span className="skeleton" style={{ width: 110, height: 13, borderRadius: 6 }} />
                  <span className="skeleton" style={{ width: 52, height: 18, borderRadius: 999 }} />
                </div>
                <span className="skeleton" style={{ width: 64, height: 12, borderRadius: 6 }} />
              </div>
              <span className="skeleton" style={{ width: '92%', height: 14, borderRadius: 6 }} />
              <span className="skeleton" style={{ width: '74%', height: 14, borderRadius: 6 }} />
            </div>
          ))}
        </div>
      ) : (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
          {/* 1. Non-blocking X Account Connection Bar (Postiz-style 1-click OAuth redirect) */}
          {xConnection ? (
            <div
              style={{
                padding: '12px 16px',
                borderRadius: 14,
                border: '1px solid oklch(92% 0.003 260)',
                background: 'var(--surface)',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                gap: 12,
              }}
            >
              <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
                {xConnection.avatarUrl ? (
                  <img
                    src={xConnection.avatarUrl}
                    alt=""
                    width={24}
                    height={24}
                    style={{ width: 24, height: 24, borderRadius: '50%' }}
                  />
                ) : (
                  <img
                    src="/brand/providers/x.svg"
                    alt=""
                    width={22}
                    height={22}
                    style={{ width: 22, height: 22, borderRadius: 6 }}
                  />
                )}
                <div style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 13 }}>
                  <strong style={{ color: 'oklch(16% 0.01 260)' }}>@{xConnection.handle}</strong>
                  {xConnection.verified && (
                    <span
                      style={{
                        display: 'inline-flex',
                        alignItems: 'center',
                        gap: 4,
                        padding: '1px 7px',
                        borderRadius: 999,
                        background: 'oklch(94% 0.04 245)',
                        color: 'oklch(38% 0.14 245)',
                        fontSize: 11,
                        fontWeight: 600,
                      }}
                    >
                      <CheckCircleIcon size={12} weight="fill" />
                      <span>Verified · 4,000 chars</span>
                    </span>
                  )}
                  <span style={{ color: 'oklch(50% 0.01 260)' }}>
                    Connected · 1-click API publishing active
                  </span>
                </div>
              </div>
              <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                <button
                  type="button"
                  disabled={startXOAuth.isPending}
                  onClick={() => startXOAuth.mutate()}
                  style={{
                    height: 28,
                    padding: '0 11px',
                    borderRadius: 999,
                    border: '1px solid oklch(89% 0.004 260)',
                    background: 'var(--surface)',
                    color: 'oklch(28% 0.01 260)',
                    font: 'inherit',
                    fontSize: 12,
                    fontWeight: 560,
                    cursor: 'pointer',
                  }}
                >
                  {startXOAuth.isPending ? 'Opening X…' : 'Reconnect'}
                </button>
                <button
                  type="button"
                  disabled={disconnectX.isPending}
                  onClick={() => disconnectX.mutate()}
                  style={{
                    height: 28,
                    padding: '0 11px',
                    borderRadius: 999,
                    border: '1px solid oklch(89% 0.004 260)',
                    background: 'var(--surface)',
                    color: 'oklch(42% 0.01 260)',
                    font: 'inherit',
                    fontSize: 12,
                    fontWeight: 550,
                    cursor: 'pointer',
                  }}
                >
                  Disconnect
                </button>
              </div>
            </div>
          ) : (
            <div
              style={{
                padding: '13px 16px',
                borderRadius: 14,
                border: '1px solid oklch(91% 0.004 260)',
                background: 'oklch(98.5% 0.002 260)',
                display: 'flex',
                flexDirection: 'column',
                gap: 10,
              }}
            >
              <div
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  gap: 12,
                  flexWrap: 'wrap',
                }}
              >
                <div style={{ display: 'flex', alignItems: 'center', gap: 10, minWidth: 0 }}>
                  <img
                    src="/brand/providers/x.svg"
                    alt=""
                    width={22}
                    height={22}
                    style={{ width: 22, height: 22, borderRadius: 6, flex: 'none' }}
                  />
                  <div style={{ fontSize: 13, color: 'oklch(28% 0.01 260)' }}>
                    <strong style={{ color: 'oklch(16% 0.01 260)' }}>
                      X account not connected for {activeSite?.name || 'this product'}
                    </strong>
                    <span style={{ color: 'oklch(48% 0.01 260)', marginLeft: 6 }}>
                      You can draft posts and use <strong>Open in X ↗</strong> immediately, or
                      connect X for 1-click API publishing.
                    </span>
                  </div>
                </div>
                <div style={{ display: 'flex', alignItems: 'center', gap: 8, flex: 'none' }}>
                  <button
                    type="button"
                    disabled={startXOAuth.isPending}
                    onClick={handleConnectXClick}
                    style={{
                      display: 'inline-flex',
                      alignItems: 'center',
                      gap: 6,
                      height: 30,
                      padding: '0 14px',
                      borderRadius: 999,
                      border: 0,
                      background: '#18181b',
                      color: '#fff',
                      font: 'inherit',
                      fontSize: 12,
                      fontWeight: 600,
                      cursor: 'pointer',
                    }}
                  >
                    <span>{startXOAuth.isPending ? 'Opening X…' : 'Connect X'}</span>
                    <ArrowUpRightIcon size={12} weight="bold" />
                  </button>
                </div>
              </div>

              {startXOAuth.isError && (
                <p style={{ margin: 0, fontSize: 12, color: 'oklch(52% 0.19 25)' }}>
                  {startXOAuth.error instanceof Error
                    ? startXOAuth.error.message
                    : 'Could not authorize X account.'}
                </p>
              )}
            </div>
          )}

          {/* Media Write Permission Warning Banner */}
          {xConnection?.connected && xConnection.mediaWriteGranted === false && (
            <div
              role="alert"
              style={{
                padding: '11px 15px',
                borderRadius: 12,
                border: '1px solid rgba(217, 119, 6, 0.35)',
                background: 'rgba(254, 243, 199, 0.55)',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                gap: 12,
                flexWrap: 'wrap',
              }}
            >
              <div
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  gap: 9,
                  fontSize: 12.5,
                  color: '#92400e',
                }}
              >
                <WarningCircleIcon size={16} weight="fill" />
                <span>
                  @{xConnection.handle} is missing <strong>media.write</strong> permission.
                  Reconnect X to publish posts with images, GIFs, or videos.
                </span>
              </div>
              <button
                type="button"
                disabled={startXOAuth.isPending}
                onClick={() => startXOAuth.mutate()}
                style={{
                  height: 28,
                  padding: '0 12px',
                  borderRadius: 999,
                  border: '1px solid rgba(180, 83, 9, 0.35)',
                  background: '#fff',
                  color: '#92400e',
                  font: 'inherit',
                  fontSize: 12,
                  fontWeight: 600,
                  cursor: 'pointer',
                }}
              >
                {startXOAuth.isPending ? 'Opening X…' : 'Reconnect X'}
              </button>
            </div>
          )}

          {/* 3. Manual / Advanced Post, Thread & X Article Composer */}
          {composerOpen && (
            <div
              style={{
                padding: '18px 20px',
                borderRadius: 16,
                border: '1px solid oklch(88% 0.004 260)',
                background: 'var(--surface)',
                display: 'flex',
                flexDirection: 'column',
                gap: 12,
              }}
            >
              <div
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  gap: 8,
                  flexWrap: 'wrap',
                }}
              >
                <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
                  <div
                    role="tablist"
                    aria-label="Composer mode"
                    style={{
                      display: 'inline-flex',
                      padding: 2,
                      borderRadius: 999,
                      background: 'oklch(95% 0.003 260)',
                    }}
                  >
                    {(
                      [
                        ['post', 'Post / Thread'],
                        ['x_article', 'X Article'],
                      ] as const
                    ).map(([mode, label]) => (
                      <button
                        key={mode}
                        type="button"
                        role="tab"
                        aria-selected={composerMode === mode}
                        onClick={() => setComposerMode(mode)}
                        style={{
                          height: 26,
                          padding: '0 11px',
                          border: 0,
                          borderRadius: 999,
                          background: composerMode === mode ? '#fff' : 'transparent',
                          color:
                            composerMode === mode ? 'oklch(16% 0.01 260)' : 'oklch(48% 0.01 260)',
                          font: 'inherit',
                          fontSize: 12,
                          fontWeight: composerMode === mode ? 600 : 500,
                          cursor: 'pointer',
                        }}
                      >
                        {label}
                      </button>
                    ))}
                  </div>
                  <strong style={{ fontSize: 13.5, color: 'oklch(16% 0.01 260)' }}>
                    {xConnection ? `@${xConnection.handle}` : ''}
                  </strong>
                </div>
                {composerMode === 'post' && (
                  <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
                    <button
                      type="button"
                      onClick={() => {
                        const slug =
                          normalizeClientCampaignSlug(composerCampaignSlug) ||
                          generateCampaignSlug();
                        if (!composerCampaignSlug.trim()) setComposerCampaignSlug(slug);
                        const plugUrl = buildUtmPlugUrl(activeSite?.domain, slug);
                        setComposerTweets((prev) => [
                          ...prev,
                          `Try ${activeSite?.name || 'it'} here → ${plugUrl}`,
                        ]);
                      }}
                      style={{
                        display: 'inline-flex',
                        alignItems: 'center',
                        gap: 5,
                        border: 0,
                        background: 'transparent',
                        color: 'oklch(42% 0.01 260)',
                        font: 'inherit',
                        fontSize: 12,
                        fontWeight: 600,
                        cursor: 'pointer',
                      }}
                    >
                      <LinkSimpleIcon size={13} />
                      <span>+ Add UTM plug reply</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => setComposerTweets((prev) => [...prev, ''])}
                      style={{
                        border: 0,
                        background: 'transparent',
                        color: 'oklch(24% 0.01 260)',
                        font: 'inherit',
                        fontSize: 12,
                        fontWeight: 600,
                        cursor: 'pointer',
                      }}
                    >
                      + Add thread tweet
                    </button>
                  </div>
                )}
              </div>

              {composerMode === 'x_article' ? (
                <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
                  <input
                    type="text"
                    value={articleTitle}
                    onChange={(e) => setArticleTitle(e.target.value)}
                    placeholder="Article title"
                    aria-label="Article title"
                    style={{
                      width: '100%',
                      height: 38,
                      padding: '0 12px',
                      borderRadius: 10,
                      border: '1px solid oklch(90% 0.004 260)',
                      background: '#fff',
                      font: 'inherit',
                      fontSize: 14,
                      fontWeight: 600,
                    }}
                  />
                  <input
                    type="text"
                    value={articleSubtitle}
                    onChange={(e) => setArticleSubtitle(e.target.value)}
                    placeholder="Subtitle (optional)"
                    aria-label="Article subtitle"
                    style={{
                      width: '100%',
                      height: 36,
                      padding: '0 12px',
                      borderRadius: 10,
                      border: '1px solid oklch(90% 0.004 260)',
                      background: '#fff',
                      font: 'inherit',
                      fontSize: 13,
                    }}
                  />
                  <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
                    <input
                      type="text"
                      value={articleCoverUrl}
                      onChange={(e) => setArticleCoverUrl(e.target.value)}
                      placeholder="Cover image CDN URL (optional)"
                      aria-label="Article cover image URL"
                      style={{
                        flex: 1,
                        minWidth: 200,
                        height: 36,
                        padding: '0 12px',
                        borderRadius: 10,
                        border: '1px solid oklch(90% 0.004 260)',
                        background: '#fff',
                        font: 'inherit',
                        fontSize: 12.5,
                      }}
                    />
                    <label
                      style={{
                        display: 'inline-flex',
                        alignItems: 'center',
                        gap: 6,
                        height: 36,
                        padding: '0 12px',
                        borderRadius: 10,
                        border: '1px solid oklch(89% 0.004 260)',
                        background: '#fff',
                        color: 'oklch(24% 0.01 260)',
                        fontSize: 12,
                        fontWeight: 560,
                        cursor: composerUploading ? 'wait' : 'pointer',
                      }}
                    >
                      <UploadSimpleIcon size={13} />
                      <span>{composerUploading ? 'Uploading…' : 'Upload cover'}</span>
                      <input
                        type="file"
                        accept="image/jpeg,image/png,image/webp"
                        hidden
                        disabled={composerUploading}
                        onChange={(e) => {
                          void handleArticleCoverSelect(e.target.files);
                          e.target.value = '';
                        }}
                      />
                    </label>
                  </div>
                  <textarea
                    rows={8}
                    value={articleMarkdown}
                    onChange={(e) => setArticleMarkdown(e.target.value)}
                    placeholder="Write article body in Markdown..."
                    aria-label="Article markdown body"
                    style={{
                      width: '100%',
                      padding: '10px 12px',
                      borderRadius: 12,
                      border: '1px solid oklch(90% 0.004 260)',
                      background: 'oklch(99% 0.001 260)',
                      font: 'inherit',
                      fontSize: 13.5,
                      lineHeight: 1.5,
                      resize: 'vertical',
                    }}
                  />
                  <input
                    type="text"
                    value={articleCanonicalUrl}
                    onChange={(e) => setArticleCanonicalUrl(e.target.value)}
                    placeholder="Canonical URL (optional)"
                    aria-label="Article canonical URL"
                    style={{
                      width: '100%',
                      height: 36,
                      padding: '0 12px',
                      borderRadius: 10,
                      border: '1px solid oklch(90% 0.004 260)',
                      background: '#fff',
                      font: 'inherit',
                      fontSize: 12.5,
                    }}
                  />
                </div>
              ) : (
                <>
                  {composerTweets.map((tweet, idx) => {
                    const overLimit = tweet.length > maxChars;
                    return (
                      <div key={idx} style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
                        <textarea
                          rows={3}
                          value={tweet}
                          onChange={(e) => {
                            const next = [...composerTweets];
                            next[idx] = e.target.value;
                            setComposerTweets(next);
                          }}
                          placeholder={
                            idx === 0
                              ? 'Opening post (keep link-free for best X reach)…'
                              : `Thread reply #${idx + 1}…`
                          }
                          style={{
                            width: '100%',
                            padding: '10px 12px',
                            borderRadius: 12,
                            border: `1px solid ${overLimit ? '#dc2626' : 'oklch(90% 0.004 260)'}`,
                            background: 'oklch(99% 0.001 260)',
                            font: 'inherit',
                            fontSize: 13.5,
                            lineHeight: 1.45,
                            resize: 'vertical',
                          }}
                        />
                        <div
                          style={{
                            display: 'flex',
                            justifyContent: 'space-between',
                            alignItems: 'center',
                            fontSize: 11.5,
                            color: overLimit ? '#dc2626' : 'oklch(54% 0.01 260)',
                          }}
                        >
                          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                            <span>
                              {composerTweets.length > 1
                                ? `Post ${idx + 1}/${composerTweets.length}`
                                : 'Single post'}
                            </span>
                            {composerTweets.length > 1 && (
                              <button
                                type="button"
                                onClick={() =>
                                  setComposerTweets((prev) => prev.filter((_, i) => i !== idx))
                                }
                                style={{
                                  border: 0,
                                  background: 'transparent',
                                  color: 'oklch(50% 0.01 260)',
                                  fontSize: 11.5,
                                  cursor: 'pointer',
                                  padding: 0,
                                }}
                              >
                                Remove
                              </button>
                            )}
                          </div>
                          <span>
                            {tweet.length} / {maxChars}
                          </span>
                        </div>
                      </div>
                    );
                  })}

                  {/* Media Upload Control (Images / GIF / MP4) */}
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                    <div
                      style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}
                    >
                      <label
                        style={{
                          display: 'inline-flex',
                          alignItems: 'center',
                          gap: 6,
                          height: 32,
                          padding: '0 12px',
                          borderRadius: 999,
                          border: '1px solid oklch(89% 0.004 260)',
                          background: '#fff',
                          color: 'oklch(24% 0.01 260)',
                          fontSize: 12,
                          fontWeight: 560,
                          cursor: composerUploading ? 'wait' : 'pointer',
                        }}
                      >
                        <UploadSimpleIcon size={13} />
                        <span>
                          {composerUploading ? 'Uploading media…' : 'Upload image / GIF / MP4'}
                        </span>
                        <input
                          type="file"
                          accept="image/jpeg,image/png,image/webp,image/gif,video/mp4"
                          hidden
                          disabled={composerUploading}
                          onChange={(e) => {
                            void handleComposerMediaSelect(e.target.files);
                            e.target.value = '';
                          }}
                        />
                      </label>
                      <span style={{ fontSize: 11.5, color: 'oklch(54% 0.01 260)' }}>
                        Up to 4 images or 1 GIF/MP4 (max 128 MB)
                      </span>
                    </div>
                    {composerMediaUrls.length > 0 && (
                      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 10 }}>
                        {composerMediaUrls.map((url, mIdx) => (
                          <div
                            key={`${url}-${mIdx}`}
                            style={{
                              display: 'flex',
                              flexDirection: 'column',
                              gap: 4,
                              width: isVideoMediaUrl(url) ? 260 : 140,
                            }}
                          >
                            <div style={{ position: 'relative' }}>
                              {isVideoMediaUrl(url) ? (
                                <video
                                  src={url}
                                  controls
                                  style={{
                                    width: '100%',
                                    maxHeight: 160,
                                    borderRadius: 10,
                                    border: '1px solid oklch(90% 0.004 260)',
                                    background: '#000',
                                  }}
                                />
                              ) : (
                                <img
                                  src={url}
                                  alt={composerMediaAltTexts[mIdx] || 'Uploaded media preview'}
                                  style={{
                                    width: '100%',
                                    height: 96,
                                    objectFit: 'cover',
                                    borderRadius: 10,
                                    border: '1px solid oklch(90% 0.004 260)',
                                  }}
                                />
                              )}
                              <button
                                type="button"
                                aria-label="Remove media"
                                onClick={() => {
                                  setComposerMediaUrls((prev) => prev.filter((_, i) => i !== mIdx));
                                  setComposerMediaAltTexts((prev) =>
                                    prev.filter((_, i) => i !== mIdx),
                                  );
                                }}
                                style={{
                                  position: 'absolute',
                                  top: 4,
                                  right: 4,
                                  width: 22,
                                  height: 22,
                                  borderRadius: '50%',
                                  border: 0,
                                  background: 'rgba(0,0,0,0.68)',
                                  color: '#fff',
                                  fontSize: 12,
                                  cursor: 'pointer',
                                }}
                              >
                                ×
                              </button>
                            </div>
                            {!isVideoMediaUrl(url) && (
                              <input
                                type="text"
                                value={composerMediaAltTexts[mIdx] ?? ''}
                                onChange={(e) => {
                                  const val = e.target.value;
                                  setComposerMediaAltTexts((prev) => {
                                    const next = [...prev];
                                    next[mIdx] = val;
                                    return next;
                                  });
                                }}
                                placeholder="Alt text (optional)"
                                aria-label={`Alt text for media ${mIdx + 1}`}
                                style={{
                                  width: '100%',
                                  height: 28,
                                  padding: '0 8px',
                                  borderRadius: 8,
                                  border: '1px solid oklch(90% 0.004 260)',
                                  font: 'inherit',
                                  fontSize: 11.5,
                                }}
                              />
                            )}
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                </>
              )}

              {/* Settings Row */}
              <div
                style={{
                  display: 'grid',
                  gridTemplateColumns: 'repeat(auto-fit, minmax(190px, 1fr))',
                  gap: 10,
                  paddingTop: 6,
                }}
              >
                {composerMode === 'post' && (
                  <>
                    <div>
                      <label
                        style={{
                          display: 'block',
                          fontSize: 11.5,
                          fontWeight: 550,
                          color: 'oklch(46% 0.01 260)',
                          marginBottom: 4,
                        }}
                      >
                        Who can reply
                      </label>
                      <GrokSelect
                        value={composerReplySettings}
                        onChange={(v) => setComposerReplySettings(v as SiteSocialReplySettings)}
                        options={REPLY_SETTINGS_OPTIONS}
                        ariaLabel="Who can reply"
                      />
                    </div>
                    <div>
                      <label
                        style={{
                          display: 'block',
                          fontSize: 11.5,
                          fontWeight: 550,
                          color: 'oklch(46% 0.01 260)',
                          marginBottom: 4,
                        }}
                      >
                        X Community URL or ID (optional)
                      </label>
                      <input
                        type="text"
                        value={composerCommunity}
                        onChange={(e) => setComposerCommunity(e.target.value)}
                        placeholder="https://x.com/i/communities/…"
                        style={{
                          width: '100%',
                          height: 36,
                          padding: '0 11px',
                          borderRadius: 10,
                          border: '1px solid oklch(90% 0.004 260)',
                          background: '#fff',
                          font: 'inherit',
                          fontSize: 12.5,
                        }}
                      />
                    </div>
                    <div>
                      <label
                        style={{
                          display: 'block',
                          fontSize: 11.5,
                          fontWeight: 550,
                          color: 'oklch(46% 0.01 260)',
                          marginBottom: 4,
                        }}
                      >
                        Schedule for (optional)
                      </label>
                      <input
                        type="datetime-local"
                        value={composerScheduledFor}
                        onChange={(e) => setComposerScheduledFor(e.target.value)}
                        style={{
                          width: '100%',
                          height: 36,
                          padding: '0 11px',
                          borderRadius: 10,
                          border: '1px solid oklch(90% 0.004 260)',
                          background: '#fff',
                          font: 'inherit',
                          fontSize: 12.5,
                        }}
                      />
                    </div>
                  </>
                )}
                <div>
                  <label
                    style={{
                      display: 'block',
                      fontSize: 11.5,
                      fontWeight: 550,
                      color: 'oklch(46% 0.01 260)',
                      marginBottom: 4,
                    }}
                  >
                    Campaign / ?via= slug (optional)
                  </label>
                  <input
                    type="text"
                    value={composerCampaignSlug}
                    onChange={(e) => setComposerCampaignSlug(e.target.value)}
                    placeholder="x-launch-dec"
                    style={{
                      width: '100%',
                      height: 36,
                      padding: '0 11px',
                      borderRadius: 10,
                      border: '1px solid oklch(90% 0.004 260)',
                      background: '#fff',
                      font: 'inherit',
                      fontSize: 12.5,
                    }}
                  />
                </div>
                {composerMode === 'post' && (
                  <div>
                    <label
                      style={{
                        display: 'block',
                        fontSize: 11.5,
                        fontWeight: 550,
                        color: 'oklch(46% 0.01 260)',
                        marginBottom: 4,
                      }}
                    >
                      Quote Tweet ID (optional)
                    </label>
                    <input
                      type="text"
                      value={composerQuoteTweetId}
                      onChange={(e) => setComposerQuoteTweetId(e.target.value)}
                      placeholder="1890123456789012345"
                      style={{
                        width: '100%',
                        height: 36,
                        padding: '0 11px',
                        borderRadius: 10,
                        border: '1px solid oklch(90% 0.004 260)',
                        background: '#fff',
                        font: 'inherit',
                        fontSize: 12.5,
                      }}
                    />
                  </div>
                )}
              </div>

              {/* Collapsible Auto-Plug Settings */}
              {composerMode === 'post' && (
                <div
                  style={{
                    borderRadius: 12,
                    border: '1px solid oklch(91% 0.004 260)',
                    background: 'oklch(98.5% 0.002 260)',
                    padding: '8px 12px',
                  }}
                >
                  <button
                    type="button"
                    aria-expanded={composerAutoPlugOpen}
                    onClick={() => setComposerAutoPlugOpen((v) => !v)}
                    style={{
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'space-between',
                      width: '100%',
                      border: 0,
                      background: 'transparent',
                      color: 'oklch(30% 0.01 260)',
                      font: 'inherit',
                      fontSize: 12,
                      fontWeight: 600,
                      cursor: 'pointer',
                      padding: 0,
                    }}
                  >
                    <span>Auto-Plug reply (optional)</span>
                    <CaretDownIcon
                      size={13}
                      style={{
                        transform: composerAutoPlugOpen ? 'rotate(180deg)' : undefined,
                        transition: 'transform 120ms ease',
                      }}
                    />
                  </button>
                  {composerAutoPlugOpen && (
                    <div
                      style={{
                        display: 'grid',
                        gridTemplateColumns: 'repeat(auto-fit, minmax(160px, 1fr))',
                        gap: 8,
                        marginTop: 10,
                      }}
                    >
                      <textarea
                        rows={2}
                        value={composerAutoPlugText}
                        onChange={(e) => setComposerAutoPlugText(e.target.value)}
                        placeholder="Reply text posted automatically after delay..."
                        aria-label="Auto-plug reply text"
                        style={{
                          gridColumn: '1 / -1',
                          width: '100%',
                          padding: '8px 10px',
                          borderRadius: 10,
                          border: '1px solid oklch(90% 0.004 260)',
                          background: '#fff',
                          font: 'inherit',
                          fontSize: 12.5,
                        }}
                      />
                      <div>
                        <label
                          style={{
                            display: 'block',
                            fontSize: 11,
                            color: 'oklch(48% 0.01 260)',
                            marginBottom: 3,
                          }}
                        >
                          Delay (minutes)
                        </label>
                        <input
                          type="number"
                          min={1}
                          max={10080}
                          value={composerAutoPlugDelay}
                          onChange={(e) => setComposerAutoPlugDelay(e.target.value)}
                          style={{
                            width: '100%',
                            height: 34,
                            padding: '0 10px',
                            borderRadius: 9,
                            border: '1px solid oklch(90% 0.004 260)',
                            background: '#fff',
                            font: 'inherit',
                            fontSize: 12.5,
                          }}
                        />
                      </div>
                      <div>
                        <label
                          style={{
                            display: 'block',
                            fontSize: 11,
                            color: 'oklch(48% 0.01 260)',
                            marginBottom: 3,
                          }}
                        >
                          Min likes (optional)
                        </label>
                        <input
                          type="number"
                          min={0}
                          value={composerAutoPlugMinLikes}
                          onChange={(e) => setComposerAutoPlugMinLikes(e.target.value)}
                          placeholder="0 (always reply)"
                          style={{
                            width: '100%',
                            height: 34,
                            padding: '0 10px',
                            borderRadius: 9,
                            border: '1px solid oklch(90% 0.004 260)',
                            background: '#fff',
                            font: 'inherit',
                            fontSize: 12.5,
                          }}
                        />
                      </div>
                    </div>
                  )}
                </div>
              )}

              <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8, paddingTop: 4 }}>
                <button
                  type="button"
                  onClick={() => setComposerOpen(false)}
                  style={{
                    height: 32,
                    padding: '0 13px',
                    borderRadius: 999,
                    border: '1px solid oklch(89% 0.004 260)',
                    background: '#fff',
                    color: 'oklch(36% 0.01 260)',
                    font: 'inherit',
                    fontSize: 12.5,
                    fontWeight: 560,
                    cursor: 'pointer',
                  }}
                >
                  Cancel
                </button>
                <button
                  type="button"
                  disabled={
                    createDraft.isPending ||
                    composerUploading ||
                    (composerMode === 'x_article'
                      ? !articleTitle.trim() || !articleMarkdown.trim()
                      : !composerTweets.some((t) => t.trim()) ||
                        composerTweets.some((t) => t.length > maxChars))
                  }
                  onClick={() => {
                    const plugText = composerAutoPlugText.trim();
                    const parsedDelay = Math.max(
                      1,
                      Math.trunc(Number(composerAutoPlugDelay) || 15),
                    );
                    const parsedMinLikes = composerAutoPlugMinLikes.trim()
                      ? Math.max(0, Math.trunc(Number(composerAutoPlugMinLikes) || 0))
                      : null;
                    if (composerMode === 'x_article') {
                      createDraft.mutate({
                        kind: 'x_article',
                        tweets: [articleTitle.trim()],
                        mediaUrls: [],
                        mediaAltTexts: [],
                        article: {
                          title: articleTitle.trim(),
                          subtitle: articleSubtitle.trim() || null,
                          coverImageUrl: articleCoverUrl.trim() || null,
                          markdown: articleMarkdown.trim(),
                          canonicalUrl: articleCanonicalUrl.trim() || null,
                        },
                        replySettings: 'everyone',
                        communityId: null,
                        scheduledFor: null,
                        quoteTweetId: null,
                        campaignSlug: composerCampaignSlug.trim() || null,
                        autoPlug: null,
                      });
                      return;
                    }
                    createDraft.mutate({
                      kind: 'post',
                      tweets: composerTweets,
                      mediaUrls: composerMediaUrls,
                      mediaAltTexts: composerMediaAltTexts,
                      replySettings: composerReplySettings,
                      communityId: composerCommunity.trim() || null,
                      scheduledFor: composerScheduledFor
                        ? new Date(composerScheduledFor).toISOString()
                        : null,
                      quoteTweetId: composerQuoteTweetId.trim() || null,
                      campaignSlug: composerCampaignSlug.trim() || null,
                      autoPlug: plugText
                        ? {
                            text: plugText,
                            delayMinutes: parsedDelay,
                            minLikes: parsedMinLikes,
                          }
                        : null,
                    });
                  }}
                  style={{
                    height: 32,
                    padding: '0 15px',
                    borderRadius: 999,
                    border: 0,
                    background: '#18181b',
                    color: '#fff',
                    font: 'inherit',
                    fontSize: 12.5,
                    fontWeight: 600,
                    cursor: 'pointer',
                  }}
                >
                  {createDraft.isPending
                    ? 'Saving…'
                    : composerMode === 'x_article'
                      ? 'Save Article Draft'
                      : composerScheduledFor
                        ? 'Schedule Post'
                        : 'Save to Drafts'}
                </button>
              </div>
            </div>
          )}

          {/* Action Error Banner */}
          {socialActionError && (
            <div
              role="alert"
              style={{
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                gap: 12,
                padding: '10px 14px',
                borderRadius: 12,
                border: '1px solid oklch(86% 0.06 25)',
                background: 'oklch(97.5% 0.015 25)',
                color: 'oklch(38% 0.14 25)',
                fontSize: 13,
              }}
            >
              <span>{socialActionError}</span>
              <button
                type="button"
                onClick={() => setSocialActionError(null)}
                style={{
                  border: 0,
                  background: 'transparent',
                  color: 'inherit',
                  font: 'inherit',
                  fontSize: 12,
                  fontWeight: 600,
                  cursor: 'pointer',
                }}
              >
                Dismiss
              </button>
            </div>
          )}

          {/* 4. Posts Feed (Drafts, Scheduled & Published) */}
          {socialQuery.isError && !socialQuery.data ? (
            <div className="mika-mail-empty-pane" role="alert">
              <strong>Social feed is unavailable</strong>
              <p>
                {socialQuery.error instanceof Error
                  ? socialQuery.error.message
                  : 'Could not load X drafts and published posts right now.'}
              </p>
              <button
                type="button"
                className="mika-mail-secondary-btn"
                onClick={() => void socialQuery.refetch()}
              >
                Try again
              </button>
            </div>
          ) : visiblePosts.length === 0 ? (
            <div
              style={{
                padding: '38px 24px',
                borderRadius: 16,
                border: '1px solid oklch(92% 0.003 260)',
                background: 'var(--surface)',
                textAlign: 'center',
                color: 'oklch(50% 0.01 260)',
                fontSize: 13.5,
              }}
            >
              No {statusFilter === 'all' ? '' : `${statusFilter} `}posts for{' '}
              <strong>{activeSite?.name || 'this product'}</strong> yet. Click{' '}
              <strong>New post</strong> to create a draft.
            </div>
          ) : (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
              {visiblePosts.map((post) => {
                const isEditing = editingPostUid === post.uid;
                const replyBadge = replySettingLabel(post.replySettings);
                const intentUrl = `https://x.com/intent/tweet?text=${encodeURIComponent(post.tweets.join('\n\n'))}`;

                return (
                  <article
                    key={post.uid}
                    style={{
                      padding: '18px 20px',
                      borderRadius: 16,
                      border: '1px solid oklch(91% 0.004 260)',
                      background: 'var(--surface)',
                      display: 'flex',
                      flexDirection: 'column',
                      gap: 12,
                    }}
                  >
                    {/* Card Header */}
                    <div
                      style={{
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'space-between',
                        gap: 10,
                        flexWrap: 'wrap',
                      }}
                    >
                      <div
                        style={{
                          display: 'flex',
                          alignItems: 'center',
                          gap: 8,
                          flexWrap: 'wrap',
                        }}
                      >
                        <img
                          src="/brand/providers/x.svg"
                          alt=""
                          width={18}
                          height={18}
                          style={{ width: 18, height: 18, borderRadius: 4 }}
                        />
                        <strong style={{ fontSize: 13.5, color: 'oklch(16% 0.01 260)' }}>
                          {xConnection?.handle
                            ? `@${xConnection.handle}`
                            : activeSite?.name || activeSite?.domain}
                        </strong>

                        {/* Status Pill */}
                        <span
                          style={{
                            padding: '2px 8px',
                            borderRadius: 999,
                            fontSize: 11.5,
                            fontWeight: 600,
                            background:
                              post.status === 'published'
                                ? 'oklch(94% 0.04 150)'
                                : post.status === 'scheduled'
                                  ? 'oklch(94% 0.04 245)'
                                  : post.status === 'failed'
                                    ? 'oklch(95% 0.04 25)'
                                    : post.publishUncertain
                                      ? 'rgba(245, 158, 11, 0.14)'
                                      : 'oklch(95% 0.004 260)',
                            color:
                              post.status === 'published'
                                ? 'oklch(32% 0.09 150)'
                                : post.status === 'scheduled'
                                  ? 'oklch(36% 0.12 245)'
                                  : post.status === 'failed'
                                    ? '#b91c1c'
                                    : post.publishUncertain
                                      ? '#b45309'
                                      : 'oklch(42% 0.01 260)',
                          }}
                        >
                          {post.status === 'published'
                            ? 'Published'
                            : post.status === 'scheduled'
                              ? 'Scheduled'
                              : post.status === 'failed'
                                ? 'Failed'
                                : post.publishUncertain
                                  ? 'Needs reconciliation'
                                  : post.status === 'publishing'
                                    ? 'Publishing…'
                                    : 'Draft'}
                        </span>

                        {post.kind === 'x_article' && (
                          <span
                            style={{
                              padding: '2px 8px',
                              borderRadius: 999,
                              background: 'oklch(95% 0.02 280)',
                              color: 'oklch(36% 0.1 280)',
                              fontSize: 11.5,
                              fontWeight: 600,
                            }}
                          >
                            X Article
                          </span>
                        )}

                        {post.campaignSlug && (
                          <span style={{ fontSize: 11.5, color: 'oklch(50% 0.01 260)' }}>
                            via {post.campaignSlug}
                          </span>
                        )}

                        {post.tweets.length > 1 && (
                          <span style={{ fontSize: 12, color: 'oklch(52% 0.01 260)' }}>
                            Thread · {post.tweets.length} posts
                          </span>
                        )}

                        {post.communityId && (
                          <span
                            style={{
                              display: 'inline-flex',
                              alignItems: 'center',
                              gap: 4,
                              padding: '2px 8px',
                              borderRadius: 999,
                              background: 'oklch(96% 0.004 260)',
                              color: 'oklch(40% 0.01 260)',
                              fontSize: 11.5,
                            }}
                          >
                            <UsersThreeIcon size={12} />
                            <span>Community #{post.communityId.slice(-6)}</span>
                          </span>
                        )}

                        {replyBadge && (
                          <span style={{ fontSize: 11.5, color: 'oklch(52% 0.01 260)' }}>
                            · {replyBadge}
                          </span>
                        )}
                      </div>

                      <span style={{ fontSize: 12, color: 'oklch(54% 0.01 260)' }}>
                        {post.status === 'scheduled' && post.scheduledFor ? (
                          <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
                            <CalendarBlankIcon size={12} />
                            <span>Scheduled {new Date(post.scheduledFor).toLocaleString()}</span>
                          </span>
                        ) : (
                          formatRelative(post.publishedAt || post.updatedAt)
                        )}
                      </span>
                    </div>

                    {/* Failed / Account-Changed Notice Strip */}
                    {(post.status === 'failed' || post.lastErrorCode === 'x_account_changed') &&
                      (post.lastErrorCode || post.lastErrorMessage) && (
                        <div
                          role="alert"
                          style={{
                            padding: '9px 12px',
                            borderRadius: 10,
                            border: '1px solid oklch(88% 0.05 25)',
                            background: 'oklch(98% 0.015 25)',
                            color: '#991b1b',
                            fontSize: 12,
                            display: 'flex',
                            flexDirection: 'column',
                            gap: 2,
                          }}
                        >
                          <strong>
                            {post.lastErrorCode === 'x_account_changed'
                              ? 'Paused: X account changed'
                              : post.lastErrorCode || 'publish_failed'}
                          </strong>
                          {post.lastErrorMessage && <span>{post.lastErrorMessage}</span>}
                          {post.lastErrorCode === 'x_account_changed' && xConnection?.handle && (
                            <span>
                              Currently connected: @{xConnection.handle}. Click Edit to confirm or
                              reschedule on this account.
                            </span>
                          )}
                        </div>
                      )}

                    {/* Body: Either In-Place Editor or Article/Thread View */}
                    {isEditing && post.kind === 'x_article' ? (
                      <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
                        <input
                          type="text"
                          value={editingArticleTitle}
                          onChange={(e) => setEditingArticleTitle(e.target.value)}
                          placeholder="Article title"
                          aria-label="Edit article title"
                          style={{
                            width: '100%',
                            height: 36,
                            padding: '0 11px',
                            borderRadius: 10,
                            border: '1px solid oklch(89% 0.004 260)',
                            background: '#fff',
                            font: 'inherit',
                            fontSize: 13.5,
                            fontWeight: 600,
                          }}
                        />
                        <input
                          type="text"
                          value={editingArticleSubtitle}
                          onChange={(e) => setEditingArticleSubtitle(e.target.value)}
                          placeholder="Subtitle (optional)"
                          aria-label="Edit article subtitle"
                          style={{
                            width: '100%',
                            height: 34,
                            padding: '0 11px',
                            borderRadius: 10,
                            border: '1px solid oklch(89% 0.004 260)',
                            background: '#fff',
                            font: 'inherit',
                            fontSize: 12.5,
                          }}
                        />
                        <input
                          type="text"
                          value={editingArticleCoverUrl}
                          onChange={(e) => setEditingArticleCoverUrl(e.target.value)}
                          placeholder="Cover image CDN URL (optional)"
                          aria-label="Edit article cover image URL"
                          style={{
                            width: '100%',
                            height: 34,
                            padding: '0 11px',
                            borderRadius: 10,
                            border: '1px solid oklch(89% 0.004 260)',
                            background: '#fff',
                            font: 'inherit',
                            fontSize: 12.5,
                          }}
                        />
                        <textarea
                          rows={10}
                          value={editingArticleMarkdown}
                          onChange={(e) => setEditingArticleMarkdown(e.target.value)}
                          aria-label="Edit article markdown"
                          style={{
                            width: '100%',
                            padding: '10px 12px',
                            borderRadius: 10,
                            border: '1px solid oklch(89% 0.004 260)',
                            background: '#fff',
                            font: 'inherit',
                            fontSize: 13,
                            lineHeight: 1.5,
                          }}
                        />
                        <div
                          style={{
                            display: 'grid',
                            gridTemplateColumns: 'repeat(auto-fit, minmax(190px, 1fr))',
                            gap: 10,
                          }}
                        >
                          <input
                            type="text"
                            value={editingArticleCanonicalUrl}
                            onChange={(e) => setEditingArticleCanonicalUrl(e.target.value)}
                            placeholder="Canonical URL (optional)"
                            aria-label="Edit article canonical URL"
                            style={{
                              width: '100%',
                              height: 34,
                              padding: '0 11px',
                              borderRadius: 10,
                              border: '1px solid oklch(89% 0.004 260)',
                              background: '#fff',
                              font: 'inherit',
                              fontSize: 12.5,
                            }}
                          />
                          <input
                            type="text"
                            value={editingCampaignSlug}
                            onChange={(e) => setEditingCampaignSlug(e.target.value)}
                            placeholder="Campaign slug (optional)"
                            aria-label="Edit campaign slug"
                            style={{
                              width: '100%',
                              height: 34,
                              padding: '0 11px',
                              borderRadius: 10,
                              border: '1px solid oklch(89% 0.004 260)',
                              background: '#fff',
                              font: 'inherit',
                              fontSize: 12.5,
                            }}
                          />
                        </div>
                        <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
                          <button
                            type="button"
                            onClick={() => setEditingPostUid(null)}
                            style={{
                              height: 30,
                              padding: '0 12px',
                              borderRadius: 999,
                              border: '1px solid oklch(89% 0.004 260)',
                              background: '#fff',
                              fontSize: 12,
                              cursor: 'pointer',
                            }}
                          >
                            Cancel
                          </button>
                          <button
                            type="button"
                            disabled={
                              updateDraft.isPending ||
                              !editingArticleTitle.trim() ||
                              !editingArticleMarkdown.trim()
                            }
                            onClick={() =>
                              updateDraft.mutate({
                                postUid: post.uid,
                                kind: 'x_article',
                                tweets: [editingArticleTitle.trim()],
                                article: {
                                  title: editingArticleTitle.trim(),
                                  subtitle: editingArticleSubtitle.trim() || null,
                                  coverImageUrl: editingArticleCoverUrl.trim() || null,
                                  markdown: editingArticleMarkdown.trim(),
                                  canonicalUrl: editingArticleCanonicalUrl.trim() || null,
                                },
                                replySettings: 'everyone',
                                communityId: null,
                                scheduledFor: null,
                                campaignSlug: editingCampaignSlug.trim() || null,
                                expectedUpdatedAt: editingUpdatedAt,
                              })
                            }
                            style={{
                              height: 30,
                              padding: '0 14px',
                              borderRadius: 999,
                              border: 0,
                              background: '#18181b',
                              color: '#fff',
                              fontSize: 12,
                              fontWeight: 600,
                              cursor: 'pointer',
                            }}
                          >
                            {updateDraft.isPending ? 'Saving…' : 'Save article'}
                          </button>
                        </div>
                      </div>
                    ) : isEditing ? (
                      <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
                        {editingTweets.map((t, i) => {
                          const overLimit = t.length > maxChars;
                          return (
                            <div
                              key={i}
                              style={{ display: 'flex', flexDirection: 'column', gap: 4 }}
                            >
                              <textarea
                                rows={3}
                                value={t}
                                onChange={(e) => {
                                  const next = [...editingTweets];
                                  next[i] = e.target.value;
                                  setEditingTweets(next);
                                }}
                                style={{
                                  width: '100%',
                                  padding: '10px 12px',
                                  borderRadius: 10,
                                  border: `1px solid ${overLimit ? '#dc2626' : 'oklch(89% 0.004 260)'}`,
                                  font: 'inherit',
                                  fontSize: 13.5,
                                  lineHeight: 1.45,
                                }}
                              />
                              <div
                                style={{
                                  display: 'flex',
                                  justifyContent: 'space-between',
                                  fontSize: 11.5,
                                  color: overLimit ? '#dc2626' : 'oklch(54% 0.01 260)',
                                }}
                              >
                                <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                                  <span>
                                    {editingTweets.length > 1
                                      ? `Post ${i + 1}/${editingTweets.length}`
                                      : 'Single post'}
                                  </span>
                                  {editingTweets.length > 1 && (
                                    <button
                                      type="button"
                                      onClick={() =>
                                        setEditingTweets((prev) =>
                                          prev.filter((_, idx) => idx !== i),
                                        )
                                      }
                                      style={{
                                        border: 0,
                                        background: 'transparent',
                                        color: 'oklch(50% 0.01 260)',
                                        fontSize: 11.5,
                                        cursor: 'pointer',
                                        padding: 0,
                                      }}
                                    >
                                      Remove
                                    </button>
                                  )}
                                </div>
                                <span>
                                  {t.length} / {maxChars}
                                </span>
                              </div>
                            </div>
                          );
                        })}

                        <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
                          <button
                            type="button"
                            onClick={() => setEditingTweets((prev) => [...prev, ''])}
                            style={{
                              border: 0,
                              background: 'transparent',
                              color: 'oklch(28% 0.01 260)',
                              font: 'inherit',
                              fontSize: 12,
                              fontWeight: 600,
                              cursor: 'pointer',
                              padding: 0,
                            }}
                          >
                            + Add thread tweet
                          </button>
                          <button
                            type="button"
                            onClick={() => {
                              const slug =
                                normalizeClientCampaignSlug(editingCampaignSlug) ||
                                post.campaignSlug ||
                                `x-${post.uid}`.toLowerCase();
                              if (!editingCampaignSlug.trim()) setEditingCampaignSlug(slug);
                              const plugUrl = buildUtmPlugUrl(activeSite?.domain, slug);
                              setEditingTweets((prev) => [...prev, `Learn more → ${plugUrl}`]);
                            }}
                            style={{
                              border: 0,
                              background: 'transparent',
                              color: 'oklch(44% 0.01 260)',
                              font: 'inherit',
                              fontSize: 12,
                              fontWeight: 560,
                              cursor: 'pointer',
                              padding: 0,
                            }}
                          >
                            + Add UTM plug reply
                          </button>
                        </div>

                        <div
                          style={{
                            display: 'grid',
                            gridTemplateColumns: 'repeat(auto-fit, minmax(190px, 1fr))',
                            gap: 10,
                            paddingTop: 4,
                          }}
                        >
                          <GrokSelect
                            value={editingReplySettings}
                            onChange={(v) => setEditingReplySettings(v as SiteSocialReplySettings)}
                            options={REPLY_SETTINGS_OPTIONS}
                            ariaLabel="Who can reply"
                          />
                          <input
                            type="text"
                            value={editingCommunity}
                            onChange={(e) => setEditingCommunity(e.target.value)}
                            placeholder="X Community URL or ID (optional)…"
                            style={{
                              width: '100%',
                              height: 36,
                              padding: '0 11px',
                              borderRadius: 10,
                              border: '1px solid oklch(90% 0.004 260)',
                              background: '#fff',
                              font: 'inherit',
                              fontSize: 12.5,
                            }}
                          />
                          <input
                            type="datetime-local"
                            value={editingScheduledFor}
                            onChange={(e) => setEditingScheduledFor(e.target.value)}
                            style={{
                              width: '100%',
                              height: 36,
                              padding: '0 11px',
                              borderRadius: 10,
                              border: '1px solid oklch(90% 0.004 260)',
                              background: '#fff',
                              font: 'inherit',
                              fontSize: 12.5,
                            }}
                          />
                        </div>

                        <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
                          <button
                            type="button"
                            onClick={() => setEditingPostUid(null)}
                            style={{
                              height: 30,
                              padding: '0 12px',
                              borderRadius: 999,
                              border: '1px solid oklch(89% 0.004 260)',
                              background: '#fff',
                              fontSize: 12,
                              cursor: 'pointer',
                            }}
                          >
                            Cancel
                          </button>
                          <button
                            type="button"
                            disabled={
                              updateDraft.isPending ||
                              !editingTweets.some((t) => t.trim()) ||
                              editingTweets.some((t) => t.length > maxChars)
                            }
                            onClick={() =>
                              updateDraft.mutate({
                                postUid: post.uid,
                                tweets: editingTweets,
                                replySettings: editingReplySettings,
                                communityId: editingCommunity.trim() || null,
                                scheduledFor:
                                  editingScheduledFor === editingInitialScheduledLocal
                                    ? editingOriginalScheduledFor
                                    : editingScheduledFor
                                      ? new Date(editingScheduledFor).toISOString()
                                      : null,
                                campaignSlug: editingCampaignSlug.trim() || null,
                                expectedUpdatedAt: editingUpdatedAt,
                              })
                            }
                            style={{
                              height: 30,
                              padding: '0 14px',
                              borderRadius: 999,
                              border: 0,
                              background: '#18181b',
                              color: '#fff',
                              fontSize: 12,
                              fontWeight: 600,
                              cursor: 'pointer',
                            }}
                          >
                            {updateDraft.isPending ? 'Saving…' : 'Save changes'}
                          </button>
                        </div>
                      </div>
                    ) : (
                      <div style={{ display: 'flex', flexDirection: 'column', gap: 0 }}>
                        {post.tweets.map((t, idx) => {
                          const isThread = post.tweets.length > 1;
                          const isLast = idx === post.tweets.length - 1;
                          const hasUtmOrLink = /https?:\/\//i.test(t);
                          return (
                            <div
                              key={idx}
                              style={{
                                display: 'flex',
                                gap: isThread ? 12 : 0,
                                position: 'relative',
                                paddingBottom: isThread && !isLast ? 12 : 0,
                              }}
                            >
                              {isThread && (
                                <div
                                  style={{
                                    display: 'flex',
                                    flexDirection: 'column',
                                    alignItems: 'center',
                                    width: 20,
                                    flex: 'none',
                                    paddingTop: 2,
                                  }}
                                >
                                  <span
                                    style={{
                                      width: 18,
                                      height: 18,
                                      borderRadius: '50%',
                                      background: 'oklch(94% 0.004 260)',
                                      color: 'oklch(38% 0.01 260)',
                                      fontSize: 10.5,
                                      fontWeight: 600,
                                      display: 'inline-flex',
                                      alignItems: 'center',
                                      justifyContent: 'center',
                                      flex: 'none',
                                    }}
                                  >
                                    {idx + 1}
                                  </span>
                                  {!isLast && (
                                    <span
                                      style={{
                                        width: 1.5,
                                        flex: 1,
                                        minHeight: 14,
                                        background: 'oklch(90% 0.004 260)',
                                        marginTop: 4,
                                      }}
                                    />
                                  )}
                                </div>
                              )}
                              <div
                                style={{
                                  flex: 1,
                                  minWidth: 0,
                                  fontSize: 13.8,
                                  lineHeight: 1.55,
                                  color: 'oklch(18% 0.01 260)',
                                  whiteSpace: 'pre-wrap',
                                }}
                              >
                                {t}
                                {isThread && idx > 0 && hasUtmOrLink && (
                                  <span
                                    style={{
                                      display: 'inline-block',
                                      marginLeft: 8,
                                      padding: '1px 6px',
                                      borderRadius: 6,
                                      background: 'oklch(95.5% 0.003 260)',
                                      color: 'oklch(44% 0.01 260)',
                                      fontSize: 10.5,
                                      fontWeight: 560,
                                      verticalAlign: 'middle',
                                    }}
                                  >
                                    Plug reply
                                  </span>
                                )}
                                {(() => {
                                  const explicitMedia = post.tweetMedia?.find(
                                    (tm) => tm.tweetIndex === idx,
                                  );
                                  const stepUrls = explicitMedia
                                    ? explicitMedia.mediaUrls
                                    : idx === 0
                                      ? (post.mediaUrls ?? [])
                                      : [];
                                  const stepAlts = explicitMedia
                                    ? (explicitMedia.mediaAltTexts ?? [])
                                    : idx === 0
                                      ? (post.mediaAltTexts ?? [])
                                      : [];
                                  if (stepUrls.length === 0) return null;
                                  return (
                                    <div
                                      style={{
                                        display: 'flex',
                                        flexWrap: 'wrap',
                                        gap: 8,
                                        marginTop: 8,
                                      }}
                                    >
                                      {stepUrls.map((mediaUrl, mediaIdx) => {
                                        const altText = stepAlts[mediaIdx]?.trim() || '';
                                        if (isVideoMediaUrl(mediaUrl)) {
                                          return (
                                            <video
                                              key={`${mediaUrl}-${mediaIdx}`}
                                              src={mediaUrl}
                                              controls
                                              style={{
                                                maxWidth: 420,
                                                width: '100%',
                                                maxHeight: 260,
                                                borderRadius: 10,
                                                border: '1px solid oklch(90% 0.004 260)',
                                                background: '#000',
                                              }}
                                            />
                                          );
                                        }
                                        return (
                                          <PreviewableImage
                                            key={`${mediaUrl}-${mediaIdx}`}
                                            src={mediaUrl}
                                            alt={altText || undefined}
                                          />
                                        );
                                      })}
                                    </div>
                                  );
                                })()}
                              </div>
                            </div>
                          );
                        })}
                      </div>
                    )}

                    {/* X Article Details */}
                    {post.kind === 'x_article' && post.article && !isEditing && (
                      <div
                        style={{
                          padding: '12px 14px',
                          borderRadius: 10,
                          background: 'oklch(97.8% 0.004 260)',
                          fontSize: 12.5,
                          color: 'oklch(34% 0.01 260)',
                          display: 'flex',
                          flexDirection: 'column',
                          gap: 8,
                        }}
                      >
                        {post.article.coverImageUrl && (
                          <PreviewableImage
                            src={post.article.coverImageUrl}
                            alt={post.article.title}
                          />
                        )}
                        {post.article.subtitle && (
                          <span style={{ fontWeight: 500 }}>{post.article.subtitle}</span>
                        )}
                        <div
                          style={{
                            display: 'flex',
                            alignItems: 'center',
                            justifyContent: 'space-between',
                            gap: 8,
                            flexWrap: 'wrap',
                          }}
                        >
                          <span style={{ color: 'oklch(52% 0.01 260)' }}>
                            {post.article.markdown.length.toLocaleString()} chars Markdown
                            {post.article.canonicalUrl ? ` · ${post.article.canonicalUrl}` : ''}
                          </span>
                          <button
                            type="button"
                            onClick={() =>
                              setExpandedArticleUid((prev) => (prev === post.uid ? null : post.uid))
                            }
                            style={{
                              border: 0,
                              background: 'transparent',
                              color: 'oklch(24% 0.01 260)',
                              font: 'inherit',
                              fontSize: 12,
                              fontWeight: 600,
                              cursor: 'pointer',
                              padding: 0,
                            }}
                          >
                            {expandedArticleUid === post.uid ? 'Hide Markdown' : 'View Markdown'}
                          </button>
                        </div>
                        {expandedArticleUid === post.uid && (
                          <pre
                            style={{
                              margin: 0,
                              padding: '10px 12px',
                              borderRadius: 8,
                              border: '1px solid oklch(90% 0.004 260)',
                              background: '#fff',
                              fontSize: 12,
                              lineHeight: 1.5,
                              whiteSpace: 'pre-wrap',
                              wordBreak: 'break-word',
                              maxHeight: 360,
                              overflowY: 'auto',
                            }}
                          >
                            {post.article.markdown}
                          </pre>
                        )}
                      </div>
                    )}

                    {/* Auto-Plug Status Chip */}
                    {post.autoPlug && (
                      <div
                        style={{
                          fontSize: 11.5,
                          color:
                            post.autoPlug.status === 'failed'
                              ? '#b91c1c'
                              : post.autoPlug.status === 'published'
                                ? 'oklch(34% 0.08 150)'
                                : 'oklch(48% 0.01 260)',
                        }}
                      >
                        Auto-plug ({post.autoPlug.delayMinutes}m
                        {post.autoPlug.minLikes ? `, >=${post.autoPlug.minLikes} likes` : ''}):{' '}
                        {post.autoPlug.status}
                        {post.autoPlug.errorMessage ? ` · ${post.autoPlug.errorMessage}` : ''}
                      </div>
                    )}

                    {/* Published Post Closed-Loop Metrics Bar */}
                    {post.status === 'published' && (post.metrics || post.attribution) && (
                      <div
                        style={{
                          display: 'grid',
                          gridTemplateColumns: 'repeat(auto-fit, minmax(84px, 1fr))',
                          gap: 8,
                          padding: '9px 12px',
                          borderRadius: 10,
                          background: 'oklch(97.5% 0.003 260)',
                          fontVariantNumeric: 'tabular-nums',
                        }}
                      >
                        {[
                          ['Views', formatCompactCount(post.metrics?.views ?? 0)],
                          ['Likes', formatCompactCount(post.metrics?.likes ?? 0)],
                          ['Bookmarks', formatCompactCount(post.metrics?.bookmarks ?? 0)],
                          ['Reposts', formatCompactCount(post.metrics?.reposts ?? 0)],
                          ['Site Sessions', formatCompactCount(post.attribution?.sessions ?? 0)],
                        ].map(([label, value]) => (
                          <div key={label} style={{ display: 'flex', flexDirection: 'column' }}>
                            <span style={{ fontSize: 10.5, color: 'oklch(52% 0.01 260)' }}>
                              {label}
                            </span>
                            <strong style={{ fontSize: 13.5, color: 'oklch(18% 0.01 260)' }}>
                              {value}
                            </strong>
                          </div>
                        ))}
                      </div>
                    )}

                    {/* Mark Published Inline Form */}
                    {markingPostUid === post.uid && (
                      <div
                        style={{
                          display: 'flex',
                          alignItems: 'center',
                          gap: 8,
                          flexWrap: 'wrap',
                          padding: '10px 12px',
                          borderRadius: 10,
                          background: 'oklch(97.5% 0.003 260)',
                        }}
                      >
                        <input
                          type="url"
                          value={markingPublishedUrl}
                          onChange={(e) => setMarkingPublishedUrl(e.target.value)}
                          placeholder="https://x.com/handle/article/1234567890"
                          aria-label="Published X URL"
                          style={{
                            flex: 1,
                            minWidth: 220,
                            height: 32,
                            padding: '0 10px',
                            borderRadius: 8,
                            border: '1px solid oklch(89% 0.004 260)',
                            background: '#fff',
                            font: 'inherit',
                            fontSize: 12.5,
                          }}
                        />
                        <button
                          type="button"
                          disabled={markPublished.isPending || !markingPublishedUrl.trim()}
                          onClick={() =>
                            markPublished.mutate({
                              postUid: post.uid,
                              publishedUrl: markingPublishedUrl.trim(),
                            })
                          }
                          style={{
                            height: 32,
                            padding: '0 13px',
                            borderRadius: 999,
                            border: 0,
                            background: '#18181b',
                            color: '#fff',
                            font: 'inherit',
                            fontSize: 12,
                            fontWeight: 600,
                            cursor: 'pointer',
                          }}
                        >
                          {markPublished.isPending ? 'Saving…' : 'Confirm'}
                        </button>
                        <button
                          type="button"
                          onClick={() => {
                            setMarkingPostUid(null);
                            setMarkingPublishedUrl('');
                          }}
                          style={{
                            height: 32,
                            padding: '0 11px',
                            borderRadius: 999,
                            border: '1px solid oklch(89% 0.004 260)',
                            background: '#fff',
                            font: 'inherit',
                            fontSize: 12,
                            cursor: 'pointer',
                          }}
                        >
                          Cancel
                        </button>
                      </div>
                    )}

                    {/* Card Footer Actions */}
                    <div
                      style={{
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'space-between',
                        gap: 8,
                        paddingTop: 4,
                        flexWrap: 'wrap',
                      }}
                    >
                      <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
                        <button
                          type="button"
                          onClick={() => setConfirmDeletePost(post)}
                          title="Delete post"
                          style={{
                            display: 'inline-flex',
                            alignItems: 'center',
                            gap: 5,
                            border: 0,
                            background: 'transparent',
                            color: 'oklch(52% 0.01 260)',
                            font: 'inherit',
                            fontSize: 12,
                            cursor: 'pointer',
                          }}
                        >
                          <TrashIcon size={14} />
                          <span>Delete</span>
                        </button>

                        <button
                          type="button"
                          onClick={() => {
                            const textToCopy =
                              post.kind === 'x_article' && post.article
                                ? formatArticleForCopy(post.article)
                                : post.tweets.join('\n\n');
                            void navigator.clipboard?.writeText(textToCopy);
                            setCopiedPostUid(post.uid);
                            window.setTimeout(() => setCopiedPostUid(null), 1500);
                          }}
                          style={{
                            display: 'inline-flex',
                            alignItems: 'center',
                            gap: 4,
                            border: 0,
                            background: 'transparent',
                            color: 'oklch(48% 0.01 260)',
                            font: 'inherit',
                            fontSize: 12,
                            cursor: 'pointer',
                          }}
                        >
                          {copiedPostUid === post.uid ? (
                            <>
                              <CheckIcon size={13} />
                              <span>Copied</span>
                            </>
                          ) : (
                            <>
                              <CopyIcon size={13} />
                              <span>Copy</span>
                            </>
                          )}
                        </button>

                        <button
                          type="button"
                          onClick={() => {
                            if (previewingPostUid === post.uid) {
                              setPreviewingPostUid(null);
                            } else {
                              setPreviewingPostUid(post.uid);
                              setPreviewTweetIndex(0);
                            }
                          }}
                          style={{
                            display: 'inline-flex',
                            alignItems: 'center',
                            gap: 4,
                            border: 0,
                            background: 'transparent',
                            color:
                              previewingPostUid === post.uid
                                ? 'oklch(22% 0.01 260)'
                                : 'oklch(48% 0.01 260)',
                            font: 'inherit',
                            fontSize: 12,
                            fontWeight: previewingPostUid === post.uid ? 600 : 400,
                            cursor: 'pointer',
                          }}
                        >
                          <EyeIcon size={13} />
                          <span>
                            {previewingPostUid === post.uid ? 'Hide preview' : 'Preview PNG'}
                          </span>
                        </button>
                      </div>

                      <div
                        style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}
                      >
                        {post.status !== 'published' && !isEditing && (
                          <>
                            <button
                              type="button"
                              onClick={() => {
                                const localSched = post.scheduledFor
                                  ? formatDateTimeLocal(post.scheduledFor)
                                  : '';
                                setEditingPostUid(post.uid);
                                setEditingUpdatedAt(post.updatedAt);
                                setEditingTweets([...post.tweets]);
                                setEditingReplySettings(post.replySettings ?? 'everyone');
                                setEditingCommunity(post.communityId ?? '');
                                setEditingCampaignSlug(post.campaignSlug ?? '');
                                setEditingScheduledFor(localSched);
                                setEditingInitialScheduledLocal(localSched);
                                setEditingOriginalScheduledFor(post.scheduledFor ?? null);
                                if (post.kind === 'x_article' && post.article) {
                                  setEditingArticleTitle(post.article.title);
                                  setEditingArticleSubtitle(post.article.subtitle ?? '');
                                  setEditingArticleCoverUrl(post.article.coverImageUrl ?? '');
                                  setEditingArticleMarkdown(post.article.markdown);
                                  setEditingArticleCanonicalUrl(post.article.canonicalUrl ?? '');
                                }
                              }}
                              style={{
                                display: 'inline-flex',
                                alignItems: 'center',
                                gap: 5,
                                height: 30,
                                padding: '0 12px',
                                borderRadius: 999,
                                border: '1px solid oklch(89% 0.004 260)',
                                background: '#fff',
                                color: 'oklch(24% 0.01 260)',
                                font: 'inherit',
                                fontSize: 12,
                                fontWeight: 560,
                                cursor: 'pointer',
                              }}
                            >
                              <PencilSimpleIcon size={12} />
                              <span>Edit</span>
                            </button>

                            <a
                              href={intentUrl}
                              target="_blank"
                              rel="noreferrer"
                              style={{
                                display: 'inline-flex',
                                alignItems: 'center',
                                gap: 5,
                                height: 30,
                                padding: '0 12px',
                                borderRadius: 999,
                                border: '1px solid oklch(89% 0.004 260)',
                                background: '#fff',
                                color: 'oklch(22% 0.01 260)',
                                fontSize: 12,
                                fontWeight: 560,
                                textDecoration: 'none',
                              }}
                            >
                              <span>Open in X</span>
                              <ArrowUpRightIcon size={12} />
                            </a>

                            {post.kind === 'x_article' ? (
                              <button
                                type="button"
                                onClick={() => {
                                  setMarkingPostUid(post.uid);
                                  setMarkingPublishedUrl('');
                                }}
                                style={{
                                  display: 'inline-flex',
                                  alignItems: 'center',
                                  gap: 5,
                                  height: 30,
                                  padding: '0 13px',
                                  borderRadius: 999,
                                  border: 0,
                                  background: '#18181b',
                                  color: '#fff',
                                  font: 'inherit',
                                  fontSize: 12,
                                  fontWeight: 600,
                                  cursor: 'pointer',
                                }}
                              >
                                <span>Mark Published with X URL</span>
                              </button>
                            ) : (
                              xConnection?.connected &&
                              post.lastErrorCode !== 'x_account_changed' && (
                                <button
                                  type="button"
                                  disabled={publishPost.isPending}
                                  onClick={() =>
                                    publishPost.mutate({
                                      postUid: post.uid,
                                      expectedUpdatedAt: post.updatedAt,
                                    })
                                  }
                                  style={{
                                    display: 'inline-flex',
                                    alignItems: 'center',
                                    gap: 6,
                                    height: 30,
                                    padding: '0 14px',
                                    borderRadius: 999,
                                    border: 0,
                                    background: '#18181b',
                                    color: '#fff',
                                    font: 'inherit',
                                    fontSize: 12,
                                    fontWeight: 600,
                                    cursor: 'pointer',
                                  }}
                                >
                                  <PaperPlaneRightIcon size={13} weight="fill" />
                                  <span>
                                    {publishPost.isPending &&
                                    publishPost.variables?.postUid === post.uid
                                      ? 'Publishing…'
                                      : post.status === 'failed'
                                        ? 'Retry'
                                        : post.publishUncertain
                                          ? 'Reconcile & Retry'
                                          : 'Publish to X'}
                                  </span>
                                </button>
                              )
                            )}
                          </>
                        )}

                        {post.status === 'published' && post.publishedUrl && (
                          <a
                            href={post.publishedUrl}
                            target="_blank"
                            rel="noreferrer"
                            style={{
                              display: 'inline-flex',
                              alignItems: 'center',
                              gap: 5,
                              height: 28,
                              padding: '0 12px',
                              borderRadius: 999,
                              border: '1px solid oklch(89% 0.004 260)',
                              background: '#fff',
                              color: 'oklch(22% 0.01 260)',
                              fontSize: 12,
                              fontWeight: 560,
                              textDecoration: 'none',
                            }}
                          >
                            <span>View on X</span>
                            <ArrowSquareOutIcon size={13} />
                          </a>
                        )}
                      </div>
                    </div>

                    {previewingPostUid === post.uid && (
                      <div
                        style={{
                          marginTop: 12,
                          padding: 12,
                          borderRadius: 12,
                          border: '1px solid oklch(91% 0.004 260)',
                          background: 'oklch(98% 0.002 260)',
                          display: 'flex',
                          flexDirection: 'column',
                          gap: 10,
                        }}
                      >
                        <div
                          style={{
                            display: 'flex',
                            alignItems: 'center',
                            justifyContent: 'space-between',
                            gap: 8,
                            flexWrap: 'wrap',
                          }}
                        >
                          <div
                            style={{
                              display: 'flex',
                              alignItems: 'center',
                              gap: 6,
                              flexWrap: 'wrap',
                            }}
                          >
                            <button
                              type="button"
                              onClick={() =>
                                setPreviewTheme((t) => (t === 'light' ? 'dark' : 'light'))
                              }
                              style={{
                                height: 26,
                                padding: '0 10px',
                                borderRadius: 999,
                                border: '1px solid oklch(88% 0.004 260)',
                                background: '#fff',
                                color: 'oklch(26% 0.01 260)',
                                font: 'inherit',
                                fontSize: 11,
                                fontWeight: 550,
                                cursor: 'pointer',
                              }}
                            >
                              {previewTheme === 'light' ? 'Light' : 'Dark'}
                            </button>
                            <button
                              type="button"
                              onClick={() => setPreviewWidth((w) => (w === 390 ? 600 : 390))}
                              style={{
                                height: 26,
                                padding: '0 10px',
                                borderRadius: 999,
                                border: '1px solid oklch(88% 0.004 260)',
                                background: '#fff',
                                color: 'oklch(26% 0.01 260)',
                                font: 'inherit',
                                fontSize: 11,
                                fontWeight: 550,
                                cursor: 'pointer',
                              }}
                            >
                              {previewWidth === 390 ? '390px Mobile' : '600px Desktop'}
                            </button>
                            {post.tweets.length > 1 &&
                              post.tweets.map((_, tIdx) => (
                                <button
                                  key={tIdx}
                                  type="button"
                                  onClick={() => setPreviewTweetIndex(tIdx)}
                                  style={{
                                    height: 26,
                                    padding: '0 9px',
                                    borderRadius: 999,
                                    border:
                                      previewTweetIndex === tIdx
                                        ? '1px solid #18181b'
                                        : '1px solid oklch(88% 0.004 260)',
                                    background: previewTweetIndex === tIdx ? '#18181b' : '#fff',
                                    color:
                                      previewTweetIndex === tIdx ? '#fff' : 'oklch(32% 0.01 260)',
                                    font: 'inherit',
                                    fontSize: 11,
                                    fontWeight: 550,
                                    cursor: 'pointer',
                                  }}
                                >
                                  #{tIdx + 1}
                                </button>
                              ))}
                          </div>
                          <a
                            href={`/api/sites/${effectiveSiteId}/social-preview?postUid=${encodeURIComponent(post.uid)}&tweetIndex=${Math.min(previewTweetIndex, post.tweets.length - 1)}&theme=${previewTheme}&width=${previewWidth}&dpr=2&download=1`}
                            download={`${post.uid}-${Math.min(previewTweetIndex, post.tweets.length - 1) + 1}.png`}
                            style={{
                              display: 'inline-flex',
                              alignItems: 'center',
                              gap: 5,
                              height: 26,
                              padding: '0 11px',
                              borderRadius: 999,
                              border: '1px solid oklch(88% 0.004 260)',
                              background: '#fff',
                              color: 'oklch(22% 0.01 260)',
                              fontSize: 11,
                              fontWeight: 560,
                              textDecoration: 'none',
                            }}
                          >
                            <DownloadSimpleIcon size={12} />
                            <span>Download PNG</span>
                          </a>
                        </div>
                        <div style={{ display: 'flex', justifyContent: 'center' }}>
                          <img
                            src={`/api/sites/${effectiveSiteId}/social-preview?postUid=${encodeURIComponent(post.uid)}&tweetIndex=${Math.min(previewTweetIndex, post.tweets.length - 1)}&theme=${previewTheme}&width=${previewWidth}&dpr=2&v=${encodeURIComponent(post.updatedAt)}`}
                            alt={`X preview for ${post.uid}`}
                            style={{
                              maxWidth: '100%',
                              width: previewWidth,
                              height: 'auto',
                              borderRadius: 12,
                              border: '1px solid oklch(89% 0.004 260)',
                              background: previewTheme === 'dark' ? '#000' : '#fff',
                            }}
                          />
                        </div>
                      </div>
                    )}
                  </article>
                );
              })}
            </div>
          )}
        </div>
      )}

      {/* Delete Confirmation Modal (Consistent with Tasks & Routines) */}
      {confirmDeletePost && (
        <div
          style={{
            position: 'fixed',
            inset: 0,
            zIndex: 80,
            background: 'rgba(15, 23, 42, 0.35)',
            backdropFilter: 'blur(2px)',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            padding: 16,
          }}
          onClick={() => setConfirmDeletePost(null)}
        >
          <div
            role="dialog"
            aria-modal="true"
            aria-label="Confirm delete social post"
            style={{
              width: 'min(100%, 400px)',
              borderRadius: 16,
              background: '#fff',
              border: '1px solid rgba(15, 23, 42, 0.08)',
              padding: '20px 22px',
              display: 'flex',
              flexDirection: 'column',
              gap: 12,
            }}
            onClick={(e) => e.stopPropagation()}
          >
            <strong style={{ fontSize: 15, color: '#0f172a' }}>
              Delete this {confirmDeletePost.status === 'published' ? 'post record' : 'draft'}?
            </strong>
            <p style={{ margin: 0, fontSize: 13, lineHeight: 1.55, color: '#475569' }}>
              “{confirmDeletePost.tweets[0]?.slice(0, 90) || 'Untitled post'}
              {(confirmDeletePost.tweets[0]?.length ?? 0) > 90 ? '…' : ''}” will be permanently
              removed from Social.
            </p>
            <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8, paddingTop: 4 }}>
              <button
                type="button"
                onClick={() => setConfirmDeletePost(null)}
                style={{
                  height: 32,
                  padding: '0 14px',
                  borderRadius: 999,
                  border: '1px solid oklch(89% 0.004 260)',
                  background: '#fff',
                  color: '#334155',
                  font: 'inherit',
                  fontSize: 12.5,
                  fontWeight: 560,
                  cursor: 'pointer',
                }}
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={deletePost.isPending}
                onClick={() => {
                  deletePost.mutate(confirmDeletePost.uid);
                  setConfirmDeletePost(null);
                }}
                style={{
                  height: 32,
                  padding: '0 15px',
                  borderRadius: 999,
                  border: 0,
                  background: '#dc2626',
                  color: '#fff',
                  font: 'inherit',
                  fontSize: 12.5,
                  fontWeight: 600,
                  cursor: 'pointer',
                }}
              >
                Delete
              </button>
            </div>
          </div>
        </div>
      )}
    </V1SecondaryNavLayout>
  );
}
