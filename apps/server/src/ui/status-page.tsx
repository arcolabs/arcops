import { Link, useRouterState, type ErrorComponentProps } from '@tanstack/react-router';
import { useEffect } from 'react';

import { MarketingFooter } from '@/ui/marketing/footer';
import { MarketingHeader } from '@/ui/marketing/header';
import { isStaleChunkError, reloadOnceAfterStaleChunk } from '@/ui/stale-chunk-reload';
import { useSession, useWorkspace } from '@/ui/use-session';
import { workspacePath } from '@/ui/workspace-route';
import '@/ui/app.css';
import '@/ui/marketing/marketing.css';
import '@/ui/status-page.css';

type StatusPageProps = {
  code: '404' | '500';
  title: string;
  description: string;
  onRetry?: () => void;
};

function StatusPage({ code, title, description, onRetry }: StatusPageProps) {
  const pathname = useRouterState({ select: (state) => state.location.pathname });
  const { status } = useSession({ optional: true });
  const workspace = useWorkspace(status === 'authed');
  const urlSlugMatch = pathname.match(/^\/w\/([^/?#]+)/)?.[1];
  const activeSlug =
    workspace.status === 'ready'
      ? workspace.workspace.slug
      : urlSlugMatch
        ? decodeURIComponent(urlSlugMatch)
        : null;
  const homeDestination = activeSlug ? workspacePath(activeSlug, '/overview') : '/';
  const homeLabel = activeSlug ? 'Back to workspace' : 'Back to home';

  return (
    <div className="mkt-page status-page">
      <MarketingHeader />

      <main className="status-main">
        <span className="status-code-pill" aria-hidden="true">
          Error {code}
        </span>
        <p className="status-code" aria-hidden="true">
          {code}
        </p>
        <h1>{title}</h1>
        <p className="status-description">{description}</p>
        <div className="status-actions">
          {onRetry ? (
            <button type="button" className="status-action is-primary" onClick={onRetry}>
              Try again
            </button>
          ) : (
            <Link to={homeDestination} className="status-action is-primary">
              {homeLabel}
            </Link>
          )}
          {onRetry ? (
            <Link to={homeDestination} className="status-action is-secondary">
              {homeLabel}
            </Link>
          ) : (
            <button
              type="button"
              className="status-action is-secondary"
              onClick={() => window.history.back()}
            >
              Go back
            </button>
          )}
        </div>
      </main>

      <MarketingFooter />
    </div>
  );
}

export function GlobalNotFoundPage() {
  return (
    <StatusPage
      code="404"
      title="This page does not exist."
      description="The address may be incorrect, or the page may have moved."
    />
  );
}

export function GlobalErrorPage({ error, reset }: ErrorComponentProps) {
  useEffect(() => {
    // A stale tab across a deploy cannot recover via reset(): React.lazy
    // caches the rejected import, so retrying renders the same error again.
    // A full reload fetches HTML that references the current build's hashes.
    if (isStaleChunkError(error)) reloadOnceAfterStaleChunk();
  }, [error]);
  return (
    <StatusPage
      code="500"
      title="Something went wrong."
      description="Arcops could not load this page. Try again, or contact support if the problem continues."
      onRetry={reset}
    />
  );
}
