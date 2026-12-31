import { createFileRoute, Link } from '@tanstack/react-router';

import { getDocPage } from '@/lib/docs';
import { brand } from '@/ui/brand';
import { DocsArticleShell } from '@/ui/docs/docs-article';
import { resolveRuntimeOrigin } from '@/ui/runtime-origin';

const DESCRIPTION =
  'Connect Arcops to Claude, ChatGPT, Codex, Antigravity, or Cursor using OAuth 2.1 to inspect traffic, multi-engine search health, verified Stripe revenue, and customer support drafts.';

export const Route = createFileRoute('/docs/connector')({
  loader: () => ({ origin: resolveRuntimeOrigin() }),
  head: () => ({
    meta: [
      { title: 'Arcops MCP Connector Documentation | Arcops' },
      { name: 'description', content: DESCRIPTION },
    ],
    links: [{ rel: 'canonical', href: `${brand.url}/docs/connector` }],
  }),
  component: ConnectorDocsPage,
});

function ConnectorDocsPage() {
  const { origin } = Route.useLoaderData();
  const connectorOrigin = origin || resolveRuntimeOrigin();
  const connectorUrl = `${connectorOrigin}/api/mcp/connector`;
  const connectorPage = getDocPage('connector', connectorOrigin)!;

  return (
    <DocsArticleShell page={connectorPage}>
      <div className="docs-endpoint-bar">
        <div>
          <span className="docs-endpoint-label">Endpoint</span>
          <code>{connectorUrl}</code>
        </div>
      </div>

      <h2 id="what-the-connector-does">
        1. What the connector does
        <a
          href="#what-the-connector-does"
          className="docs-heading-anchor"
          aria-label="Link to 1. What the connector does"
        >
          #
        </a>
      </h2>
      <p>
        The Arcops MCP connector gives your AI client fourteen zero-destructive scoped operational
        tools for the workspace you authorize. Every request is isolated to your authorized
        organization and product boundaries.
      </p>
      <ul>
        <li>
          <strong>Get Portfolio Ops Pulse</strong> (<code>get_ops_pulse</code>): portfolio health
          snapshot across your products, including traffic, revenue summaries, search signals, and
          pending support drafts.
        </li>
        <li>
          <strong>Get Product Traffic and Revenue</strong> (<code>get_product_metrics</code>):
          visitor, pageview, and server-verified Stripe revenue metrics for a product over a
          requested time window.
        </li>
        <li>
          <strong>Get Multi-Engine Search Health</strong> (<code>get_search_health</code>): Google
          Search Console, Bing Webmaster, cached Yandex Webmaster snapshots, technical SEO audits,
          AI Search / GEO citation gaps, and organic opportunity signals for a product.
        </li>
        <li>
          <strong>Get Growth Attribution and Funnels</strong> (<code>get_growth_attribution</code>):
          UTM campaign performance, conversion funnel progress, and first-touch attribution health
          diagnostics over a selected lookback window.
        </li>
        <li>
          <strong>Get Product Context and Rules</strong> (<code>get_product_context</code>): saved
          product profile, context notes, and learned operational rules.
        </li>
        <li>
          <strong>List Support Inbox Threads</strong> (<code>list_support_threads</code>): list
          email and Telegram support conversations filtered by product, channel, status, or search
          query.
        </li>
        <li>
          <strong>Get Support Thread and Customer 360</strong> (<code>get_support_thread</code>):
          inspect full messages in a support thread with an optional customer dossier.
        </li>
        <li>
          <strong>Draft Support Reply for Approval</strong> (<code>draft_support_reply</code>): run
          outbound safety checks and save a support reply draft to the human approval queue. This
          tool never sends an email or Telegram message directly.
        </li>
        <li>
          <strong>Draft Social Post for Approval</strong> (<code>draft_social_post</code>): run
          public outbound safety checks and save an X or YouTube draft for human review. This tool
          never publishes directly.
        </li>
        <li>
          <strong>List Authority Placements</strong> (<code>list_authority_placements</code>): read
          directory, article, and registry placement records for a product.
        </li>
        <li>
          <strong>Check Integration Health</strong> (<code>check_integration_health</code>): verify
          connectivity and sync status for email, Search Console, Bing, and Stripe integrations.
        </li>
        <li>
          <strong>Manage Product Ops Issues</strong> (<code>manage_ops_issues</code>): list open
          operational issues across the workspace or log a new operational issue for a product.
        </li>
        <li>
          <strong>Manage Product Setup and Share Links</strong> (<code>manage_product_setup</code>):
          retrieve tracking snippets, list or create read-only report share links, or register a new
          product in the workspace.
        </li>
        <li>
          <strong>Manage Product Memory Rules</strong> (<code>site_memory_rules</code>): list or add
          durable operational preference rules for a product. Remove rules from the Arcops
          dashboard.
        </li>
      </ul>

      <h2 id="how-to-connect">
        2. How to connect
        <a
          href="#how-to-connect"
          className="docs-heading-anchor"
          aria-label="Link to 2. How to connect"
        >
          #
        </a>
      </h2>
      <p>
        The connector uses OAuth 2.1 with Dynamic Client Registration (DCR), mandatory PKCE S256,
        and refresh token rotation. Your AI client never sees your Arcops sign-in credentials, and
        you can disconnect it at any time.
      </p>
      <ul>
        <li>
          <strong>Claude</strong>: open Connectors or Plugins, add a custom connector pointing to{' '}
          <code>{connectorUrl}</code>, sign in to Arcops, select your workspace, and choose Allow.
        </li>
        <li>
          <strong>ChatGPT and Codex</strong>: open the plugin directory, connect Arcops, sign in to
          your Arcops account, select your workspace, and choose Allow.
        </li>
        <li>
          <strong>Google Antigravity</strong>: install the Arcops plugin or configure{' '}
          <code>{connectorUrl}</code>, complete OAuth sign-in in the browser window, and choose
          Allow.
        </li>
        <li>
          <strong>Cursor</strong>: add the Arcops MCP plugin pointing to <code>{connectorUrl}</code>
          , sign in to Arcops, and approve the callback to Cursor.
        </li>
      </ul>

      <h2 id="oauth-scopes-and-safety-boundaries">
        3. OAuth scopes and safety boundaries
        <a
          href="#oauth-scopes-and-safety-boundaries"
          className="docs-heading-anchor"
          aria-label="Link to 3. OAuth scopes and safety boundaries"
        >
          #
        </a>
      </h2>
      <ul>
        <li>
          <code>arcops:read</code>: read traffic, search health, GEO citation gaps, growth
          attribution and funnels, verified Stripe revenue summaries, product context, integration
          status, authority placements, operational issues, tracking snippets, and support threads
          in the authorized workspace.
        </li>
        <li>
          <code>arcops:write</code>: create support reply drafts and social post drafts in the
          approval queue, log operational issues, and add product memory rules (workspace owner or
          admin only). Destructive deletion is never exposed over OAuth.
        </li>
        <li>
          <code>arcops:manage</code>: register new products and list or create read-only report
          share links (workspace owner or admin only; requires explicit consent).
        </li>
        <li>
          <code>openid</code>, <code>email</code>, <code>profile</code>: OpenID Connect identity
          claims so the client can display which Arcops account is connected and apply workspace
          sign-in policies.
        </li>
      </ul>
      <p>
        External MCP OAuth tokens never receive outbound send or social publish permission. Customer
        replies and social drafts created by an AI client are screened for outbound safety and saved
        as drafts waiting for human review in Arcops.
      </p>

      <h2 id="data-sent-and-returned">
        4. Data sent and returned
        <a
          href="#data-sent-and-returned"
          className="docs-heading-anchor"
          aria-label="Link to 4. Data sent and returned"
        >
          #
        </a>
      </h2>
      <p>
        <strong>What your AI client sends to Arcops:</strong> each tool call sends only the
        structured arguments for that tool (such as a product identifier, date period, thread
        identifier, search filter, draft text, or memory rule text) together with the OAuth 2.1
        Bearer access token issued when you approved the connection. Arcops does not receive your
        local files, unrelated conversations, or client memory.
      </p>
      <p>
        <strong>What Arcops returns:</strong> structured operational metrics, search signals,
        integration diagnostics, support threads, draft confirmation metadata, or memory rules
        scoped strictly to the workspace you selected during consent. When OpenID Connect scopes are
        requested during sign-in, Arcops also returns your account identifier, email address,
        verification status, and display name.
      </p>
      <p>
        Review our <Link to="/privacy-policy">Privacy Policy</Link>,{' '}
        <Link to="/terms-of-service">Terms of Service</Link>, and{' '}
        <Link to="/data-processing-addendum">Data Processing Addendum</Link> for full details on
        data handling and retention.
      </p>

      <h2 id="example-prompts">
        5. Example prompts
        <a
          href="#example-prompts"
          className="docs-heading-anchor"
          aria-label="Link to 5. Example prompts"
        >
          #
        </a>
      </h2>
      <ul>
        <li>Show me the portfolio ops pulse across all products.</li>
        <li>
          Check 30-day traffic, Stripe revenue, and growth attribution funnels for product 12.
        </li>
        <li>List unread support threads and draft a reply for thread 48.</li>
        <li>Check Search Console, Bing, Yandex, and AI Search citation gaps for product 12.</li>
        <li>List open ops issues or create a read-only share link for product 12.</li>
      </ul>

      <h2 id="troubleshooting">
        6. Troubleshooting
        <a
          href="#troubleshooting"
          className="docs-heading-anchor"
          aria-label="Link to 6. Troubleshooting"
        >
          #
        </a>
      </h2>
      <ul>
        <li>
          <strong>Sign-in prompts again or returns unauthorized:</strong> reconnect the connector
          and complete the Arcops sign-in and workspace approval step.
        </li>
        <li>
          <strong>Product not found:</strong> verify that the product belongs to the workspace you
          selected on the consent screen.
        </li>
        <li>
          <strong>Draft blocked by safety checks:</strong> review the returned safety flags, adjust
          the draft text to remove prohibited content, and resubmit.
        </li>
      </ul>

      <h2 id="support">
        7. Support
        <a href="#support" className="docs-heading-anchor" aria-label="Link to 7. Support">
          #
        </a>
      </h2>
      <p>
        For connector help, security reports, or access revocation requests, email{' '}
        <a href={`mailto:${brand.contact.email}`}>{brand.contact.email}</a>.
      </p>
    </DocsArticleShell>
  );
}
