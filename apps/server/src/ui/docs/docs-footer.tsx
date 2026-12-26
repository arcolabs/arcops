import { Link } from '@tanstack/react-router';

import { brand, company } from '@/ui/brand';

export function DocsFooter() {
  return (
    <footer className="docs-footer">
      <div className="docs-footer-inner">
        <p className="docs-footer-copy">© 2026 Arcops ({company.legalName})</p>

        <nav className="docs-footer-nav" aria-label="Documentation footer">
          <Link to="/terms-of-service" className="docs-footer-link">
            Terms
          </Link>
          <Link to="/privacy-policy" className="docs-footer-link">
            Privacy
          </Link>
          <a
            href="https://github.com/arcolabs/arcops"
            target="_blank"
            rel="noreferrer"
            className="docs-footer-link"
          >
            GitHub
          </a>
          <a href={`mailto:${brand.contact.email}`} className="docs-footer-link">
            {brand.contact.email}
          </a>
          <a href="/llms.txt" className="docs-footer-link docs-footer-link-mono">
            llms.txt
          </a>
          <a href="/llms-full.txt" className="docs-footer-link docs-footer-link-mono">
            llms-full.txt
          </a>
        </nav>
      </div>
    </footer>
  );
}
