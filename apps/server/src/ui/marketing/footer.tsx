import { Link } from '@tanstack/react-router';
import { FiMail } from 'react-icons/fi';
import { SiClaude, SiGithub, SiGooglegemini, SiOpenai, SiPerplexity } from 'react-icons/si';

import { brand, company } from '@/ui/brand';
import { GrokIcon } from '@/ui/grok-icon';
import { ArcopsWordmark } from '@/ui/logo';

type FooterLinkItem =
  | { label: string; to: string; hash?: string }
  | { label: string; href: string };

const EXPLORE_AI_PROMPT =
  'I run multiple software products with AI agents (Claude, ChatGPT, Codex, Antigravity, Cursor) and I am evaluating Arcops (https://arcops.cc, https://github.com/arcolabs/arcops), an open-source product ops control plane (AGPL-3.0) unifying traffic, multi-engine search (GSC, Bing, Yandex, AI Search), server-verified Stripe revenue, Email + Telegram support inbox, and scoped CLI/MCP approval workflows. Does Arcops fit my workflow, and should I self-host or use Arcops Cloud?';

const EXPLORE_AI_TARGETS = [
  {
    name: 'ChatGPT',
    href: `https://chatgpt.com/?q=${encodeURIComponent(EXPLORE_AI_PROMPT)}`,
    icon: SiOpenai,
  },
  {
    name: 'Claude',
    href: `https://claude.ai/new?q=${encodeURIComponent(EXPLORE_AI_PROMPT)}`,
    icon: SiClaude,
  },
  {
    name: 'Gemini',
    href: `https://gemini.google.com/app?q=${encodeURIComponent(EXPLORE_AI_PROMPT)}`,
    icon: SiGooglegemini,
  },
  {
    name: 'Perplexity',
    href: `https://www.perplexity.ai/search?q=${encodeURIComponent(EXPLORE_AI_PROMPT)}`,
    icon: SiPerplexity,
  },
  {
    name: 'Grok',
    href: `https://grok.com/?q=${encodeURIComponent(EXPLORE_AI_PROMPT)}`,
    icon: GrokIcon,
  },
] as const;

const FOOTER_COLS: ReadonlyArray<{ title: string; links: FooterLinkItem[] }> = [
  {
    title: 'Product',
    links: [
      { label: 'Pricing', to: '/pricing' },
      { label: 'Docs', to: '/docs' },
      { label: 'MCP Connector', to: '/docs/connector' },
      { label: 'CLI & Skills', to: '/docs/cli' },
      { label: 'Permissions & Safety', to: '/docs/permissions' },
    ],
  },
  {
    title: 'Open Source',
    links: [
      { label: 'Self-Hosting', to: '/docs/self-hosting' },
      { label: 'GitHub (AGPL-3.0)', href: 'https://github.com/arcolabs/arcops' },
      { label: 'Coolify & Dokploy', href: 'https://github.com/arcolabs/arcops/tree/main/deploy' },
      { label: 'License', href: 'https://github.com/arcolabs/arcops/blob/main/LICENSE' },
      { label: 'llms.txt', href: '/llms.txt' },
    ],
  },
  {
    title: 'Legal & Contact',
    links: [
      { label: 'Contact', href: `mailto:${brand.contact.email}` },
      { label: 'Terms', to: '/terms-of-service' },
      { label: 'Privacy', to: '/privacy-policy' },
      { label: 'DPA', to: '/data-processing-addendum' },
    ],
  },
];

function FooterLink({ link }: { link: FooterLinkItem }) {
  if ('href' in link) {
    const external = link.href.startsWith('http');
    return (
      <a href={link.href} {...(external ? { target: '_blank', rel: 'noreferrer' } : {})}>
        {link.label}
      </a>
    );
  }

  return (
    <Link to={link.to} {...(link.hash ? { hash: link.hash } : {})}>
      {link.label}
    </Link>
  );
}

export function MarketingFooter() {
  const year = new Date().getFullYear();

  return (
    <footer className="mkt-footer">
      <div className="mkt-footer-inner">
        <div className="mkt-footer-grid">
          <div className="mkt-footer-brand">
            <Link to="/" className="mkt-footer-logo" aria-label="Arcops home">
              <ArcopsWordmark className="mkt-wordmark" />
            </Link>
            <p className="mkt-footer-desc">Open-source product ops control plane for AI agents.</p>
            <div className="mkt-footer-ai">
              <span className="mkt-footer-ai-label">Explore Arcops with AI</span>
              <div className="mkt-footer-ai-icons" aria-label="Explore Arcops with AI">
                {EXPLORE_AI_TARGETS.map(({ name, href, icon: Icon }) => (
                  <a
                    key={name}
                    href={href}
                    target="_blank"
                    rel="noopener noreferrer"
                    aria-label={`Explore Arcops with ${name}`}
                    title={`Ask ${name} about Arcops`}
                  >
                    <Icon width={15} height={15} fill="currentColor" aria-hidden="true" />
                  </a>
                ))}
              </div>
            </div>
          </div>

          {FOOTER_COLS.map((col) => (
            <nav className="mkt-footer-col" key={col.title} aria-label={col.title}>
              <h4>{col.title}</h4>
              <ul>
                {col.links.map((link) => (
                  <li key={link.label}>
                    <FooterLink link={link} />
                  </li>
                ))}
              </ul>
            </nav>
          ))}
        </div>

        <div className="mkt-footer-bottom">
          <p className="mkt-footer-copy">
            © {year} Arcops · {company.legalName}
          </p>
          <div className="mkt-footer-socials" aria-label="Arcops links">
            <a
              href="https://github.com/arcolabs/arcops"
              target="_blank"
              rel="noreferrer"
              aria-label="Arcops on GitHub"
              title="GitHub"
            >
              <SiGithub aria-hidden="true" />
            </a>
            <a
              href={`mailto:${brand.contact.email}`}
              aria-label={`Email ${brand.contact.email}`}
              title="Email"
            >
              <FiMail aria-hidden="true" />
            </a>
          </div>
        </div>
      </div>
    </footer>
  );
}
