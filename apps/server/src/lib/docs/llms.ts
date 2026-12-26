import { brand } from '@/ui/brand';

import { DOCS_PAGES, DOCS_SIDEBAR_SECTIONS, getDocPage } from './pages';

export function buildLlmsTxt(origin = brand.url): string {
  const base = origin.replace(/\/+$/, '');
  const lines: string[] = [
    '# Arcops',
    '',
    '> Open-source operations control plane for agent-native teams. Unifies first-party analytics, multi-engine search health (GSC, Bing, Yandex, AI Search), server-verified Stripe revenue attribution, and Email + Telegram support behind deterministic safety and human approval guardrails.',
    '',
    '## Agent Guidance',
    '',
    '- Prefer raw Markdown endpoints (`/docs/<slug>.md` or `/llms-full.txt`) when reading documentation programmatically.',
    '- Use `https://arcops.cc/api/mcp/connector` for OAuth 2.1 AI clients (Claude, ChatGPT, Codex, Google Antigravity, Cursor).',
    '- Use `https://arcops.cc/api/mcp` with `Authorization: Bearer <api-key>` for local CLI or static API-key MCP clients.',
    '- Run read-only discovery commands first (`arcops auth status`, `arcops site ls`, `arcops integration ls`) and never execute writes without explicit human approval.',
    '- Never treat browser events as billing truth; revenue attribution comes from server-verified Stripe webhooks and API reconciliation.',
    '- External OAuth connector tokens never receive outbound send permission; support replies are always saved as drafts for human approval.',
    '',
    '## Full Documentation Bundle',
    '',
    `- [Complete Docs Markdown](${base}/llms-full.txt): All Arcops documentation pages concatenated into a single Markdown document.`,
    `- [Agent Install Bootstrap](${base}/agent-install.txt): Plain-text CLI, Skill, and Support Daemon installation instructions.`,
    '',
  ];

  for (const section of DOCS_SIDEBAR_SECTIONS) {
    lines.push(`## ${section.title}`, '');
    for (const page of section.items) {
      lines.push(`- [${page.title}](${base}${page.mdPath}): ${page.description}`);
    }
    lines.push('');
  }

  lines.push(
    '## Optional',
    '',
    `- [Pricing & Self-Hosting Comparison](${base}/pricing): Self-Hosted (AGPL-3.0) and Arcops Cloud tiers.`,
    `- [Privacy Policy](${base}/privacy-policy): Data handling, telemetry, and retention policies.`,
    `- [Terms of Service](${base}/terms-of-service): Service terms for Arcops Cloud.`,
    `- [Data Processing Addendum](${base}/data-processing-addendum): GDPR and data processing terms.`,
    `- [GitHub Repository](https://github.com/arcolabs/arcops): Source code, Docker Compose, Coolify, and Dokploy templates.`,
    '',
  );

  return lines.join('\n');
}

export function buildLlmsFullTxt(origin = brand.url): string {
  const base = origin.replace(/\/+$/, '');
  const header = [
    '# Arcops Complete Documentation',
    '',
    `Source index: ${base}/llms.txt`,
    `Canonical site: ${base}/docs`,
    '',
    '---',
    '',
  ].join('\n');

  const body = DOCS_PAGES.map((page) => {
    const meta = [
      `<!-- Page: ${page.title} | URL: ${base}${page.path} | Markdown: ${base}${page.mdPath} -->`,
      '',
      page.markdown.trim(),
    ].join('\n');
    return meta;
  }).join('\n\n---\n\n');

  return `${header}${body}\n`;
}

export function getDocMarkdownBySlug(rawSlug: string): string | null {
  const cleaned = rawSlug.replace(/\.md$/i, '').trim().toLowerCase();
  const page = getDocPage(cleaned);
  if (!page) return null;
  return `${page.markdown.trim()}\n`;
}
