import { ArrowLeftIcon } from '@phosphor-icons/react';
import { Link } from '@tanstack/react-router';

export function DocsNotFoundPage() {
  return (
    <main className="docs-main">
      <div className="docs-article-column">
        <div className="docs-not-found">
          <p className="docs-not-found-code">404</p>
          <h1 className="docs-not-found-title">Documentation page not found</h1>
          <p className="docs-not-found-desc">
            The page you requested does not exist in the Arcops documentation index. Use the sidebar
            or press ⌘K to search across all guides.
          </p>
          <Link to="/docs" className="docs-not-found-link">
            <ArrowLeftIcon size={14} aria-hidden="true" />
            <span>Back to Quickstart</span>
          </Link>
        </div>
      </div>
    </main>
  );
}
