import type { ReactNode } from 'react';

export type V1SecondaryNavItem<T extends string = string> = {
  id: T;
  label: string;
  icon: ReactNode;
  badge?: string | number | null;
  statusDot?: 'ready' | 'attention' | 'neutral' | null;
};

export type V1SecondaryNavGroup<T extends string = string> = {
  label: string;
  mark?: ReactNode;
  tag?: string;
  items: V1SecondaryNavItem<T>[];
};

export function V1SecondaryNavLayout<T extends string = string>({
  railTitle,
  railHeader,
  railAriaLabel,
  groups,
  activeId,
  onSelect,
  headerTitle,
  headerScope,
  headerDescription,
  headerActions,
  wide = false,
  hideRail = false,
  children,
}: {
  railTitle: string;
  railHeader?: ReactNode;
  railAriaLabel: string;
  groups: V1SecondaryNavGroup<T>[];
  activeId: T;
  onSelect: (id: T) => void;
  headerTitle: string;
  headerScope?: ReactNode;
  headerDescription?: ReactNode;
  headerActions?: ReactNode;
  wide?: boolean;
  hideRail?: boolean;
  children: ReactNode;
}) {
  return (
    <div className="arcops-v1-subnav-shell">
      {!hideRail && (
        <aside className="arcops-v1-subnav-rail" aria-label={railAriaLabel}>
          <div className="arcops-v1-subnav-head">{railHeader ?? <h2>{railTitle}</h2>}</div>

          <nav className="arcops-v1-subnav-body" aria-label={railAriaLabel}>
            {groups.map((group) => (
              <section key={group.label} className="arcops-v1-subnav-group">
                <div className="arcops-v1-subnav-group-head">
                  {group.mark && (
                    <span className="arcops-v1-subnav-group-mark" aria-hidden="true">
                      {group.mark}
                    </span>
                  )}
                  <span className="arcops-v1-subnav-group-label">{group.label}</span>
                  {group.tag && <span className="arcops-v1-subnav-group-tag">{group.tag}</span>}
                </div>
                <ul className="arcops-v1-subnav-list">
                  {group.items.map((item) => {
                    const isActive = item.id === activeId;
                    return (
                      <li key={item.id}>
                        <button
                          type="button"
                          className="arcops-v1-subnav-item"
                          data-active={isActive ? 'true' : undefined}
                          aria-current={isActive ? 'page' : undefined}
                          onClick={() => onSelect(item.id)}
                        >
                          <span className="arcops-v1-subnav-icon" aria-hidden="true">
                            {item.icon}
                          </span>
                          <span className="arcops-v1-subnav-label">{item.label}</span>
                          {item.badge !== undefined && item.badge !== null && (
                            <span className="arcops-v1-subnav-badge">{item.badge}</span>
                          )}
                          {item.statusDot && (
                            <i
                              className="arcops-v1-subnav-dot"
                              data-status={item.statusDot}
                              aria-hidden="true"
                            />
                          )}
                        </button>
                      </li>
                    );
                  })}
                </ul>
              </section>
            ))}
          </nav>
        </aside>
      )}

      <div className="arcops-v1-subnav-main">
        <div className="arcops-v1-surface-scroll">
          <div
            className={
              wide
                ? 'arcops-v1-surface-container arcops-v1-surface-container-wide'
                : 'arcops-v1-surface-container'
            }
          >
            {/* Multica-style Page Header INSIDE the centered content column */}
            <header className="arcops-v1-page-head">
              <div className="arcops-v1-page-head-main">
                <div className="arcops-v1-page-head-title-row">
                  <h1>{headerTitle}</h1>
                  {headerScope && <span className="arcops-v1-page-scope-pill">{headerScope}</span>}
                </div>
                {headerDescription && (
                  <p className="arcops-v1-page-head-desc">{headerDescription}</p>
                )}
              </div>
              {headerActions && <div className="arcops-v1-page-head-actions">{headerActions}</div>}
            </header>

            {children}
          </div>
        </div>
      </div>
    </div>
  );
}
