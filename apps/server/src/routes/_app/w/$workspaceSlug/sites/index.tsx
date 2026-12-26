import { createFileRoute, useNavigate, useParams, useSearch } from '@tanstack/react-router';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useState } from 'react';
import {
  ArrowLeftIcon,
  CaretRightIcon,
  CheckIcon,
  CopySimpleIcon,
  PencilSimpleIcon,
  PlugsConnectedIcon,
  PlusIcon,
  TrashIcon,
  XIcon,
} from '@phosphor-icons/react';

import { WorkspaceProductsTableSkeleton } from '@/ui/loading-states';
import { normalizeSiteDomain, type SiteRow } from '@/ui/sites';
import {
  activeWorkspaceId,
  siteContextNodeQueryOptions,
  siteContextQueryOptions,
  siteEmailChannelsQueryOptions,
  sitesQueryOptions,
  type SiteContextNode,
} from '@/ui/query-options';
import { apiFetch } from '@/ui/query-request';
import { SemanticMarkdown } from '@/ui/semantic-markdown';
import { useWorkspace } from '@/ui/use-session';
import { SiteMark } from '@/ui/site-mark';
import { defaultArcopsMailbox } from '@/ui/site-dashboard/inbox-view';
import { useWorkspaceRoute } from '@/ui/workspace-route';
import '@/ui/site-dashboard/inbox-view.css';
import '@/ui/site-dashboard/v1-view.css';

export const Route = createFileRoute('/_app/w/$workspaceSlug/sites/')({
  validateSearch: (search: Record<string, unknown>) => ({
    create: search.create === '1' ? ('1' as const) : undefined,
  }),
  loader: async ({ context }) => {
    if (typeof window === 'undefined') return;
    const workspaceId = await activeWorkspaceId(context.queryClient);
    if (workspaceId) {
      void context.queryClient.prefetchQuery(sitesQueryOptions(workspaceId, false));
    }
  },
  component: ProductsPage,
});

type SiteProfilePayload = {
  profile: {
    site_id: number;
    product_name: string | null;
    tagline: string | null;
    description_short: string | null;
    pricing_model: string | null;
    target_audience: string | null;
    key_features: string[];
  } | null;
};

export function ProductsPage() {
  const navigate = useNavigate();
  const workspaceRoute = useWorkspaceRoute();
  const { workspaceSlug } = useParams({ strict: false }) as { workspaceSlug?: string };
  const search = useSearch({ strict: false }) as { create?: '1' };
  const queryClient = useQueryClient();
  const workspace = useWorkspace(true);
  const workspaceId = workspace.status === 'ready' ? workspace.workspace.id : '';
  const canManageWorkspace =
    workspace.status === 'ready' &&
    (workspace.workspace.role === 'owner' || workspace.workspace.role === 'admin');

  const sitesQuery = useQuery({
    ...sitesQueryOptions(workspaceId, false),
    enabled: Boolean(workspaceId),
  });

  const [selectedSiteId, setSelectedSiteId] = useState<number | null>(null);
  const [showCreate, setShowCreate] = useState(false);
  const [siteName, setSiteName] = useState('');
  const [domain, setDomain] = useState('');
  const [createError, setCreateError] = useState('');
  const [creating, setCreating] = useState(false);

  useEffect(() => {
    if (search.create === '1' && canManageWorkspace) setShowCreate(true);
  }, [canManageWorkspace, search.create]);

  const closeCreate = () => {
    setShowCreate(false);
    if (search.create === '1' && workspaceSlug) {
      void navigate({
        to: '.',
        search: { create: undefined } as never,
        replace: true,
      });
    }
  };

  const sites = (sitesQuery.data?.sites ?? []).filter((s) => !s.archived_at);
  const selectedSite = sites.find((s) => s.id === selectedSiteId) ?? null;

  const createSite = async (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!canManageWorkspace) return;
    const normalizedName = siteName.trim();
    const normalizedDomain = normalizeSiteDomain(domain);
    if (!normalizedName || !normalizedDomain) {
      setCreateError('Enter a product name and a valid public domain.');
      return;
    }

    setCreateError('');
    setCreating(true);
    try {
      const res = await fetch('/api/sites', {
        method: 'POST',
        credentials: 'include',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name: normalizedName, domain: normalizedDomain }),
      });
      const data = (await res.json().catch(() => ({}))) as {
        error?: string | { message?: string };
        site?: { id: number };
      };
      if (!res.ok) {
        setCreateError(
          typeof data.error === 'string'
            ? data.error
            : data.error?.message || 'Could not add this product.',
        );
        return;
      }
      await queryClient.invalidateQueries({
        queryKey: ['workspace', workspaceId, 'sites'],
      });
      setSiteName('');
      setDomain('');
      setShowCreate(false);
      if (data.site?.id) {
        setSelectedSiteId(data.site.id);
      }
    } catch {
      setCreateError('Network error. Check your connection and try again.');
    } finally {
      setCreating(false);
    }
  };

  if (selectedSite) {
    return (
      <ProductContextDetailView
        workspaceId={workspaceId}
        site={selectedSite}
        onBack={() => setSelectedSiteId(null)}
      />
    );
  }

  return (
    <main className="arcops-v1-surface-fill">
      <div className="arcops-v1-surface-scroll">
        <div className="arcops-v1-surface-container arcops-v1-surface-container-wide">
          <header className="arcops-v1-page-head">
            <div className="arcops-v1-page-head-main">
              <div className="arcops-v1-page-head-title-row">
                <h1>Products</h1>
              </div>
            </div>

            <div className="arcops-v1-page-head-actions">
              {canManageWorkspace && (
                <button
                  type="button"
                  onClick={() => setShowCreate(true)}
                  style={{
                    display: 'inline-flex',
                    alignItems: 'center',
                    gap: 6,
                    height: 32,
                    padding: '0 14px',
                    border: 0,
                    borderRadius: 999,
                    background: 'oklch(18% 0.01 260)',
                    color: '#fff',
                    font: 'inherit',
                    fontSize: 12.5,
                    fontWeight: 590,
                    cursor: 'pointer',
                  }}
                >
                  <PlusIcon size={14} weight="bold" aria-hidden="true" />
                  <span>Add product</span>
                </button>
              )}
            </div>
          </header>

          {sitesQuery.isPending && <WorkspaceProductsTableSkeleton rowCount={2} />}

          {sitesQuery.isError && (
            <div className="mika-mail-empty-pane" role="alert">
              <strong>Products are unavailable</strong>
              <p>Could not load your products right now.</p>
              <button
                type="button"
                className="mika-mail-secondary-btn"
                onClick={() => void sitesQuery.refetch()}
              >
                Try again
              </button>
            </div>
          )}

          {sitesQuery.isSuccess && sites.length === 0 && (
            <div className="mika-mail-empty-pane">
              <strong>No products yet</strong>
              <p>
                Add your first product to configure its positioning, context, and support mailbox.
              </p>
              {canManageWorkspace && (
                <button
                  type="button"
                  className="mika-mail-primary-btn"
                  onClick={() => setShowCreate(true)}
                >
                  <PlusIcon size={14} weight="bold" aria-hidden="true" />
                  <span>Add product</span>
                </button>
              )}
            </div>
          )}

          {sitesQuery.isSuccess && sites.length > 0 && (
            <div
              style={{
                display: 'grid',
                gridTemplateColumns: 'repeat(auto-fill, minmax(320px, 1fr))',
                gap: 16,
              }}
            >
              {sites.map((site) => (
                <ProductOverviewCard
                  key={site.id}
                  workspaceId={workspaceId}
                  site={site}
                  onSelect={() => setSelectedSiteId(site.id)}
                />
              ))}
            </div>
          )}
        </div>
      </div>

      {showCreate && (
        <div
          className="arcops-grok-modal-backdrop"
          role="dialog"
          aria-modal="true"
          aria-label="Add product"
          onClick={closeCreate}
        >
          <div
            className="arcops-grok-modal-card"
            style={{ width: 'min(440px, 92vw)', padding: '24px 26px' }}
            onClick={(e) => e.stopPropagation()}
          >
            <div
              style={{
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                marginBottom: 8,
              }}
            >
              <strong style={{ fontSize: 17, fontWeight: 620, color: 'oklch(16% 0.01 260)' }}>
                Add product
              </strong>
              <button
                type="button"
                className="arcops-grok-round-btn"
                onClick={closeCreate}
                aria-label="Close"
              >
                <XIcon size={16} />
              </button>
            </div>
            <p style={{ margin: '0 0 18px', fontSize: 13, color: 'oklch(48% 0.01 260)' }}>
              Add a product website to configure its context and support mailbox.
            </p>
            <form
              onSubmit={(event) => void createSite(event)}
              style={{ display: 'flex', flexDirection: 'column', gap: 14 }}
            >
              <label style={{ display: 'flex', flexDirection: 'column', gap: 6, fontSize: 12.5 }}>
                <span style={{ fontWeight: 560, color: 'oklch(28% 0.01 260)' }}>Product name</span>
                <input
                  type="text"
                  placeholder="ExampleApp"
                  value={siteName}
                  onChange={(e) => setSiteName(e.target.value)}
                  required
                  style={{
                    height: 38,
                    padding: '0 12px',
                    borderRadius: 10,
                    border: '1px solid oklch(88% 0.004 260)',
                    font: 'inherit',
                    fontSize: 13.5,
                  }}
                />
              </label>
              <label style={{ display: 'flex', flexDirection: 'column', gap: 6, fontSize: 12.5 }}>
                <span style={{ fontWeight: 560, color: 'oklch(28% 0.01 260)' }}>
                  Website domain
                </span>
                <input
                  type="text"
                  placeholder="partner.example.com"
                  value={domain}
                  onChange={(e) => setDomain(e.target.value)}
                  required
                  style={{
                    height: 38,
                    padding: '0 12px',
                    borderRadius: 10,
                    border: '1px solid oklch(88% 0.004 260)',
                    font: 'inherit',
                    fontSize: 13.5,
                  }}
                />
              </label>
              {createError && (
                <div
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    gap: 10,
                  }}
                  role="alert"
                >
                  <p style={{ margin: 0, fontSize: 12.5, color: 'var(--danger)' }}>{createError}</p>
                  {/upgrade/i.test(createError) && (
                    <button
                      type="button"
                      className="mika-mail-primary-btn"
                      style={{ flexShrink: 0 }}
                      onClick={() => {
                        setShowCreate(false);
                        workspaceRoute.onOpenSettingsModal?.('usage');
                      }}
                    >
                      <span>Upgrade Plan →</span>
                    </button>
                  )}
                </div>
              )}
              <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8, marginTop: 6 }}>
                <button type="button" className="mika-mail-secondary-btn" onClick={closeCreate}>
                  Cancel
                </button>
                <button type="submit" className="mika-mail-primary-btn" disabled={creating}>
                  {creating ? 'Adding…' : 'Add product'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </main>
  );
}

function ProductOverviewCard({
  workspaceId,
  site,
  onSelect,
}: {
  workspaceId: string;
  site: SiteRow;
  onSelect: () => void;
}) {
  const [copiedEmail, setCopiedEmail] = useState(false);

  const profileQuery = useQuery({
    queryKey: ['workspace', workspaceId, 'site', site.id, 'profile'],
    queryFn: ({ signal }) =>
      apiFetch<SiteProfilePayload>(`/api/sites/${site.id}/profile`, { signal }),
    enabled: Boolean(workspaceId && site.id > 0),
  });
  const contextQuery = useQuery({
    ...siteContextQueryOptions(workspaceId, site.id),
    enabled: Boolean(workspaceId && site.id > 0),
  });
  const emailChannelsQuery = useQuery({
    ...siteEmailChannelsQueryOptions(workspaceId, site.id),
    enabled: Boolean(workspaceId && site.id > 0),
    retry: false,
  });

  const profile = profileQuery.data?.profile ?? null;
  const activeNodes = (contextQuery.data?.nodes ?? []).filter(
    (n) => n.status === 'active' && n.kind !== 'root',
  );
  const defaultMailbox = defaultArcopsMailbox(site.domain, site.id);
  const customReceiveRoute = emailChannelsQuery.data?.effective_routing?.find(
    (r) => r.direction === 'receive' && r.status === 'active' && r.source !== 'none',
  );
  const mailboxAddress = customReceiveRoute?.address || defaultMailbox;

  return (
    <div
      role="button"
      tabIndex={0}
      onClick={onSelect}
      onKeyDown={(e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          onSelect();
        }
      }}
      style={{
        display: 'flex',
        flexDirection: 'column',
        justifyContent: 'space-between',
        gap: 14,
        padding: '20px 22px',
        borderRadius: 18,
        border: '1px solid oklch(91.5% 0.004 260)',
        background: 'var(--surface)',
        cursor: 'pointer',
        transition: 'border-color 140ms ease, box-shadow 140ms ease',
      }}
    >
      <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
        {/* Identity Header */}
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: 12,
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: 11, minWidth: 0 }}>
            <SiteMark name={site.name} domain={site.domain} logoUrl={site.logo_url} size="medium" />
            <div style={{ minWidth: 0 }}>
              <strong
                style={{
                  display: 'block',
                  fontSize: 15,
                  fontWeight: 620,
                  color: 'oklch(16% 0.01 260)',
                  overflow: 'hidden',
                  textOverflow: 'ellipsis',
                  whiteSpace: 'nowrap',
                }}
              >
                {site.name}
              </strong>
              <span style={{ fontSize: 12.5, color: 'oklch(52% 0.01 260)' }}>{site.domain}</span>
            </div>
          </div>

          <CaretRightIcon size={15} style={{ color: 'oklch(58% 0.01 260)', flex: 'none' }} />
        </div>

        {/* Tagline / Summary */}
        <p
          style={{
            margin: 0,
            fontSize: 13,
            lineHeight: 1.5,
            color: 'oklch(38% 0.01 260)',
            display: '-webkit-box',
            WebkitLineClamp: 2,
            WebkitBoxOrient: 'vertical',
            overflow: 'hidden',
            minHeight: '2.9em',
          }}
        >
          {profile?.tagline ||
            profile?.description_short ||
            activeNodes[0]?.bodyMd?.replace(/^#+\s+/gm, '').slice(0, 160) ||
            `Product positioning and context for ${site.name}.`}
        </p>
      </div>

      {/* Footer: Copyable Mailbox + Context Chapters count */}
      <div
        style={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: 8,
          paddingTop: 12,
          borderTop: '1px solid oklch(94.5% 0.003 260)',
        }}
      >
        <button
          type="button"
          className="arcops-grok-drawer-email-copy"
          onClick={(e) => {
            e.stopPropagation();
            void navigator.clipboard?.writeText(mailboxAddress);
            setCopiedEmail(true);
            window.setTimeout(() => setCopiedEmail(false), 1600);
          }}
          title="Copy product mailbox address"
        >
          <span className="arcops-grok-drawer-email-dot" />
          <span>{mailboxAddress}</span>
          {copiedEmail ? <CheckIcon size={12} /> : <CopySimpleIcon size={12} />}
        </button>

        <span style={{ fontSize: 11.5, fontWeight: 540, color: 'oklch(52% 0.01 260)' }}>
          {activeNodes.length > 0 ? `${activeNodes.length} context sections` : 'View context'}
        </span>
      </div>
    </div>
  );
}

const CONTEXT_SECTION_TEMPLATES = [
  {
    label: 'Pricing & Plans',
    title: 'Pricing & Billing Policy',
    bodyMd:
      '## Plans & Pricing\n- **Starter**: $\n- **Pro**: $\n\n## Refund & Cancellation Policy\n- ',
  },
  {
    label: 'Customer Support FAQ',
    title: 'Customer Support FAQ',
    bodyMd:
      '## Common Questions & Answers\n- **How do I get started?**\n  \n- **How does billing work?**\n  ',
  },
  {
    label: 'Competitors & Positioning',
    title: 'Competitors & Differentiation',
    bodyMd: '## Key Alternatives\n- \n\n## Why Customers Choose Us\n- ',
  },
  {
    label: 'Technical & API Notes',
    title: 'Technical Architecture & API',
    bodyMd: '## Core Stack & Endpoints\n- \n\n## Common Troubleshooting\n- ',
  },
] as const;

function ProductContextDetailView({
  workspaceId,
  site,
  onBack,
}: {
  workspaceId: string;
  site: SiteRow;
  onBack: () => void;
}) {
  const queryClient = useQueryClient();
  const route = useWorkspaceRoute();
  const [copiedEmail, setCopiedEmail] = useState(false);
  const [editingProfile, setEditingProfile] = useState(false);
  const [tagline, setTagline] = useState('');
  const [shortDescription, setShortDescription] = useState('');
  const [targetAudience, setTargetAudience] = useState('');
  const [pricingModel, setPricingModel] = useState('');

  const [addingSection, setAddingSection] = useState(false);
  const [newSectionTitle, setNewSectionTitle] = useState('');
  const [newSectionBody, setNewSectionBody] = useState('');

  const profileQuery = useQuery({
    queryKey: ['workspace', workspaceId, 'site', site.id, 'profile'],
    queryFn: ({ signal }) =>
      apiFetch<SiteProfilePayload>(`/api/sites/${site.id}/profile`, { signal }),
    enabled: Boolean(workspaceId && site.id > 0),
  });
  const contextQuery = useQuery({
    ...siteContextQueryOptions(workspaceId, site.id),
    enabled: Boolean(workspaceId && site.id > 0),
  });
  const emailChannelsQuery = useQuery({
    ...siteEmailChannelsQueryOptions(workspaceId, site.id),
    enabled: Boolean(workspaceId && site.id > 0),
    retry: false,
  });

  const profile = profileQuery.data?.profile ?? null;
  const allNodes = contextQuery.data?.nodes ?? [];
  const rootNode = allNodes.find((n) => n.kind === 'root');
  const activeNodes = allNodes.filter((n) => n.status === 'active' && n.kind !== 'root');
  const defaultMailbox = defaultArcopsMailbox(site.domain, site.id);
  const customReceiveRoute = emailChannelsQuery.data?.effective_routing?.find(
    (r) => r.direction === 'receive' && r.status === 'active' && r.source !== 'none',
  );
  const mailboxAddress = customReceiveRoute?.address || defaultMailbox;

  useEffect(() => {
    if (profile) {
      setTagline(profile.tagline ?? '');
      setShortDescription(profile.description_short ?? '');
      setTargetAudience(profile.target_audience ?? '');
      setPricingModel(profile.pricing_model ?? '');
    }
  }, [profile]);

  const invalidateContextAndProfile = async () => {
    await Promise.all([
      queryClient.invalidateQueries({
        queryKey: ['workspace', workspaceId, 'site', site.id, 'profile'],
      }),
      queryClient.invalidateQueries({
        queryKey: siteContextQueryOptions(workspaceId, site.id).queryKey,
      }),
      queryClient.invalidateQueries({
        queryKey: ['workspace', workspaceId, 'site', site.id, 'context'],
      }),
    ]);
  };

  const saveProfile = useMutation({
    mutationFn: async () => {
      const cleanTagline = tagline.trim() || null;
      const cleanDesc = shortDescription.trim() || null;
      const cleanAudience = targetAudience.trim() || null;
      const cleanPricing = pricingModel.trim() || null;

      await apiFetch(`/api/sites/${site.id}/profile`, {
        method: 'PUT',
        body: JSON.stringify({
          product_name: site.name,
          tagline: cleanTagline,
          description_short: cleanDesc,
          target_audience: cleanAudience,
          pricing_model: cleanPricing,
        }),
      });

      // Keep the 'product' context node synchronized so Mika's rendered
      // productContextMarkdown reflects positioning updates immediately.
      const productNode = activeNodes.find((n) => n.path === 'product');
      if (productNode) {
        const parts = [
          cleanTagline ? `**${cleanTagline}**` : '',
          cleanDesc ?? '',
          cleanAudience ? `**Target audience:** ${cleanAudience}` : '',
          cleanPricing ? `**Pricing model:** ${cleanPricing}` : '',
        ].filter(Boolean);
        await apiFetch(`/api/sites/${site.id}/context/nodes/${productNode.id}`, {
          method: 'PUT',
          body: JSON.stringify({
            baseVersion: productNode.version,
            bodyMd: parts.join('\n\n') || null,
          }),
        }).catch(() => {});
      }
    },
    onSuccess: async () => {
      setEditingProfile(false);
      await invalidateContextAndProfile();
    },
  });

  const createSection = useMutation({
    mutationFn: async () => {
      let parentId = rootNode?.id;
      if (!parentId) {
        const refreshed = await apiFetch<{ nodes: SiteContextNode[] }>(
          `/api/sites/${site.id}/context?format=tree`,
        );
        parentId = refreshed.nodes.find((n) => n.kind === 'root')?.id;
      }
      if (!parentId) throw new Error('Context root is not ready yet. Try again.');
      return apiFetch(`/api/sites/${site.id}/context/nodes`, {
        method: 'POST',
        body: JSON.stringify({
          parentId,
          kind: 'domain',
          title: newSectionTitle.trim(),
          bodyMd: newSectionBody.trim() || null,
        }),
      });
    },
    onSuccess: async () => {
      setAddingSection(false);
      setNewSectionTitle('');
      setNewSectionBody('');
      await invalidateContextAndProfile();
    },
  });

  return (
    <main className="arcops-v1-surface-fill">
      <div className="arcops-v1-surface-scroll">
        <div className="arcops-v1-surface-container arcops-v1-surface-container-wide">
          <header className="arcops-v1-page-head">
            <div className="arcops-v1-page-head-main">
              <button type="button" className="mika-mail-quiet-action" onClick={onBack}>
                <ArrowLeftIcon aria-hidden="true" />
                <span>Back to Products</span>
              </button>
            </div>

            <div className="arcops-v1-page-head-actions">
              <button
                type="button"
                onClick={() => {
                  route.onSelectSite?.(site.id);
                  route.onOpenConnectAppsModal?.();
                }}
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
                <PlugsConnectedIcon size={13} />
                <span>Connect apps</span>
              </button>
            </div>
          </header>

          <div
            style={{
              maxWidth: 760,
              margin: '0 auto',
              width: '100%',
              display: 'flex',
              flexDirection: 'column',
              gap: 28,
            }}
          >
            {/* Product Identity Hero */}
            <div
              style={{
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                flexWrap: 'wrap',
                gap: 16,
                paddingBottom: 20,
                borderBottom: '1px solid oklch(93% 0.003 260)',
              }}
            >
              <div style={{ display: 'flex', alignItems: 'center', gap: 14 }}>
                <SiteMark
                  name={site.name}
                  domain={site.domain}
                  logoUrl={site.logo_url}
                  size="large"
                />
                <div>
                  <h1
                    style={{
                      margin: 0,
                      fontSize: 20,
                      fontWeight: 640,
                      color: 'oklch(15% 0.01 260)',
                    }}
                  >
                    {site.name}
                  </h1>
                  <span style={{ fontSize: 13.5, color: 'oklch(50% 0.01 260)' }}>
                    {site.domain}
                  </span>
                </div>
              </div>

              <button
                type="button"
                className="arcops-grok-drawer-email-copy"
                onClick={() => {
                  void navigator.clipboard?.writeText(mailboxAddress);
                  setCopiedEmail(true);
                  window.setTimeout(() => setCopiedEmail(false), 1600);
                }}
                title="Copy product mailbox address"
              >
                <span className="arcops-grok-drawer-email-dot" />
                <span>{mailboxAddress}</span>
                {copiedEmail ? <CheckIcon size={12} /> : <CopySimpleIcon size={12} />}
              </button>
            </div>

            {/* Section 1: Product Positioning & Profile */}
            <section
              style={{
                padding: '20px 22px',
                borderRadius: 16,
                border: '1px solid oklch(92% 0.003 260)',
                background: 'oklch(98.8% 0.001 260)',
                display: 'flex',
                flexDirection: 'column',
                gap: 14,
              }}
            >
              <div
                style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}
              >
                <div>
                  <strong style={{ fontSize: 14.5, color: 'oklch(16% 0.01 260)' }}>
                    Product Positioning
                  </strong>
                  <p style={{ margin: '2px 0 0', fontSize: 12, color: 'oklch(52% 0.01 260)' }}>
                    Core positioning and audience context for {site.name}.
                  </p>
                </div>
                {!editingProfile && (
                  <button
                    type="button"
                    onClick={() => setEditingProfile(true)}
                    style={{
                      display: 'inline-flex',
                      alignItems: 'center',
                      gap: 6,
                      border: '1px solid oklch(89% 0.004 260)',
                      borderRadius: 999,
                      background: '#fff',
                      padding: '5px 12px',
                      fontSize: 12,
                      fontWeight: 560,
                      color: 'oklch(28% 0.01 260)',
                      cursor: 'pointer',
                    }}
                  >
                    <PencilSimpleIcon size={13} />
                    <span>Edit</span>
                  </button>
                )}
              </div>

              {editingProfile ? (
                <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
                  <label style={{ display: 'flex', flexDirection: 'column', gap: 5, fontSize: 12 }}>
                    <span style={{ fontWeight: 560, color: 'oklch(36% 0.01 260)' }}>Tagline</span>
                    <input
                      type="text"
                      value={tagline}
                      onChange={(e) => setTagline(e.target.value)}
                      placeholder="One-sentence value proposition"
                      style={{
                        height: 36,
                        padding: '0 12px',
                        borderRadius: 10,
                        border: '1px solid oklch(88% 0.004 260)',
                        background: '#fff',
                        font: 'inherit',
                        fontSize: 13.5,
                      }}
                    />
                  </label>
                  <label style={{ display: 'flex', flexDirection: 'column', gap: 5, fontSize: 12 }}>
                    <span style={{ fontWeight: 560, color: 'oklch(36% 0.01 260)' }}>
                      Short description
                    </span>
                    <input
                      type="text"
                      value={shortDescription}
                      onChange={(e) => setShortDescription(e.target.value)}
                      placeholder="What the product does and why customers choose it"
                      style={{
                        height: 36,
                        padding: '0 12px',
                        borderRadius: 10,
                        border: '1px solid oklch(88% 0.004 260)',
                        background: '#fff',
                        font: 'inherit',
                        fontSize: 13.5,
                      }}
                    />
                  </label>
                  <div
                    style={{
                      display: 'grid',
                      gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))',
                      gap: 12,
                    }}
                  >
                    <label
                      style={{ display: 'flex', flexDirection: 'column', gap: 5, fontSize: 12 }}
                    >
                      <span style={{ fontWeight: 560, color: 'oklch(36% 0.01 260)' }}>
                        Target audience
                      </span>
                      <input
                        type="text"
                        value={targetAudience}
                        onChange={(e) => setTargetAudience(e.target.value)}
                        placeholder="Who this product is built for"
                        style={{
                          height: 36,
                          padding: '0 12px',
                          borderRadius: 10,
                          border: '1px solid oklch(88% 0.004 260)',
                          background: '#fff',
                          font: 'inherit',
                          fontSize: 13.5,
                        }}
                      />
                    </label>
                    <label
                      style={{ display: 'flex', flexDirection: 'column', gap: 5, fontSize: 12 }}
                    >
                      <span style={{ fontWeight: 560, color: 'oklch(36% 0.01 260)' }}>
                        Pricing model
                      </span>
                      <input
                        type="text"
                        value={pricingModel}
                        onChange={(e) => setPricingModel(e.target.value)}
                        placeholder="e.g. Freemium, $29/mo SaaS, Usage-based API"
                        style={{
                          height: 36,
                          padding: '0 12px',
                          borderRadius: 10,
                          border: '1px solid oklch(88% 0.004 260)',
                          background: '#fff',
                          font: 'inherit',
                          fontSize: 13.5,
                        }}
                      />
                    </label>
                  </div>
                  {saveProfile.isError && (
                    <p
                      role="alert"
                      style={{ margin: 0, fontSize: 12.5, color: 'oklch(48% 0.16 25)' }}
                    >
                      {saveProfile.error instanceof Error
                        ? saveProfile.error.message
                        : 'Could not save product positioning. Try again.'}
                    </p>
                  )}
                  <div
                    style={{ display: 'flex', justifyContent: 'flex-end', gap: 8, marginTop: 4 }}
                  >
                    <button
                      type="button"
                      className="mika-mail-secondary-btn"
                      onClick={() => setEditingProfile(false)}
                    >
                      Cancel
                    </button>
                    <button
                      type="button"
                      className="mika-mail-primary-btn"
                      disabled={saveProfile.isPending}
                      onClick={() => saveProfile.mutate()}
                    >
                      {saveProfile.isPending ? 'Saving…' : 'Save'}
                    </button>
                  </div>
                </div>
              ) : (
                <div
                  style={{
                    display: 'grid',
                    gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))',
                    gap: 14,
                    fontSize: 13.5,
                    lineHeight: 1.55,
                  }}
                >
                  <div>
                    <div style={{ fontSize: 11.5, fontWeight: 560, color: 'oklch(52% 0.01 260)' }}>
                      Tagline
                    </div>
                    <div style={{ color: 'oklch(18% 0.01 260)', fontWeight: 540 }}>
                      {profile?.tagline || 'Not set yet'}
                    </div>
                  </div>
                  <div>
                    <div style={{ fontSize: 11.5, fontWeight: 560, color: 'oklch(52% 0.01 260)' }}>
                      Description
                    </div>
                    <div style={{ color: 'oklch(28% 0.01 260)' }}>
                      {profile?.description_short || 'Not set yet.'}
                    </div>
                  </div>
                  <div>
                    <div style={{ fontSize: 11.5, fontWeight: 560, color: 'oklch(52% 0.01 260)' }}>
                      Target Audience
                    </div>
                    <div style={{ color: 'oklch(28% 0.01 260)' }}>
                      {profile?.target_audience || 'Not specified'}
                    </div>
                  </div>
                  <div>
                    <div style={{ fontSize: 11.5, fontWeight: 560, color: 'oklch(52% 0.01 260)' }}>
                      Pricing Model
                    </div>
                    <div style={{ color: 'oklch(28% 0.01 260)' }}>
                      {profile?.pricing_model || 'Not specified'}
                    </div>
                  </div>
                </div>
              )}
            </section>

            {/* Section 2: Product Knowledge Base (Editable Markdown Sections) */}
            <section style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
              <div
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  gap: 12,
                  flexWrap: 'wrap',
                }}
              >
                <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                  <strong style={{ fontSize: 15, color: 'oklch(16% 0.01 260)' }}>
                    Product Knowledge Base
                  </strong>
                  <span className="arcops-grok-badge-pill">{activeNodes.length} sections</span>
                </div>

                {!addingSection && (
                  <button
                    type="button"
                    onClick={() => setAddingSection(true)}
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
                    <span>Add section</span>
                  </button>
                )}
              </div>

              {addingSection && (
                <div
                  style={{
                    padding: '18px 20px',
                    borderRadius: 14,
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
                      flexWrap: 'wrap',
                      gap: 8,
                    }}
                  >
                    <strong style={{ fontSize: 13.5, color: 'oklch(16% 0.01 260)' }}>
                      New Knowledge Section
                    </strong>
                    <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
                      {CONTEXT_SECTION_TEMPLATES.map((tpl) => (
                        <button
                          key={tpl.label}
                          type="button"
                          onClick={() => {
                            setNewSectionTitle(tpl.title);
                            setNewSectionBody(tpl.bodyMd);
                          }}
                          style={{
                            height: 24,
                            padding: '0 9px',
                            borderRadius: 999,
                            border: '1px solid oklch(90% 0.004 260)',
                            background: 'oklch(98% 0.002 260)',
                            color: 'oklch(38% 0.01 260)',
                            font: 'inherit',
                            fontSize: 11.5,
                            fontWeight: 540,
                            cursor: 'pointer',
                          }}
                        >
                          + {tpl.label}
                        </button>
                      ))}
                    </div>
                  </div>

                  <input
                    type="text"
                    value={newSectionTitle}
                    onChange={(e) => setNewSectionTitle(e.target.value)}
                    placeholder="Section title (e.g. Pricing & Plans, Support FAQ, Competitors)"
                    style={{
                      height: 36,
                      padding: '0 12px',
                      borderRadius: 10,
                      border: '1px solid oklch(88% 0.004 260)',
                      background: '#fff',
                      font: 'inherit',
                      fontSize: 13.5,
                      fontWeight: 580,
                    }}
                  />
                  <textarea
                    rows={6}
                    value={newSectionBody}
                    onChange={(e) => setNewSectionBody(e.target.value)}
                    placeholder="Write Markdown notes, FAQs, pricing rules, or technical context…"
                    style={{
                      padding: '10px 12px',
                      borderRadius: 10,
                      border: '1px solid oklch(88% 0.004 260)',
                      background: '#fff',
                      font: 'inherit',
                      fontSize: 13,
                      lineHeight: 1.55,
                      resize: 'vertical',
                    }}
                  />
                  {createSection.isError && (
                    <p
                      role="alert"
                      style={{ margin: 0, fontSize: 12.5, color: 'oklch(48% 0.16 25)' }}
                    >
                      {createSection.error instanceof Error
                        ? createSection.error.message
                        : 'Could not create section.'}
                    </p>
                  )}
                  <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
                    <button
                      type="button"
                      className="mika-mail-secondary-btn"
                      onClick={() => {
                        setAddingSection(false);
                        setNewSectionTitle('');
                        setNewSectionBody('');
                      }}
                    >
                      Cancel
                    </button>
                    <button
                      type="button"
                      className="mika-mail-primary-btn"
                      disabled={!newSectionTitle.trim() || createSection.isPending}
                      onClick={() => createSection.mutate()}
                    >
                      {createSection.isPending ? 'Saving…' : 'Save section'}
                    </button>
                  </div>
                </div>
              )}

              {activeNodes.length === 0 ? (
                <p style={{ margin: 0, fontSize: 13, color: 'oklch(52% 0.01 260)' }}>
                  No context sections for {site.name} yet.
                </p>
              ) : (
                <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
                  {activeNodes.map((node, idx) => (
                    <LivingContextChapterCard
                      key={node.id}
                      workspaceId={workspaceId}
                      siteId={site.id}
                      node={node}
                      index={idx + 1}
                      onUpdated={invalidateContextAndProfile}
                    />
                  ))}
                </div>
              )}
            </section>
          </div>
        </div>
      </div>
    </main>
  );
}

function LivingContextChapterCard({
  workspaceId,
  siteId,
  node,
  index,
  onUpdated,
}: {
  workspaceId: string;
  siteId: number;
  node: SiteContextNode;
  index: number;
  onUpdated: () => Promise<void>;
}) {
  const nodeDetailQuery = useQuery({
    ...siteContextNodeQueryOptions(workspaceId, siteId, node.id),
    enabled: Boolean(workspaceId && siteId > 0 && !node.bodyMd),
  });
  const resolvedNode = nodeDetailQuery.data?.node ?? node;
  const markdown = (resolvedNode.bodyMd ?? node.bodyMd ?? '').trim();

  const [editing, setEditing] = useState(false);
  const [titleDraft, setTitleDraft] = useState(node.title);
  const [bodyDraft, setBodyDraft] = useState(markdown);

  useEffect(() => {
    if (!editing) {
      setTitleDraft(resolvedNode.title || node.title);
      setBodyDraft((resolvedNode.bodyMd ?? node.bodyMd ?? '').trim());
    }
  }, [editing, node.bodyMd, node.title, resolvedNode.bodyMd, resolvedNode.title]);

  const updateSection = useMutation({
    mutationFn: () =>
      apiFetch(`/api/sites/${siteId}/context/nodes/${node.id}`, {
        method: 'PUT',
        body: JSON.stringify({
          baseVersion: resolvedNode.version ?? node.version,
          title: titleDraft.trim() || node.title,
          bodyMd: bodyDraft.trim() || null,
        }),
      }),
    onSuccess: async () => {
      setEditing(false);
      await onUpdated();
    },
  });

  const archiveSection = useMutation({
    mutationFn: () =>
      apiFetch(
        `/api/sites/${siteId}/context/nodes/${node.id}?baseVersion=${resolvedNode.version ?? node.version}`,
        { method: 'DELETE' },
      ),
    onSuccess: async () => {
      await onUpdated();
    },
  });

  const isSystemSection = node.path === 'product' || node.path === 'growth-memory';

  return (
    <div
      style={{
        padding: '18px 20px',
        borderRadius: 14,
        border: '1px solid oklch(92% 0.003 260)',
        background: 'var(--surface)',
      }}
    >
      <div
        style={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: 10,
          marginBottom: 10,
        }}
      >
        <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
          <span
            style={{
              fontSize: 14,
              fontWeight: 620,
              color: 'oklch(16% 0.01 260)',
            }}
          >
            {String(index).padStart(2, '0')} · {node.title}
          </span>
          {node.writePolicy === 'system_sync' && (
            <span
              style={{
                fontSize: 11,
                fontWeight: 540,
                padding: '2px 8px',
                borderRadius: 999,
                background: 'oklch(96% 0.003 260)',
                color: 'oklch(46% 0.01 260)',
              }}
            >
              System section
            </span>
          )}
        </div>

        {!editing && (
          <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
            <button
              type="button"
              onClick={() => setEditing(true)}
              style={{
                display: 'inline-flex',
                alignItems: 'center',
                gap: 5,
                height: 26,
                padding: '0 10px',
                borderRadius: 999,
                border: '1px solid oklch(89% 0.004 260)',
                background: '#fff',
                color: 'oklch(28% 0.01 260)',
                font: 'inherit',
                fontSize: 11.5,
                fontWeight: 560,
                cursor: 'pointer',
              }}
            >
              <PencilSimpleIcon size={12} />
              <span>Edit</span>
            </button>
            {!isSystemSection && (
              <button
                type="button"
                disabled={archiveSection.isPending}
                onClick={() => archiveSection.mutate()}
                title="Delete section"
                aria-label="Delete section"
                style={{
                  display: 'inline-flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  width: 26,
                  height: 26,
                  borderRadius: 999,
                  border: '1px solid oklch(90% 0.004 260)',
                  background: '#fff',
                  color: 'oklch(48% 0.01 260)',
                  cursor: 'pointer',
                }}
              >
                <TrashIcon size={12} />
              </button>
            )}
          </div>
        )}
      </div>

      {editing ? (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
          {!isSystemSection && (
            <input
              type="text"
              value={titleDraft}
              onChange={(e) => setTitleDraft(e.target.value)}
              placeholder="Section title"
              style={{
                height: 34,
                padding: '0 11px',
                borderRadius: 9,
                border: '1px solid oklch(88% 0.004 260)',
                background: '#fff',
                font: 'inherit',
                fontSize: 13,
                fontWeight: 580,
              }}
            />
          )}
          <textarea
            rows={7}
            value={bodyDraft}
            onChange={(e) => setBodyDraft(e.target.value)}
            placeholder="Write Markdown notes for this section…"
            style={{
              padding: '10px 12px',
              borderRadius: 10,
              border: '1px solid oklch(88% 0.004 260)',
              background: '#fff',
              font: 'inherit',
              fontSize: 13,
              lineHeight: 1.55,
              resize: 'vertical',
            }}
          />
          {updateSection.isError && (
            <p role="alert" style={{ margin: 0, fontSize: 12, color: 'oklch(48% 0.16 25)' }}>
              {updateSection.error instanceof Error
                ? updateSection.error.message
                : 'Could not save section changes.'}
            </p>
          )}
          <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
            <button
              type="button"
              className="mika-mail-secondary-btn"
              onClick={() => setEditing(false)}
            >
              Cancel
            </button>
            <button
              type="button"
              className="mika-mail-primary-btn"
              disabled={updateSection.isPending}
              onClick={() => updateSection.mutate()}
            >
              {updateSection.isPending ? 'Saving…' : 'Save'}
            </button>
          </div>
        </div>
      ) : nodeDetailQuery.isPending && !markdown ? (
        <p style={{ margin: 0, fontSize: 13, color: 'oklch(56% 0.01 260)' }}>
          Loading section content…
        </p>
      ) : markdown ? (
        <div style={{ fontSize: 13.5, lineHeight: 1.6, color: 'oklch(30% 0.01 260)' }}>
          <SemanticMarkdown content={markdown} />
        </div>
      ) : (
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: 12,
            flexWrap: 'wrap',
          }}
        >
          <p style={{ margin: 0, fontSize: 13, color: 'oklch(54% 0.01 260)' }}>
            {node.path === 'growth-memory'
              ? 'Record durable growth and experiment lessons here.'
              : 'No content recorded in this section yet.'}
          </p>
          <button
            type="button"
            onClick={() => setEditing(true)}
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
            + Add notes
          </button>
        </div>
      )}
    </div>
  );
}
