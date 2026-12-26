import { useRouterState } from '@tanstack/react-router';

import { ArcopsWordmark } from '@/ui/logo';
import '@/ui/site-dashboard/employee-inbox-view.css';
import '@/ui/site-dashboard/inbox-view.css';
import '@/ui/site-dashboard/v1-view.css';

const DEFAULT_SKELETON_ROWS = 3;

type WorkspaceLoadingRoute =
  | 'chat'
  | 'social'
  | 'mail'
  | 'reports'
  | 'products'
  | 'product-organic-search'
  | 'settings-workspace'
  | 'settings'
  | 'connections-workspace'
  | 'connection-workspace-detail'
  | 'connections-product'
  | 'connection-product-detail'
  | 'other';

function loadingRoute(pathname: string): WorkspaceLoadingRoute {
  const workspacePath = pathname.match(/^\/w\/[^/]+(?:\/([^/?#]+))?/)?.[1];
  if (!workspacePath || workspacePath === 'chat') return 'chat';
  if (
    workspacePath === 'overview' ||
    workspacePath === 'analytics' ||
    workspacePath === 'reports'
  ) {
    return 'reports';
  }
  if (workspacePath === 'social') return 'social';
  if (workspacePath === 'inbox' || workspacePath === 'mail') return 'mail';
  if (
    workspacePath === 'products' ||
    (workspacePath === 'sites' && !/^\/w\/[^/]+\/sites\/\d+/.test(pathname))
  ) {
    return 'products';
  }
  const siteViewMatch = pathname.match(/^\/w\/[^/]+\/sites\/\d+\/([^/?#]+)/)?.[1];
  if (siteViewMatch) {
    if (siteViewMatch === 'social') return 'social';
    if (siteViewMatch === 'inbox' || siteViewMatch === 'mail') return 'mail';
    if (siteViewMatch === 'overview' || siteViewMatch === 'reports') return 'reports';
    if (siteViewMatch === 'context') return 'products';
    if (siteViewMatch === 'search-console') return 'product-organic-search';
  }
  if (/^\/w\/[^/]+\/sites\/\d+\/integrations\/?$/.test(pathname)) return 'connections-product';
  if (/^\/w\/[^/]+\/sites\/\d+\/integrations\//.test(pathname)) return 'connection-product-detail';
  if (workspacePath === 'settings') {
    if (/\/settings\/integrations\/?$/.test(pathname)) return 'connections-workspace';
    if (/\/settings\/integrations\//.test(pathname)) return 'connection-workspace-detail';
    if (/\/settings(?:\/general)?\/?$/.test(pathname)) return 'settings-workspace';
    return 'settings';
  }
  return 'other';
}

export function AppShellLoading() {
  const pathname = useRouterState({ select: (state) => state.location.pathname });
  const route = loadingRoute(pathname);
  const navigationRows = 6;

  return (
    <div className="arcops-loading-shell" role="status" aria-busy="true" aria-live="polite">
      <span className="visually-hidden">Loading workspace…</span>

      <aside className="arcops-loading-sidebar" aria-hidden="true">
        <header className="arcops-loading-sidebar-header">
          <ArcopsWordmark className="app-wordmark" />
        </header>
        <div className="arcops-loading-navigation">
          <div
            style={{
              display: 'flex',
              alignItems: 'center',
              gap: 10,
              height: 40,
              padding: '0 10px',
            }}
          >
            <span className="skeleton" style={{ width: 28, height: 28, borderRadius: 999 }} />
            <span className="skeleton" style={{ width: 56, height: 14, borderRadius: 6 }} />
          </div>
          <div className="arcops-loading-product-nav-group">
            {Array.from({ length: navigationRows }, (_, index) => (
              <div className="skeleton arcops-loading-nav-item" key={index} />
            ))}
          </div>
        </div>
        <div className="arcops-loading-sidebar-footer">
          <div className="skeleton arcops-loading-account" />
        </div>
      </aside>

      <div className="arcops-loading-frame">
        <main className="arcops-loading-main" aria-hidden="true">
          <header className="arcops-loading-mobile-header">
            <ArcopsWordmark className="app-wordmark" />
          </header>
          <AppShellContentLoading route={route} />
        </main>
      </div>
    </div>
  );
}

function ConnectionsDirectorySkeleton({
  browseTitle,
  groupRows,
}: {
  browseTitle: string;
  groupRows: number[];
}) {
  return (
    <div className="arcops-site-integration-overview">
      <section className="arcops-site-integration-section">
        <header className="arcops-site-integration-section-heading">
          <h2>Installed</h2>
        </header>
        <div className="arcops-installed-integrations" aria-busy="true">
          {Array.from({ length: 4 }, (_, index) => (
            <span className="skeleton arcops-installed-integration-loading" key={index} />
          ))}
        </div>
      </section>

      <section className="arcops-integration-browser">
        <header className="arcops-site-integration-section-heading arcops-integration-browser-heading">
          <h2>{browseTitle}</h2>
        </header>
        <div className="arcops-integration-browser-groups">
          {groupRows.map((rows, groupIndex) => (
            <section className="arcops-integration-browser-group" key={groupIndex}>
              <h3>
                <span className="skeleton arcops-loading-integration-group-label" />
              </h3>
              <div className="arcops-integration-browser-grid">
                {Array.from({ length: rows }, (_, index) => (
                  <div className="arcops-integration-browser-item" key={index}>
                    <div className="arcops-integration-browser-provider">
                      <span className="skeleton arcops-integration-browser-logo arcops-integration-browser-logo-loading" />
                      <div>
                        <span className="skeleton arcops-site-integration-loading-name" />
                        <span className="skeleton arcops-site-integration-loading-resource" />
                      </div>
                    </div>
                    <span className="skeleton arcops-integration-browser-action-loading" />
                  </div>
                ))}
              </div>
            </section>
          ))}
        </div>
      </section>
    </div>
  );
}

function WorkspaceConnectionsLoading() {
  return (
    <div className="arcops-workspace-settings-route">
      <div className="arcops-kumo-content arcops-workspace-settings arcops-workspace-settings-integrations arcops-loading-content">
        <div className="arcops-integration-page-body">
          <div className="workspace-settings-main arcops-workspace-connections-main">
            <ConnectionsDirectorySkeleton browseTitle="Browse integrations" groupRows={[2, 1, 3]} />
          </div>
        </div>
      </div>
    </div>
  );
}

function ProductConnectionsLoading() {
  return (
    <div className="arcops-kumo-content arcops-loading-content">
      {[1, 2, 1].map((rows, group) => (
        <div className="arcops-integration-rows-skeleton" aria-busy="true" key={group}>
          <span className="skeleton arcops-integration-rows-skeleton-heading" />
          <div className="arcops-integration-rows">
            {Array.from({ length: rows }, (_, index) => (
              <span className="skeleton arcops-integration-rows-skeleton-row" key={index} />
            ))}
          </div>
        </div>
      ))}
    </div>
  );
}

export function IntegrationProviderDetailSkeleton() {
  return (
    <div className="arcops-integration-detail arcops-provider-detail-loading" aria-hidden="true">
      <section className="arcops-provider-detail-loading-hero">
        <span className="skeleton arcops-provider-detail-loading-logo" />
        <div className="arcops-provider-detail-loading-heading">
          <span className="skeleton arcops-provider-detail-loading-title" />
          <span className="skeleton arcops-provider-detail-loading-description" />
        </div>
        <span className="skeleton arcops-provider-detail-loading-status" />
      </section>
      <section className="arcops-provider-detail-loading-section">
        <span className="skeleton arcops-provider-detail-loading-section-title" />
        {Array.from({ length: 3 }, (_, index) => (
          <div className="arcops-provider-detail-loading-row" key={index}>
            <div>
              <span className="skeleton arcops-provider-detail-loading-row-title" />
              <span className="skeleton arcops-provider-detail-loading-row-copy" />
            </div>
            <span className="skeleton arcops-provider-detail-loading-action" />
          </div>
        ))}
      </section>
    </div>
  );
}

function IntegrationBreadcrumbSkeleton() {
  return (
    <div
      className="arcops-provider-breadcrumb arcops-provider-breadcrumb-loading"
      aria-hidden="true"
    >
      <span className="skeleton" />
      <span className="skeleton" />
      <span className="skeleton" />
    </div>
  );
}

function ProductConnectionDetailLoading() {
  return (
    <div className="arcops-site-workspace">
      <div className="arcops-site-view arcops-site-view-integrations">
        <div className="arcops-product-integrations-route">
          <IntegrationBreadcrumbSkeleton />
          <div className="arcops-kumo-content arcops-integration-provider-page arcops-loading-content">
            <IntegrationProviderDetailSkeleton />
          </div>
        </div>
      </div>
    </div>
  );
}

function WorkspaceConnectionDetailLoading() {
  return (
    <div className="arcops-workspace-settings-route">
      <div className="arcops-kumo-content arcops-workspace-settings arcops-workspace-settings-integrations arcops-loading-content">
        <div className="arcops-integration-page-body">
          <div className="workspace-settings-main arcops-workspace-connection-detail-main">
            <div className="arcops-workspace-connection-detail-route">
              <IntegrationBreadcrumbSkeleton />
              <div className="arcops-workspace-integration-content arcops-connection-provider-page">
                <IntegrationProviderDetailSkeleton />
              </div>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}

function AppShellContentLoading({ route }: { route: WorkspaceLoadingRoute }) {
  if (route === 'chat') return <WorkspaceChatSkeleton />;
  if (route === 'social') return <WorkspaceSocialSkeleton />;
  if (route === 'mail') {
    return (
      <div className="arcops-inbox-view">
        <WorkspaceInboxSkeleton />
      </div>
    );
  }
  if (route === 'reports') return <WorkspaceReportsSkeleton />;

  if (route === 'products') {
    return (
      <div className="arcops-v1-surface-fill">
        <div className="arcops-v1-surface-scroll">
          <div className="arcops-v1-surface-container arcops-v1-surface-container-wide">
            <header className="arcops-v1-page-head">
              <div className="arcops-v1-page-head-main">
                <div className="arcops-v1-page-head-title-row">
                  <h1>Products</h1>
                </div>
              </div>
              <div className="arcops-v1-page-head-actions">
                <span className="skeleton" style={{ width: 108, height: 32, borderRadius: 999 }} />
              </div>
            </header>
            <WorkspaceProductsTableSkeleton rowCount={3} />
          </div>
        </div>
      </div>
    );
  }

  if (route === 'settings-workspace') {
    return (
      <div className="arcops-workspace-settings-route">
        <div className="arcops-kumo-content arcops-workspace-settings arcops-loading-content">
          <LoadingPageHeader
            title="Workspace details"
            description="Manage this workspace’s name, logo, and stable URL."
            action={false}
          />
          <div className="workspace-settings-main">
            <WorkspaceProfileSkeleton />
          </div>
        </div>
      </div>
    );
  }

  if (route === 'connections-workspace') {
    return <WorkspaceConnectionsLoading />;
  }

  if (route === 'connections-product') {
    return <ProductConnectionsLoading />;
  }

  if (route === 'connection-product-detail') {
    return <ProductConnectionDetailLoading />;
  }

  if (route === 'connection-workspace-detail') {
    return <WorkspaceConnectionDetailLoading />;
  }

  if (route === 'settings') {
    return (
      <div className="arcops-workspace-settings-route">
        <div className="arcops-kumo-content arcops-workspace-settings arcops-loading-content">
          <LoadingPageHeader
            title="Workspace settings"
            description="Manage workspace identity and access defaults."
            action={false}
          />
          <section className="arcops-loading-settings-summary">
            {Array.from({ length: 4 }, (_, index) => (
              <div key={index}>
                <div className="skeleton skeleton-label" />
                <div className="skeleton arcops-loading-settings-value" />
              </div>
            ))}
          </section>
          <section className="arcops-kumo-panel arcops-loading-settings-panel">
            <div className="skeleton skeleton-title" />
            {Array.from({ length: 3 }, (_, index) => (
              <div className="arcops-loading-settings-row" key={index}>
                <div className="skeleton arcops-loading-settings-copy" />
                <div className="skeleton arcops-loading-settings-status" />
                <div className="skeleton arcops-loading-settings-action" />
              </div>
            ))}
          </section>
        </div>
      </div>
    );
  }

  if (route === 'product-organic-search') {
    return (
      <div className="arcops-site-workspace">
        <header className="arcops-kumo-section-header arcops-loading-section-nav">
          <div className="arcops-loading-section-tabs">
            {Array.from({ length: 2 }, (_, index) => (
              <div className="skeleton arcops-loading-section-tab" key={index} />
            ))}
          </div>
          <div className="skeleton arcops-loading-section-filter" />
        </header>
        <div className="arcops-site-view arcops-site-view-search-console arcops-loading-content">
          <section className="arcops-kumo-panel arcops-loading-generic-panel">
            <div className="skeleton skeleton-title" />
            <div className="skeleton skeleton-row" />
            <div className="skeleton skeleton-row" />
          </section>
        </div>
      </div>
    );
  }

  return <WorkspaceChatSkeleton />;
}

export function WorkspaceChatSkeleton() {
  return (
    <div className="arcops-grok-shell" role="status" aria-label="Loading Chat" aria-busy="true">
      <div className="arcops-grok-stage" aria-hidden="true">
        <div className="arcops-grok-stream">
          <div className="arcops-grok-stream-inner">
            <div className="arcops-grok-date-divider">
              <span>Today</span>
            </div>
            <div style={{ display: 'flex', flexDirection: 'column', gap: 14, paddingTop: 4 }}>
              <div className="arcops-grok-turn-group is-assistant">
                <div
                  className="arcops-grok-bubble is-assistant"
                  style={{ width: 'min(26rem, 78%)', display: 'grid', gap: 8 }}
                >
                  <span
                    className="skeleton"
                    style={{ width: '88%', height: 13, borderRadius: 6 }}
                  />
                  <span
                    className="skeleton"
                    style={{ width: '62%', height: 13, borderRadius: 6 }}
                  />
                </div>
              </div>
              <div className="arcops-grok-turn-group is-user">
                <div
                  className="arcops-grok-bubble is-user"
                  style={{
                    width: 'min(18rem, 64%)',
                    background: 'oklch(93% 0.003 260)',
                    color: 'transparent',
                    display: 'grid',
                    gap: 6,
                  }}
                >
                  <span
                    className="skeleton"
                    style={{ width: '90%', height: 13, borderRadius: 6 }}
                  />
                </div>
              </div>
              <div className="arcops-grok-turn-group is-assistant">
                <div
                  className="arcops-grok-bubble is-assistant"
                  style={{ width: 'min(34rem, 86%)', display: 'grid', gap: 8 }}
                >
                  <span
                    className="skeleton"
                    style={{ width: '94%', height: 13, borderRadius: 6 }}
                  />
                  <span
                    className="skeleton"
                    style={{ width: '82%', height: 13, borderRadius: 6 }}
                  />
                  <span
                    className="skeleton"
                    style={{ width: '54%', height: 13, borderRadius: 6 }}
                  />
                </div>
              </div>
            </div>
          </div>
        </div>
        <div className="arcops-grok-composer-bar">
          <div className="arcops-grok-composer-inner">
            <div className="arcops-grok-composer-row">
              <div
                style={{
                  width: '100%',
                  height: 44,
                  borderRadius: 999,
                  border: '1px solid oklch(91% 0.003 260)',
                  background: '#fff',
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  padding: '0 8px 0 18px',
                }}
              >
                <span className="skeleton" style={{ width: 220, height: 13, borderRadius: 6 }} />
                <span className="skeleton" style={{ width: 30, height: 30, borderRadius: 999 }} />
              </div>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}

export function WorkspaceNeedsYouSkeleton() {
  return <WorkspaceChatSkeleton />;
}

export function WorkspaceSocialSkeleton() {
  return (
    <div
      className="arcops-v1-subnav-shell"
      role="status"
      aria-label="Loading Social"
      aria-busy="true"
    >
      <aside className="arcops-v1-subnav-rail" aria-hidden="true">
        <div className="arcops-v1-subnav-head">
          <span className="skeleton" style={{ width: '100%', height: 36, borderRadius: 10 }} />
        </div>
        <nav className="arcops-v1-subnav-body">
          <section className="arcops-v1-subnav-group">
            <div className="arcops-v1-subnav-group-head">
              <span className="arcops-v1-subnav-group-label">Channels</span>
            </div>
            <ul className="arcops-v1-subnav-list">
              {Array.from({ length: 2 }, (_, idx) => (
                <li key={idx}>
                  <div className="arcops-v1-subnav-item">
                    <span className="skeleton" style={{ width: 16, height: 16, borderRadius: 4 }} />
                    <span
                      className="skeleton"
                      style={{ width: idx === 0 ? 84 : 68, height: 13, borderRadius: 6 }}
                    />
                  </div>
                </li>
              ))}
            </ul>
          </section>
        </nav>
      </aside>
      <div className="arcops-v1-subnav-main" aria-hidden="true">
        <div className="arcops-v1-surface-scroll">
          <div className="arcops-v1-surface-container arcops-v1-surface-container-wide">
            <header className="arcops-v1-page-head">
              <div className="arcops-v1-page-head-main">
                <div className="arcops-v1-page-head-title-row">
                  <h1>X (Twitter) Posts &amp; Threads</h1>
                </div>
              </div>
            </header>
            <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
              <div
                style={{
                  padding: '13px 18px',
                  borderRadius: 14,
                  border: '1px solid oklch(92% 0.003 260)',
                  background: 'var(--surface)',
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                }}
              >
                <span className="skeleton" style={{ width: 220, height: 14, borderRadius: 6 }} />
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
                >
                  <span className="skeleton" style={{ width: 140, height: 13, borderRadius: 6 }} />
                  <span
                    className="skeleton"
                    style={{ width: '92%', height: 14, borderRadius: 6 }}
                  />
                  <span
                    className="skeleton"
                    style={{ width: '74%', height: 14, borderRadius: 6 }}
                  />
                </div>
              ))}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}

export function WorkspaceReportsSkeleton() {
  return (
    <div
      className="arcops-v1-subnav-shell"
      role="status"
      aria-label="Loading Analytics"
      aria-busy="true"
    >
      <aside className="arcops-v1-subnav-rail" aria-hidden="true">
        <div className="arcops-v1-subnav-head">
          <span className="skeleton" style={{ width: '100%', height: 36, borderRadius: 10 }} />
        </div>
        <nav className="arcops-v1-subnav-body">
          {[1, 4, 2].map((count, groupIdx) => (
            <section key={groupIdx} className="arcops-v1-subnav-group">
              <div className="arcops-v1-subnav-group-head">
                <span className="skeleton" style={{ width: 64, height: 10, borderRadius: 4 }} />
              </div>
              <ul className="arcops-v1-subnav-list">
                {Array.from({ length: count }, (_, idx) => (
                  <li key={idx}>
                    <div className="arcops-v1-subnav-item">
                      <span
                        className="skeleton"
                        style={{ width: 16, height: 16, borderRadius: 4 }}
                      />
                      <span
                        className="skeleton"
                        style={{ width: 104, height: 13, borderRadius: 6 }}
                      />
                    </div>
                  </li>
                ))}
              </ul>
            </section>
          ))}
        </nav>
      </aside>
      <div className="arcops-v1-subnav-main" aria-hidden="true">
        <div className="arcops-v1-surface-scroll">
          <div className="arcops-v1-surface-container arcops-v1-surface-container-wide">
            <header className="arcops-v1-page-head">
              <div className="arcops-v1-page-head-main">
                <div className="arcops-v1-page-head-title-row">
                  <h1>Business Overview</h1>
                </div>
              </div>
            </header>
            <div style={{ display: 'flex', flexDirection: 'column', gap: 20 }}>
              <div
                style={{
                  display: 'grid',
                  gridTemplateColumns: 'repeat(auto-fit, minmax(190px, 1fr))',
                  gap: 12,
                }}
              >
                {Array.from({ length: 4 }, (_, idx) => (
                  <div
                    key={idx}
                    style={{
                      padding: '16px 18px',
                      borderRadius: 16,
                      border: '1px solid oklch(92.5% 0.003 260)',
                      background: 'var(--surface)',
                      display: 'flex',
                      flexDirection: 'column',
                      gap: 8,
                    }}
                  >
                    <span className="skeleton" style={{ width: 88, height: 12, borderRadius: 6 }} />
                    <span className="skeleton" style={{ width: 68, height: 26, borderRadius: 8 }} />
                    <span className="skeleton" style={{ width: 96, height: 12, borderRadius: 6 }} />
                  </div>
                ))}
              </div>
              <div
                style={{
                  padding: '18px 20px 14px',
                  borderRadius: 16,
                  border: '1px solid oklch(92% 0.003 260)',
                  background: 'var(--surface)',
                  display: 'flex',
                  flexDirection: 'column',
                  gap: 12,
                }}
              >
                <span className="skeleton" style={{ width: 160, height: 14, borderRadius: 6 }} />
                <span
                  className="skeleton"
                  style={{ width: '100%', height: 170, borderRadius: 12 }}
                />
              </div>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}

function WorkspaceProfileSkeleton() {
  return (
    <div className="settings-dashboard arcops-workspace-general">
      <section
        className="settings-surface arcops-workspace-card arcops-loading-workspace-profile"
        aria-label="Loading workspace profile"
        aria-busy="true"
      >
        <div className="settings-surface-head">
          <div className="skeleton arcops-loading-workspace-mark" />
          <div>
            <h2>Workspace profile</h2>
            <p>This name appears in workspace selectors and member invitations.</p>
          </div>
          <div className="skeleton arcops-loading-workspace-logo-action" />
        </div>
        <div className="workspace-profile-form">
          <div className="settings-field arcops-workspace-name-field">
            <span className="settings-field-label">Workspace name</span>
            <div className="skeleton arcops-loading-workspace-input" />
            <p>The recognizable name shown throughout Arcops.</p>
          </div>
          <div className="settings-field settings-field-static">
            <span className="settings-field-label">Workspace slug</span>
            <div className="skeleton arcops-loading-workspace-input" />
            <p>A stable identifier used by integrations and links.</p>
          </div>
          <div className="workspace-profile-actions">
            <div className="skeleton arcops-loading-workspace-save" />
          </div>
        </div>
      </section>
    </div>
  );
}

function LoadingPageHeader({
  title,
  description,
  action = true,
}: {
  title: string;
  description: string;
  action?: boolean;
}) {
  return (
    <header className="arcops-kumo-page-header arcops-loading-page-header">
      <div>
        <h1>{title}</h1>
        <p>{description}</p>
      </div>
      {action && <div className="skeleton arcops-loading-action" />}
    </header>
  );
}

function safeRowCount(rowCount: number): number {
  return Math.min(Math.max(Math.round(rowCount), 2), 8);
}

export function WorkspaceProductsTableSkeleton({
  rowCount = DEFAULT_SKELETON_ROWS,
}: {
  rowCount?: number;
}) {
  return (
    <div
      style={{
        display: 'grid',
        gridTemplateColumns: 'repeat(auto-fill, minmax(320px, 1fr))',
        gap: 16,
      }}
      aria-label="Loading products"
      aria-busy="true"
      role="status"
    >
      {Array.from({ length: safeRowCount(rowCount) }, (_, index) => (
        <div
          key={index}
          style={{
            display: 'flex',
            flexDirection: 'column',
            justifyContent: 'space-between',
            gap: 14,
            padding: '18px 20px',
            borderRadius: 16,
            border: '1px solid oklch(91% 0.004 260)',
            background: '#fff',
            minHeight: 176,
          }}
          aria-hidden="true"
        >
          <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
              <span className="skeleton" style={{ width: 36, height: 36, borderRadius: 10 }} />
              <div style={{ display: 'grid', gap: 6, flex: 1 }}>
                <span className="skeleton" style={{ width: '48%', height: 14, borderRadius: 6 }} />
                <span className="skeleton" style={{ width: '36%', height: 11, borderRadius: 6 }} />
              </div>
            </div>
            <span className="skeleton" style={{ width: '90%', height: 13, borderRadius: 6 }} />
            <span className="skeleton" style={{ width: '68%', height: 13, borderRadius: 6 }} />
          </div>
          <div
            style={{
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              paddingTop: 10,
              borderTop: '1px solid oklch(94.5% 0.002 260)',
            }}
          >
            <span className="skeleton" style={{ width: 120, height: 12, borderRadius: 6 }} />
            <span className="skeleton" style={{ width: 64, height: 12, borderRadius: 6 }} />
          </div>
        </div>
      ))}
    </div>
  );
}

export function WorkspaceInboxSkeleton() {
  return (
    <div className="mika-gmail-stage" aria-label="Loading mail" aria-busy="true" role="status">
      <header className="mika-gmail-topbar" aria-hidden="true">
        <div className="mika-gmail-search-pill">
          <span className="skeleton" style={{ width: '60%', height: 13, borderRadius: 6 }} />
        </div>
        <div className="mika-gmail-topbar-right">
          <span className="skeleton" style={{ width: 78, height: 28, borderRadius: 999 }} />
          <span className="skeleton" style={{ width: 64, height: 28, borderRadius: 999 }} />
          <span className="skeleton" style={{ width: 56, height: 12, borderRadius: 6 }} />
        </div>
      </header>
      <div className="mika-gmail-list" aria-hidden="true">
        {Array.from({ length: 10 }, (_, idx) => (
          <div key={idx} className="mika-gmail-row" style={{ cursor: 'default' }}>
            <div className="mika-gmail-col-sender">
              <span className="mika-gmail-status-dot" />
              <span
                className="skeleton"
                style={{ width: idx % 2 === 0 ? 116 : 92, height: 13, borderRadius: 6 }}
              />
            </div>
            <div
              className="mika-gmail-col-body"
              style={{ display: 'flex', alignItems: 'center', gap: 8 }}
            >
              <span className="skeleton" style={{ width: 52, height: 18, borderRadius: 6 }} />
              <span
                className="skeleton"
                style={{ width: idx % 3 === 0 ? '64%' : '52%', height: 13, borderRadius: 6 }}
              />
            </div>
            <div className="mika-gmail-col-meta">
              <span className="skeleton" style={{ width: 42, height: 12, borderRadius: 6 }} />
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}
