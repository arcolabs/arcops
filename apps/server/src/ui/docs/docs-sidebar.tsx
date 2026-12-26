import { Link, useRouterState } from '@tanstack/react-router';

import { DOCS_SIDEBAR_SECTIONS } from '@/lib/docs';

function normalizePath(pathname: string): string {
  if (pathname.length > 1 && pathname.endsWith('/')) {
    return pathname.slice(0, -1);
  }
  return pathname;
}

export function DocsSidebar({ onNavigate }: { onNavigate?: () => void }) {
  const pathname = useRouterState({
    select: (state) => normalizePath(state.location.pathname),
  });

  return (
    <nav className="docs-sidebar-nav" aria-label="Documentation">
      {DOCS_SIDEBAR_SECTIONS.map((section) => (
        <div key={section.id} className="docs-sidebar-group">
          <p className="docs-sidebar-group-title">{section.title}</p>
          <ul className="docs-sidebar-list">
            {section.items.map((item) => {
              const isActive = pathname === item.path;
              return (
                <li key={item.slug}>
                  <Link
                    to={item.path as '/docs'}
                    onClick={onNavigate}
                    aria-current={isActive ? 'page' : undefined}
                    className={`docs-sidebar-link${isActive ? ' is-active' : ''}`}
                  >
                    {item.navLabel}
                  </Link>
                </li>
              );
            })}
          </ul>
        </div>
      ))}
    </nav>
  );
}
