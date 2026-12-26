import { useRouterState } from '@tanstack/react-router';
import { type ReactNode, useEffect, useState } from 'react';

import { DocsFooter } from './docs-footer';
import { DocsHeader } from './docs-header';
import { DocsSidebar } from './docs-sidebar';

export function DocsLayout({ children }: { children: ReactNode }) {
  const pathname = useRouterState({ select: (state) => state.location.pathname });
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);

  useEffect(() => {
    setMobileMenuOpen(false);
  }, [pathname]);

  return (
    <div className="docs-shell">
      <DocsHeader
        mobileMenuOpen={mobileMenuOpen}
        onToggleMobileMenu={() => setMobileMenuOpen((open) => !open)}
      />

      <div className="docs-body">
        <aside className={`docs-sidebar-rail${mobileMenuOpen ? ' is-open' : ''}`}>
          <div className="docs-sidebar-sticky">
            <DocsSidebar onNavigate={() => setMobileMenuOpen(false)} />
          </div>
        </aside>

        {children}
      </div>

      <DocsFooter />
    </div>
  );
}
