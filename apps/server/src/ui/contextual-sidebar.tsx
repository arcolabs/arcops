import { Link } from '@tanstack/react-router';
import type { Icon as PhosphorIcon } from '@phosphor-icons/react';

export type ContextualSidebarItem = {
  label: string;
  mobileLabel?: string;
  to: string;
  active: boolean;
  Icon: PhosphorIcon;
};

export type ContextualSidebarSection = {
  label?: string;
  items: ContextualSidebarItem[];
};

export function ContextualSidebar({
  title,
  sections,
  mobile = false,
}: {
  title: string;
  sections: ContextualSidebarSection[];
  mobile?: boolean;
}) {
  if (mobile) {
    return (
      <nav className="arcops-contextual-sidebar-mobile" aria-label={`${title} sections`}>
        <span className="visually-hidden">{title}</span>
        <div className="arcops-contextual-sidebar-mobile-list">
          {sections
            .flatMap((section) => section.items)
            .map(({ label, mobileLabel, to, active }) => (
              <Link
                key={to}
                to={to}
                className="arcops-contextual-sidebar-mobile-link"
                data-active={active ? '' : undefined}
                aria-current={active ? 'page' : undefined}
              >
                {mobileLabel ?? label}
              </Link>
            ))}
        </div>
      </nav>
    );
  }

  return (
    <aside className="arcops-contextual-sidebar" aria-label={`${title} sections`}>
      <header className="arcops-contextual-sidebar-header">
        <strong>{title}</strong>
      </header>
      <nav className="arcops-contextual-sidebar-list">
        {sections.map((section, index) => (
          <div
            className="arcops-contextual-sidebar-group"
            key={`${section.label ?? 'contextual-section'}-${index}`}
          >
            {section.label && (
              <span className="arcops-contextual-sidebar-group-label">{section.label}</span>
            )}
            <div className="arcops-contextual-sidebar-group-items">
              {section.items.map(({ label, to, active, Icon }) => (
                <Link
                  key={to}
                  to={to}
                  className="arcops-contextual-sidebar-link"
                  data-active={active ? '' : undefined}
                  aria-current={active ? 'page' : undefined}
                >
                  <Icon aria-hidden="true" />
                  <span>{label}</span>
                </Link>
              ))}
            </div>
          </div>
        ))}
      </nav>
    </aside>
  );
}
