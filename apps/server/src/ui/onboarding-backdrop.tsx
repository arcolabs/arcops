import { GearIcon, GlobeIcon, SquaresFourIcon, TrayIcon } from '@phosphor-icons/react';

import { ArcopsWordmark } from '@/ui/logo';
import { SiteMark } from '@/ui/site-mark';

export type BackdropSite = {
  id: number;
  name: string;
  domain: string;
  logo_url?: string | null;
};

const NAV_ITEMS = [
  { Icon: TrayIcon, label: 'Inbox' },
  { Icon: SquaresFourIcon, label: 'Products' },
  { Icon: GlobeIcon, label: 'Work' },
  { Icon: GearIcon, label: 'Settings' },
] as const;

// This is an inert preview of the real Workspace shell. Real Workspace and
// Product names make the destination legible without exposing interactive
// controls behind the onboarding surface.
export function OnboardingBackdrop({
  workspaceName,
  sites,
}: {
  workspaceName: string;
  sites: ReadonlyArray<BackdropSite>;
}) {
  return (
    <div className="ob-backdrop" aria-hidden="true">
      <div className="ob-backdrop-frame">
        <aside className="ob-bd-sidebar">
          <div className="ob-bd-brand">
            <ArcopsWordmark className="ob-wordmark" />
          </div>
          <nav className="ob-bd-nav">
            {NAV_ITEMS.map(({ Icon, label }) => (
              <span className="ob-bd-nav-item" key={label}>
                <Icon size={16} aria-hidden="true" />
                {label}
              </span>
            ))}
          </nav>
          <div className="ob-bd-products">
            <span className="ob-bd-products-label">Products</span>
            {sites.length === 0 ? (
              <span className="ob-bd-product-empty">Your first Product</span>
            ) : (
              sites.slice(0, 5).map((site) => (
                <span className="ob-bd-product" key={site.id}>
                  <SiteMark
                    name={site.name}
                    domain={site.domain}
                    logoUrl={site.logo_url}
                    size="small"
                  />
                  <span className="ob-bd-product-copy">
                    <strong>{site.name}</strong>
                    <small>{site.domain}</small>
                  </span>
                </span>
              ))
            )}
          </div>
        </aside>
        <div className="ob-bd-main">
          <div className="ob-bd-topbar">{workspaceName}</div>
          <div className="ob-bd-canvas">
            <div className="ob-bd-dashboard-head">
              <span>SEO Growth Agent</span>
              <strong>Today’s work</strong>
              <small>Researching the next evidence-backed action</small>
            </div>
            <div className="ob-bd-dashboard-grid">
              <section className="ob-bd-work-list">
                <span className="ob-bd-section-label">Work</span>
                <i />
                <i />
                <i />
                <i />
              </section>
              <section className="ob-bd-work-detail">
                <span className="ob-bd-section-label">Current focus</span>
                <b />
                <i />
                <i />
                <i />
              </section>
            </div>
          </div>
        </div>
      </div>
      <div className="ob-backdrop-scrim" />
    </div>
  );
}
