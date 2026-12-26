import { createFileRoute } from '@tanstack/react-router';

import { brand } from '@/ui/brand';
import { ClosingSection } from '@/ui/marketing/closing-section';
import { MarketingHeader } from '@/ui/marketing/header';
import { McpHub } from '@/ui/marketing/mcp-hub';
import '@/ui/app.css';
import '@/ui/marketing/marketing.css';
import '@/ui/marketing/mcp-hub.css';

const title = 'MCP & AI Agents Hub';
const description =
  'Connect Claude, ChatGPT, Codex, Google Antigravity, and Cursor to Arcops over OAuth 2.1 MCP, CLI, and Agent Skills with 10 curated tools and 1-tap human approval.';

export const Route = createFileRoute('/mcp')({
  head: () => ({
    meta: [
      { title: `${title} | ${brand.name}` },
      { name: 'description', content: description },
      { property: 'og:title', content: `${title} | ${brand.name}` },
      { property: 'og:description', content: description },
      { property: 'og:url', content: `${brand.url}/mcp` },
      { property: 'og:image', content: brand.ogImage },
      { name: 'twitter:card', content: 'summary_large_image' },
      { name: 'twitter:title', content: `${title} | ${brand.name}` },
      { name: 'twitter:description', content: description },
      { name: 'twitter:image', content: brand.ogImage },
    ],
    links: [{ rel: 'canonical', href: `${brand.url}/mcp` }],
  }),
  component: McpHubRoute,
});

function McpHubRoute() {
  return (
    <div className="mkt-page mcp-page">
      <MarketingHeader />
      <McpHub />
      <ClosingSection initiallyVisible />
    </div>
  );
}
