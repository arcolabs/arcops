import { ListIcon, MagnifyingGlassIcon, XIcon } from '@phosphor-icons/react';
import { Link } from '@tanstack/react-router';
import { useEffect, useState } from 'react';

import { ArcopsWordmark } from '@/ui/logo';
import { MarketingCtaLink } from '@/ui/marketing/marketing-cta-link';

import { DocsSearchModal } from './docs-search-modal';

export function DocsHeader({
  mobileMenuOpen,
  onToggleMobileMenu,
}: {
  mobileMenuOpen: boolean;
  onToggleMobileMenu: () => void;
}) {
  const [searchOpen, setSearchOpen] = useState(false);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'k') {
        event.preventDefault();
        setSearchOpen((prev) => !prev);
        return;
      }
      if (event.key === '/' && !searchOpen) {
        const target = event.target as HTMLElement | null;
        const tag = target?.tagName;
        if (
          tag === 'INPUT' ||
          tag === 'TEXTAREA' ||
          tag === 'SELECT' ||
          target?.isContentEditable
        ) {
          return;
        }
        event.preventDefault();
        setSearchOpen(true);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [searchOpen]);

  return (
    <>
      <header className="docs-header">
        <div className="docs-header-inner">
          <div className="docs-header-left">
            <button
              type="button"
              onClick={onToggleMobileMenu}
              aria-label="Toggle documentation menu"
              aria-expanded={mobileMenuOpen}
              className="docs-mobile-menu-btn"
            >
              {mobileMenuOpen ? (
                <XIcon size={17} aria-hidden="true" />
              ) : (
                <ListIcon size={17} aria-hidden="true" />
              )}
            </button>

            <Link to="/" className="docs-brand-link" aria-label="Arcops home">
              <ArcopsWordmark className="docs-wordmark" />
            </Link>

            <Link to="/docs" className="docs-badge">
              Docs
            </Link>
          </div>

          <button type="button" onClick={() => setSearchOpen(true)} className="docs-search-trigger">
            <span className="docs-search-trigger-label">
              <MagnifyingGlassIcon size={14} aria-hidden="true" />
              <span>Search docs...</span>
            </span>
            <kbd className="docs-kbd">⌘K</kbd>
          </button>

          <div className="docs-header-right">
            <button
              type="button"
              onClick={() => setSearchOpen(true)}
              aria-label="Search docs"
              className="docs-search-icon-btn"
            >
              <MagnifyingGlassIcon size={16} aria-hidden="true" />
            </button>

            <nav className="docs-header-nav" aria-label="Documentation links">
              <a
                href="https://github.com/arcolabs/arcops"
                target="_blank"
                rel="noreferrer"
                className="docs-header-link"
              >
                GitHub
              </a>
              <a href="/llms.txt" className="docs-header-link docs-header-link-mono">
                llms.txt
              </a>
              <Link to="/pricing" className="docs-header-link">
                Pricing
              </Link>
            </nav>

            <MarketingCtaLink
              className="docs-header-cta"
              loggedInLabel="Open workspace"
              loggedOutLabel="Sign in"
            />
          </div>
        </div>
      </header>

      <DocsSearchModal open={searchOpen} onClose={() => setSearchOpen(false)} />
    </>
  );
}
