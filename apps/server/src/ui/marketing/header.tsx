import { Link } from '@tanstack/react-router';
import { useEffect, useRef, useState } from 'react';

import { LoginModal } from '@/routes/login';
import { ArcopsWordmark } from '@/ui/logo';

import { GitHubMark } from './github-mark';
import { MarketingCtaLink } from './marketing-cta-link';

/* One navigation list for every marketing surface. */
export function Logo() {
  return <ArcopsWordmark className="mkt-wordmark" />;
}

type MarketingHeaderVariant = 'sticky' | 'home' | 'home-sticky';

export function MarketingHeader({
  visible = true,
  variant = 'sticky',
}: {
  visible?: boolean;
  variant?: MarketingHeaderVariant;
}) {
  const isStickyHome = variant === 'home-sticky';
  const [loginModalState, setLoginModalState] = useState<{
    open: boolean;
    returnTo?: string;
    email?: string;
  }>({ open: false });

  useEffect(() => {
    if (isStickyHome) return;

    const handleOpenLogin = (event: Event) => {
      if (window.location.pathname === '/login') return;
      event.preventDefault();
      const custom = event as CustomEvent<{ returnTo?: string; email?: string }>;
      setLoginModalState({
        open: true,
        returnTo: custom.detail?.returnTo,
        email: custom.detail?.email,
      });
    };

    const handleDocumentClick = (event: MouseEvent) => {
      if (
        event.defaultPrevented ||
        event.button !== 0 ||
        event.metaKey ||
        event.ctrlKey ||
        event.shiftKey ||
        event.altKey ||
        window.location.pathname === '/login'
      ) {
        return;
      }
      const target = event.target as HTMLElement | null;
      const anchor = target?.closest('a[href]') as HTMLAnchorElement | null;
      if (!anchor) return;
      try {
        const url = new URL(anchor.href, window.location.origin);
        if (url.origin !== window.location.origin || url.pathname !== '/login') return;
        event.preventDefault();
        event.stopPropagation();
        setLoginModalState({
          open: true,
          returnTo: url.searchParams.get('returnTo') ?? undefined,
          email: url.searchParams.get('email') ?? undefined,
        });
      } catch {
        // Ignore malformed URLs.
      }
    };

    window.addEventListener('arcops:open-login', handleOpenLogin);
    document.addEventListener('click', handleDocumentClick, true);
    return () => {
      window.removeEventListener('arcops:open-login', handleOpenLogin);
      document.removeEventListener('click', handleDocumentClick, true);
    };
  }, [isStickyHome]);

  return (
    <>
      <header
        className={`mkt-header${variant === 'sticky' ? ' mkt-sticky-header' : ''}${isStickyHome ? ` mkt-home-sticky-header${visible ? ' is-visible' : ''}` : ''}`}
        {...(isStickyHome ? { 'aria-hidden': !visible, inert: !visible } : {})}
      >
        <div className="mkt-header-inner">
          <Link to="/" className="mkt-logo" aria-label="Arcops home">
            <Logo />
          </Link>
          <nav className="mkt-header-nav" aria-label="Primary">
            <Link to="/" hash="how-it-works" className="mkt-nav-link">
              <span>Features</span>
            </Link>
            <Link to={'/mcp' as '/'} className="mkt-nav-link">
              <span>MCP &amp; Agents</span>
            </Link>
            <Link to="/pricing" className="mkt-nav-link">
              <span>Pricing</span>
            </Link>
            <Link to="/docs" className="mkt-nav-link">
              <span>Docs</span>
            </Link>
          </nav>
          <div className="mkt-header-actions">
            <a
              href="https://github.com/arcolabs/arcops"
              target="_blank"
              rel="noreferrer"
              className="mkt-header-icon-link"
              aria-label="Arcops on GitHub"
              title="GitHub"
            >
              <GitHubMark size={18} />
            </a>
            <MarketingCtaLink
              className="mkt-btn mkt-btn-primary mkt-btn-sm mkt-header-action mkt-start-btn"
              loggedInLabel="Open workspace"
              loggedOutLabel="Get started"
            />
          </div>
        </div>
      </header>
      {!isStickyHome && (
        <LoginModal
          open={loginModalState.open}
          returnTo={loginModalState.returnTo}
          initialEmail={loginModalState.email}
          onClose={() => setLoginModalState({ open: false })}
        />
      )}
    </>
  );
}

export function HomeStickyHeader() {
  const markerRef = useRef<HTMLDivElement>(null);
  const [visible, setVisible] = useState(false);

  useEffect(() => {
    const marker = markerRef.current;
    if (!marker) return;

    const observer = new IntersectionObserver(([entry]) => {
      setVisible(!entry.isIntersecting && entry.boundingClientRect.top < 0);
    });

    observer.observe(marker);
    return () => observer.disconnect();
  }, []);

  return (
    <>
      <div ref={markerRef} className="mkt-home-sticky-marker" aria-hidden="true" />
      <MarketingHeader variant="home-sticky" visible={visible} />
    </>
  );
}
