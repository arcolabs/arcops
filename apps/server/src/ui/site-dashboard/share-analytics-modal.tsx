import { useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  ArrowSquareOutIcon,
  ChartBarIcon,
  ChartLineUpIcon,
  CheckIcon,
  CopyIcon,
  CurrencyDollarIcon,
  FunnelIcon,
  GlobeHemisphereWestIcon,
  LinkSimpleIcon,
  MagnifyingGlassIcon,
  MegaphoneIcon,
  PencilSimpleIcon,
  PlusIcon,
  TrashIcon,
  XIcon,
} from '@phosphor-icons/react';

import {
  DEFAULT_SHARE_LINK_SECTIONS,
  isShareLinkExpired,
  type ShareableAnalyticsSection,
  type SiteShareLink,
  type SiteShareLinkRange,
} from '@/lib/share-links-shared';
import { formatCount, formatRelative } from '@/ui/format';
import { apiFetch } from '@/ui/query-request';

export type ShareableSectionKey = ShareableAnalyticsSection;

export type ShareLinkRangeOption = SiteShareLinkRange;

export type SiteShareLinkItem = SiteShareLink;

type ShareLinkExpirationChoice = 'keep' | 'never' | '7d' | '30d' | '90d';

function resolveExpiresAtPayload(choice: ShareLinkExpirationChoice): string | null | undefined {
  if (choice === 'keep') return undefined;
  if (choice === 'never') return null;
  const days = choice === '7d' ? 7 : choice === '30d' ? 30 : 90;
  return new Date(Date.now() + days * 24 * 60 * 60 * 1000).toISOString();
}

function formatExpirationDate(iso: string): string {
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return iso;
  return new Date(ts).toLocaleDateString('en-US', {
    month: 'short',
    day: 'numeric',
    year: 'numeric',
  });
}

const SECTION_OPTIONS: ReadonlyArray<{
  key: ShareableSectionKey;
  label: string;
  hint: string;
  Icon: typeof ChartBarIcon;
}> = [
  {
    key: 'audit',
    label: 'SEO & Technical Audit',
    hint: 'Ranked keywords, demand gaps, sitemap coverage, and technical SEO checks',
    Icon: ChartLineUpIcon,
  },
  {
    key: 'traffic',
    label: 'Traffic & Audience',
    hint: 'Visitors, acquisition channels, top pages, and geography',
    Icon: GlobeHemisphereWestIcon,
  },
  {
    key: 'search',
    label: 'Search Console',
    hint: 'Organic search clicks, impressions, queries, and rankings',
    Icon: MagnifyingGlassIcon,
  },
  {
    key: 'authority',
    label: 'Authority',
    hint: 'Referring domains, backlinks, broken targets, and most-linked pages',
    Icon: LinkSimpleIcon,
  },
  {
    key: 'campaigns',
    label: 'Campaigns',
    hint: 'UTM campaign sessions and conversion performance',
    Icon: MegaphoneIcon,
  },
  {
    key: 'funnels',
    label: 'Funnels',
    hint: 'Ordered step-by-step funnel conversion rates',
    Icon: FunnelIcon,
  },
  {
    key: 'revenue',
    label: 'Revenue',
    hint: 'Net cash revenue, MRR, and payment attribution',
    Icon: CurrencyDollarIcon,
  },
];

const SECTION_SHORT_LABEL: Record<ShareableSectionKey, string> = {
  audit: 'SEO Audit',
  traffic: 'Traffic',
  search: 'Search',
  authority: 'Authority',
  campaigns: 'Campaigns',
  funnels: 'Funnels',
  revenue: 'Revenue',
};

export function buildShareReportUrl(token: string): string {
  const origin =
    typeof window !== 'undefined' && window.location?.origin
      ? window.location.origin
      : 'https://arcops.cc';
  return `${origin}/s/${encodeURIComponent(token)}`;
}

export function siteShareLinksQueryKey(workspaceId: string, siteId: number) {
  return ['workspace', workspaceId, 'site', siteId, 'share-links'] as const;
}

export function ShareAnalyticsModal({
  open,
  onClose,
  workspaceId,
  siteId,
  siteName,
  currentRangePeriod,
}: {
  open: boolean;
  onClose: () => void;
  workspaceId: string;
  siteId: number;
  siteName: string;
  currentRangePeriod?: string;
}) {
  const queryClient = useQueryClient();
  const initialDefaultRange: ShareLinkRangeOption =
    currentRangePeriod === '7d' || currentRangePeriod === '90d' ? currentRangePeriod : '30d';

  const [mode, setMode] = useState<'list' | 'create' | 'edit'>('list');
  const [editingUid, setEditingUid] = useState<string | null>(null);
  const [label, setLabel] = useState('');
  const [sections, setSections] = useState<ShareableSectionKey[]>(() => [
    ...DEFAULT_SHARE_LINK_SECTIONS,
  ]);
  const [maskEmails, setMaskEmails] = useState(true);
  const [defaultRange, setDefaultRange] = useState<ShareLinkRangeOption>(initialDefaultRange);
  const [expirationChoice, setExpirationChoice] = useState<ShareLinkExpirationChoice>('never');
  const [copiedUid, setCopiedUid] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const shareLinksQuery = useQuery({
    queryKey: siteShareLinksQueryKey(workspaceId, siteId),
    queryFn: ({ signal }) =>
      apiFetch<{ links: SiteShareLinkItem[] }>(`/api/sites/${siteId}/share-links`, { signal }),
    enabled: Boolean(open && workspaceId && siteId > 0),
  });

  const links = shareLinksQuery.data?.links ?? [];

  useEffect(() => {
    if (!open) return;
    setErrorMsg(null);
    if (!shareLinksQuery.isPending && links.length === 0) {
      setMode('create');
      setEditingUid(null);
      setLabel('');
      setSections([...DEFAULT_SHARE_LINK_SECTIONS]);
      setMaskEmails(true);
      setDefaultRange(initialDefaultRange);
      setExpirationChoice('never');
    } else if (links.length > 0 && mode === 'create' && editingUid === null) {
      setMode('list');
    }
  }, [open, shareLinksQuery.isPending, links.length]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open, onClose]);

  const copyLink = async (link: SiteShareLinkItem) => {
    const url = buildShareReportUrl(link.token);
    try {
      await navigator.clipboard.writeText(url);
      setCopiedUid(link.uid);
      window.setTimeout(() => {
        setCopiedUid((curr) => (curr === link.uid ? null : curr));
      }, 2000);
    } catch {
      // Clipboard fallback ignored
    }
  };

  const createMutation = useMutation({
    mutationFn: () =>
      apiFetch<{ link: SiteShareLinkItem; links: SiteShareLinkItem[] }>(
        `/api/sites/${siteId}/share-links`,
        {
          method: 'POST',
          body: JSON.stringify({
            action: 'create_link',
            label: label.trim() || undefined,
            sections,
            maskEmails,
            defaultRange,
            expiresAt: resolveExpiresAtPayload(expirationChoice),
          }),
        },
      ),
    onSuccess: async (data) => {
      setErrorMsg(null);
      queryClient.setQueryData(siteShareLinksQueryKey(workspaceId, siteId), {
        links: data.links,
      });
      await copyLink(data.link);
      setMode('list');
    },
    onError: (err: Error) => {
      setErrorMsg(err.message || 'Could not create share link.');
    },
  });

  const updateMutation = useMutation({
    mutationFn: () =>
      apiFetch<{ link: SiteShareLinkItem; links: SiteShareLinkItem[] }>(
        `/api/sites/${siteId}/share-links`,
        {
          method: 'POST',
          body: JSON.stringify({
            action: 'update_link',
            uid: editingUid,
            label: label.trim() || undefined,
            sections,
            maskEmails,
            defaultRange,
            expiresAt: resolveExpiresAtPayload(expirationChoice),
          }),
        },
      ),
    onSuccess: (data) => {
      setErrorMsg(null);
      queryClient.setQueryData(siteShareLinksQueryKey(workspaceId, siteId), {
        links: data.links,
      });
      setEditingUid(null);
      setMode('list');
    },
    onError: (err: Error) => {
      setErrorMsg(err.message || 'Could not update share link.');
    },
  });

  const revokeMutation = useMutation({
    mutationFn: (uid: string) =>
      apiFetch<{ links: SiteShareLinkItem[] }>(`/api/sites/${siteId}/share-links`, {
        method: 'POST',
        body: JSON.stringify({
          action: 'revoke_link',
          uid,
        }),
      }),
    onSuccess: (data) => {
      setErrorMsg(null);
      queryClient.setQueryData(siteShareLinksQueryKey(workspaceId, siteId), {
        links: data.links,
      });
      if (data.links.length === 0) {
        setMode('create');
        setLabel('');
        setSections([...DEFAULT_SHARE_LINK_SECTIONS]);
        setMaskEmails(true);
        setExpirationChoice('never');
      }
    },
    onError: (err: Error) => {
      setErrorMsg(err.message || 'Could not revoke share link.');
    },
  });

  if (!open || typeof document === 'undefined') return null;

  const toggleSection = (key: ShareableSectionKey) => {
    setSections((prev) =>
      prev.includes(key) ? prev.filter((item) => item !== key) : [...prev, key],
    );
  };

  const openCreateForm = () => {
    setErrorMsg(null);
    setEditingUid(null);
    setLabel('');
    setSections([...DEFAULT_SHARE_LINK_SECTIONS]);
    setMaskEmails(true);
    setDefaultRange(initialDefaultRange);
    setExpirationChoice('never');
    setMode('create');
  };

  const openEditForm = (link: SiteShareLinkItem) => {
    setErrorMsg(null);
    setEditingUid(link.uid);
    setLabel(link.label);
    setSections(link.sections);
    setMaskEmails(link.maskEmails);
    setDefaultRange(link.defaultRange);
    setExpirationChoice('keep');
    setMode('edit');
  };

  const isFormMode = mode === 'create' || mode === 'edit' || links.length === 0;
  const isSubmitting = createMutation.isPending || updateMutation.isPending;

  return createPortal(
    <div
      role="presentation"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
      style={{
        position: 'fixed',
        inset: 0,
        zIndex: 9999,
        background: 'oklch(0% 0 0 / 0.42)',
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        padding: 16,
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="share-analytics-modal-title"
        style={{
          width: '100%',
          maxWidth: 500,
          maxHeight: 'calc(100vh - 32px)',
          borderRadius: 18,
          background: '#fff',
          border: '1px solid oklch(90% 0.004 260)',
          boxShadow: '0 22px 48px oklch(0% 0 0 / 0.16)',
          display: 'flex',
          flexDirection: 'column',
          overflow: 'hidden',
        }}
      >
        {/* Header */}
        <div
          style={{
            padding: '18px 20px 14px',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: 12,
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
            <div
              style={{
                width: 32,
                height: 32,
                borderRadius: 10,
                background: 'oklch(96% 0.003 260)',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
                color: 'oklch(22% 0.01 260)',
              }}
            >
              <LinkSimpleIcon size={17} weight="bold" />
            </div>
            <div>
              <h2
                id="share-analytics-modal-title"
                style={{
                  margin: 0,
                  fontSize: 15,
                  fontWeight: 650,
                  color: 'oklch(16% 0.01 260)',
                }}
              >
                {mode === 'edit' ? `Edit share link · ${siteName}` : `Share reports · ${siteName}`}
              </h2>
              <p
                style={{
                  margin: '2px 0 0',
                  fontSize: 12.5,
                  color: 'oklch(50% 0.01 260)',
                }}
              >
                Read-only analytics page for partners, teammates, or public posts.
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close share dialog"
            style={{
              width: 28,
              height: 28,
              borderRadius: 8,
              border: 0,
              background: 'transparent',
              color: 'oklch(48% 0.01 260)',
              display: 'inline-flex',
              alignItems: 'center',
              justifyContent: 'center',
              cursor: 'pointer',
            }}
          >
            <XIcon size={16} />
          </button>
        </div>

        {/* Body */}
        <div
          style={{
            padding: '4px 20px 20px',
            display: 'flex',
            flexDirection: 'column',
            gap: 14,
            overflowY: 'auto',
          }}
        >
          {errorMsg && (
            <div
              role="alert"
              style={{
                padding: '9px 12px',
                borderRadius: 10,
                background: 'oklch(96% 0.03 25)',
                color: 'oklch(42% 0.16 25)',
                fontSize: 12.5,
                fontWeight: 540,
              }}
            >
              {errorMsg}
            </div>
          )}

          {isFormMode ? (
            <>
              {/* Label input */}
              <div>
                <label
                  htmlFor="share-link-label"
                  style={{
                    display: 'block',
                    fontSize: 12.5,
                    fontWeight: 600,
                    color: 'oklch(24% 0.01 260)',
                    marginBottom: 6,
                  }}
                >
                  Label
                </label>
                <input
                  id="share-link-label"
                  type="text"
                  value={label}
                  onChange={(e) => setLabel(e.target.value)}
                  placeholder="e.g. Co-founder, SEO teammate, Public on X"
                  maxLength={80}
                  style={{
                    width: '100%',
                    height: 36,
                    padding: '0 11px',
                    borderRadius: 10,
                    border: '1px solid oklch(89% 0.004 260)',
                    background: '#fff',
                    font: 'inherit',
                    fontSize: 13,
                    color: 'oklch(16% 0.01 260)',
                    boxSizing: 'border-box',
                  }}
                />
              </div>

              {/* Visible sections checklist */}
              <div>
                <div
                  style={{
                    display: 'flex',
                    alignItems: 'baseline',
                    justifyContent: 'space-between',
                    marginBottom: 6,
                  }}
                >
                  <span
                    style={{
                      fontSize: 12.5,
                      fontWeight: 600,
                      color: 'oklch(24% 0.01 260)',
                    }}
                  >
                    Included sections
                  </span>
                  <span style={{ fontSize: 11.5, color: 'oklch(52% 0.01 260)' }}>
                    Overview auto-crops to match
                  </span>
                </div>

                <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                  {SECTION_OPTIONS.map(({ key, label: itemLabel, hint, Icon }) => {
                    const checked = sections.includes(key);
                    return (
                      <div key={key} style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                        <label
                          style={{
                            display: 'flex',
                            alignItems: 'center',
                            gap: 10,
                            padding: '9px 11px',
                            borderRadius: 11,
                            border: checked
                              ? '1px solid oklch(24% 0.01 260)'
                              : '1px solid oklch(91% 0.004 260)',
                            background: checked ? 'oklch(98.5% 0.002 260)' : '#fff',
                            cursor: 'pointer',
                            userSelect: 'none',
                          }}
                        >
                          <input
                            type="checkbox"
                            checked={checked}
                            onChange={() => toggleSection(key)}
                            style={{
                              width: 15,
                              height: 15,
                              accentColor: '#18181b',
                              cursor: 'pointer',
                            }}
                          />
                          <Icon
                            size={16}
                            weight={checked ? 'fill' : 'regular'}
                            style={{
                              color: checked ? 'oklch(18% 0.01 260)' : 'oklch(52% 0.01 260)',
                            }}
                          />
                          <div style={{ flex: 1, minWidth: 0 }}>
                            <div
                              style={{
                                fontSize: 13,
                                fontWeight: 600,
                                color: 'oklch(16% 0.01 260)',
                              }}
                            >
                              {itemLabel}
                            </div>
                            <div style={{ fontSize: 11.5, color: 'oklch(52% 0.01 260)' }}>
                              {hint}
                            </div>
                          </div>
                        </label>

                        {key === 'revenue' && checked && (
                          <label
                            style={{
                              marginLeft: 24,
                              padding: '8px 11px',
                              borderRadius: 10,
                              background: 'oklch(97% 0.003 260)',
                              display: 'flex',
                              alignItems: 'center',
                              justifyContent: 'space-between',
                              gap: 10,
                              cursor: 'pointer',
                              userSelect: 'none',
                            }}
                          >
                            <div>
                              <div
                                style={{
                                  fontSize: 12.5,
                                  fontWeight: 600,
                                  color: 'oklch(20% 0.01 260)',
                                }}
                              >
                                Mask customer emails
                              </div>
                              <div style={{ fontSize: 11.5, color: 'oklch(50% 0.01 260)' }}>
                                Redact payer emails as a***@domain.com
                              </div>
                            </div>
                            <input
                              type="checkbox"
                              checked={maskEmails}
                              onChange={(e) => setMaskEmails(e.target.checked)}
                              style={{
                                width: 15,
                                height: 15,
                                accentColor: '#18181b',
                                cursor: 'pointer',
                              }}
                            />
                          </label>
                        )}
                      </div>
                    );
                  })}
                </div>
              </div>

              {/* Default range selector */}
              <div
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  gap: 10,
                }}
              >
                <span
                  style={{
                    fontSize: 12.5,
                    fontWeight: 600,
                    color: 'oklch(24% 0.01 260)',
                  }}
                >
                  Default date range
                </span>
                <div
                  style={{
                    display: 'inline-flex',
                    padding: 2,
                    borderRadius: 999,
                    background: 'oklch(95.5% 0.003 260)',
                  }}
                >
                  {(['7d', '30d', '90d'] as const).map((rng) => {
                    const active = defaultRange === rng;
                    return (
                      <button
                        key={rng}
                        type="button"
                        onClick={() => setDefaultRange(rng)}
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
                        {rng === '7d' ? '7 days' : rng === '30d' ? '30 days' : '90 days'}
                      </button>
                    );
                  })}
                </div>
              </div>

              {/* Expiration selector */}
              <div
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  gap: 10,
                }}
              >
                <span
                  style={{
                    fontSize: 12.5,
                    fontWeight: 600,
                    color: 'oklch(24% 0.01 260)',
                  }}
                >
                  Expiration
                </span>
                <div
                  style={{
                    display: 'inline-flex',
                    flexWrap: 'wrap',
                    padding: 2,
                    borderRadius: 999,
                    background: 'oklch(95.5% 0.003 260)',
                  }}
                >
                  {(
                    [
                      ...(mode === 'edit' ? [{ key: 'keep' as const, label: 'Keep' }] : []),
                      { key: 'never' as const, label: 'Never' },
                      { key: '7d' as const, label: '7 days' },
                      { key: '30d' as const, label: '30 days' },
                      { key: '90d' as const, label: '90 days' },
                    ] as const
                  ).map((opt) => {
                    const active = expirationChoice === opt.key;
                    return (
                      <button
                        key={opt.key}
                        type="button"
                        onClick={() => setExpirationChoice(opt.key)}
                        style={{
                          height: 26,
                          padding: '0 10px',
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
                        {opt.label}
                      </button>
                    );
                  })}
                </div>
              </div>

              {/* Form actions */}
              <div
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: links.length > 0 ? 'space-between' : 'flex-end',
                  gap: 8,
                  marginTop: 4,
                }}
              >
                {links.length > 0 && (
                  <button
                    type="button"
                    onClick={() => {
                      setEditingUid(null);
                      setErrorMsg(null);
                      setMode('list');
                    }}
                    style={{
                      height: 34,
                      padding: '0 14px',
                      borderRadius: 999,
                      border: '1px solid oklch(88% 0.004 260)',
                      background: '#fff',
                      color: 'oklch(24% 0.01 260)',
                      font: 'inherit',
                      fontSize: 12.5,
                      fontWeight: 560,
                      cursor: 'pointer',
                    }}
                  >
                    Back
                  </button>
                )}
                <button
                  type="button"
                  disabled={sections.length === 0 || isSubmitting}
                  onClick={() => {
                    if (mode === 'edit' && editingUid) {
                      updateMutation.mutate();
                    } else {
                      createMutation.mutate();
                    }
                  }}
                  style={{
                    height: 34,
                    padding: '0 16px',
                    borderRadius: 999,
                    border: 0,
                    background: sections.length === 0 ? 'oklch(82% 0.004 260)' : '#18181b',
                    color: '#fff',
                    font: 'inherit',
                    fontSize: 12.5,
                    fontWeight: 600,
                    cursor: sections.length === 0 ? 'not-allowed' : 'pointer',
                  }}
                >
                  {isSubmitting
                    ? 'Saving…'
                    : mode === 'edit'
                      ? 'Save changes'
                      : 'Create & copy link'}
                </button>
              </div>
            </>
          ) : (
            <>
              <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                {links.map((link) => {
                  const isCopied = copiedUid === link.uid;
                  const shareUrl = buildShareReportUrl(link.token);
                  const expired = isShareLinkExpired(link);
                  return (
                    <div
                      key={link.uid}
                      style={{
                        padding: '12px 13px',
                        borderRadius: 12,
                        border: '1px solid oklch(91% 0.004 260)',
                        background: 'oklch(99% 0.001 260)',
                        display: 'flex',
                        flexDirection: 'column',
                        gap: 8,
                      }}
                    >
                      <div
                        style={{
                          display: 'flex',
                          alignItems: 'center',
                          justifyContent: 'space-between',
                          gap: 8,
                        }}
                      >
                        <div style={{ display: 'flex', alignItems: 'center', gap: 7, minWidth: 0 }}>
                          <strong
                            style={{
                              fontSize: 13.5,
                              color: 'oklch(16% 0.01 260)',
                              overflow: 'hidden',
                              textOverflow: 'ellipsis',
                              whiteSpace: 'nowrap',
                            }}
                          >
                            {link.label}
                          </strong>
                          <span
                            style={{
                              fontSize: 11,
                              padding: '1px 7px',
                              borderRadius: 999,
                              background: 'oklch(94.5% 0.004 260)',
                              color: 'oklch(42% 0.01 260)',
                              fontWeight: 550,
                              flex: 'none',
                            }}
                          >
                            {link.defaultRange}
                          </span>
                          {link.expiresAt && (
                            <span
                              style={{
                                fontSize: 11,
                                padding: '1px 7px',
                                borderRadius: 999,
                                background: expired
                                  ? 'oklch(96% 0.03 25)'
                                  : 'oklch(94.5% 0.004 260)',
                                color: expired ? 'oklch(42% 0.16 25)' : 'oklch(42% 0.01 260)',
                                fontWeight: 550,
                                flex: 'none',
                              }}
                              title={link.expiresAt}
                            >
                              {expired
                                ? 'Expired'
                                : `Expires ${formatExpirationDate(link.expiresAt)}`}
                            </span>
                          )}
                        </div>

                        <div style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
                          <button
                            type="button"
                            onClick={() => void copyLink(link)}
                            style={{
                              display: 'inline-flex',
                              alignItems: 'center',
                              gap: 5,
                              height: 27,
                              padding: '0 10px',
                              borderRadius: 999,
                              border: '1px solid oklch(88% 0.004 260)',
                              background: isCopied ? '#18181b' : '#fff',
                              color: isCopied ? '#fff' : 'oklch(20% 0.01 260)',
                              font: 'inherit',
                              fontSize: 11.5,
                              fontWeight: 600,
                              cursor: 'pointer',
                            }}
                          >
                            {isCopied ? (
                              <CheckIcon size={12} weight="bold" />
                            ) : (
                              <CopyIcon size={12} />
                            )}
                            <span>{isCopied ? 'Copied' : 'Copy'}</span>
                          </button>

                          <a
                            href={shareUrl}
                            target="_blank"
                            rel="noopener noreferrer"
                            aria-label={`Open ${link.label} shared report`}
                            style={{
                              width: 27,
                              height: 27,
                              borderRadius: 8,
                              border: '1px solid oklch(89% 0.004 260)',
                              background: '#fff',
                              color: 'oklch(36% 0.01 260)',
                              display: 'inline-flex',
                              alignItems: 'center',
                              justifyContent: 'center',
                              textDecoration: 'none',
                            }}
                          >
                            <ArrowSquareOutIcon size={13} />
                          </a>

                          <button
                            type="button"
                            onClick={() => openEditForm(link)}
                            aria-label={`Edit ${link.label}`}
                            style={{
                              width: 27,
                              height: 27,
                              borderRadius: 8,
                              border: '1px solid oklch(89% 0.004 260)',
                              background: '#fff',
                              color: 'oklch(36% 0.01 260)',
                              display: 'inline-flex',
                              alignItems: 'center',
                              justifyContent: 'center',
                              cursor: 'pointer',
                            }}
                          >
                            <PencilSimpleIcon size={13} />
                          </button>

                          <button
                            type="button"
                            disabled={revokeMutation.isPending}
                            onClick={() => revokeMutation.mutate(link.uid)}
                            aria-label={`Revoke ${link.label}`}
                            style={{
                              width: 27,
                              height: 27,
                              borderRadius: 8,
                              border: '1px solid oklch(91% 0.01 25)',
                              background: '#fff',
                              color: 'oklch(48% 0.16 25)',
                              display: 'inline-flex',
                              alignItems: 'center',
                              justifyContent: 'center',
                              cursor: 'pointer',
                            }}
                          >
                            <TrashIcon size={13} />
                          </button>
                        </div>
                      </div>

                      <div
                        style={{ display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: 5 }}
                      >
                        {link.sections.map((sec) => (
                          <span
                            key={sec}
                            style={{
                              fontSize: 11,
                              padding: '2px 8px',
                              borderRadius: 6,
                              background: 'oklch(94.5% 0.004 260)',
                              color: 'oklch(30% 0.01 260)',
                              fontWeight: 540,
                            }}
                          >
                            {SECTION_SHORT_LABEL[sec]}
                            {sec === 'revenue'
                              ? link.maskEmails
                                ? ' (emails masked)'
                                : ' (full emails)'
                              : ''}
                          </span>
                        ))}
                      </div>

                      {typeof link.viewCount === 'number' && link.viewCount > 0 && (
                        <div
                          style={{
                            display: 'flex',
                            alignItems: 'center',
                            gap: 6,
                            fontSize: 11.5,
                            color: 'var(--text-2)',
                          }}
                        >
                          <span>
                            {formatCount(link.viewCount)} {link.viewCount === 1 ? 'view' : 'views'}
                          </span>
                          {link.lastViewedAt && (
                            <>
                              <span aria-hidden="true">·</span>
                              <span title={link.lastViewedAt}>
                                Last viewed {formatRelative(link.lastViewedAt)}
                              </span>
                            </>
                          )}
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>

              <div
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  marginTop: 2,
                }}
              >
                <button
                  type="button"
                  onClick={openCreateForm}
                  style={{
                    display: 'inline-flex',
                    alignItems: 'center',
                    gap: 6,
                    height: 34,
                    padding: '0 14px',
                    borderRadius: 999,
                    border: '1px solid oklch(88% 0.004 260)',
                    background: '#fff',
                    color: 'oklch(18% 0.01 260)',
                    font: 'inherit',
                    fontSize: 12.5,
                    fontWeight: 600,
                    cursor: 'pointer',
                  }}
                >
                  <PlusIcon size={13} weight="bold" />
                  <span>New share link</span>
                </button>

                <button
                  type="button"
                  onClick={onClose}
                  style={{
                    height: 34,
                    padding: '0 16px',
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
                  Done
                </button>
              </div>
            </>
          )}
        </div>
      </div>
    </div>,
    document.body,
  );
}
