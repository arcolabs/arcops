// src/verbs/registry.ts
//
// C2 / KEH-150 - Verb Registry: the authoritative description of every arcops
// operation. Authored as data, read as code. Three consumers assemble from it:
//   1. CLI command tree + --help (src/verbs/to-cli.ts -> src/dispatch.ts)
//   2. MCP tools/list + tools/call (server repo, build-time)
//   3. `arcops verbs --json` capability discovery (src/commands/verbs.ts)
//
// Design: docs/design/verb-registry.md. Phase 2 (this issue): the registry
// coexists with the legacy hand-written `COMMANDS` catalog in
// src/commands/index.ts. registry-consistency.test.ts asserts the two are
// structurally equivalent so Phase 3 (legacy removal) is a behavior-no-op.
//
// The registry owns names, parameters, scope, idempotency and output-shape
// pointers. It does NOT own presentation (CLI tables / human copy), interactive
// guardrails, or server-side business logic (design §2).

export type ArgType = 'string' | 'number' | 'boolean' | 'enum' | 'string[]';

export type VerbArg = {
  name: string;                 // canonical identifier, snake_case
  cliName?: string;             // kebab-case override, e.g. 'body-file'
  type: ArgType;
  required?: boolean;
  positional?: boolean;         // true => bound by order, not --flag
  repeatable?: boolean;         // true => flag may appear multiple times
  enum?: string[];              // required when type === 'enum'
  cliOnly?: boolean;            // true => CLI-only flag (e.g. --yes); never exposed to MCP
  description: string;          // used in --help and MCP tool description
};

export type HttpMapping = {
  method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  path: string;                 // /api/sites/:siteId/analytics/revenue
  query?: string[];             // arg names serialized to query string
  queryAdapter?: string;        // command function that derives query fields
  body?: string[];              // exact top-level JSON keys after CLI adaptation
  bodyAdapter?: string;         // command function that maps CLI args to body
};

export type VerbScope = 'read' | 'write' | 'send';

export type VerbDef = {
  id: string;                   // stable, namespaced, e.g. 'revenue', 'inbox:reply'
  name: string;                 // human title
  summary: string;              // one-line for CLI help (mirrors legacy CommandDef.summary)
  description?: string;         // longer prose for MCP / SKILL.md
  scope: VerbScope;
  idempotent: boolean;          // C1: drives Idempotency-Key behavior (design §4.3)
  // C1/KEH-116: verb plumbs an `Idempotency-Key` so the server dedupes retries
  // of the same logical write instead of dispatching a second side effect.
  // Send-class and identity writes accept a key; `--idempotency-key` is
  // the CLI override and the client derives a stable default.
  supportsIdempotencyKey?: boolean;
  args: VerbArg[];
  examples: string[];           // >=1 example invocation (without the `arcops ` prefix); mirrors legacy
  local?: boolean;              // true => no HTTP call; handled entirely in CLI
  http?: HttpMapping;           // required unless local === true
  outputShape: string;          // pointer to a TypeScript type name (design §4.2); 'unknown' / 'void' allowed
};

// Invariant enforced by registry-consistency.test.ts (design §4):
//   (local === true && http === undefined) XOR (local !== true && http !== undefined)
// A verb is either remote (has an HTTP mapping) or local (handled by the CLI).

// Flags that are CLI control-plane only: they configure the client (--token /
// --api / --output), gate interactive confirms (--yes), override the derived
// idempotency key (--idempotency-key), or select verbs-output (--json). They
// never become API body/query params and never appear in the MCP input schema.
const CLI_ONLY_ARGS = new Set(['token', 'api', 'output', 'yes', 'idempotency_key', 'json', 'dry_run']);
export function isCliOnlyArg(name: string): boolean {
  return CLI_ONLY_ARGS.has(name);
}

export const VERBS: VerbDef[] = [
  // ── Auth (local: read/write ~/.arcops/credentials.json) ───────────────
  {
    id: 'auth:login',
    name: 'Log in',
    summary: 'Save API token to ~/.arcops/credentials.json',
    scope: 'write',
    idempotent: true,
    local: true,
    args: [
      { name: 'token', type: 'string', required: true, cliOnly: true, description: 'API token (ts_…).' },
      { name: 'api', type: 'string', cliOnly: true, description: 'API base URL override.' },
    ],
    examples: ['auth login --token ts_abc123'],
    outputShape: 'void',
  },
  {
    id: 'auth:status',
    name: 'Auth status',
    summary: 'Show current auth state',
    scope: 'read',
    idempotent: true,
    local: true,
    args: [
      { name: 'output', type: 'string', cliOnly: true, description: 'Output format: text or json.' },
    ],
    examples: ['auth status --output json'],
    outputShape: 'void',
  },
  {
    id: 'auth:logout',
    name: 'Log out',
    summary: 'Clear stored credentials',
    scope: 'write',
    idempotent: true,
    local: true,
    args: [],
    examples: ['auth logout'],
    outputShape: 'void',
  },

  // ── Sites / overview ─────────────────────────────────────────────────
  {
    id: 'site:ls',
    name: 'List sites',
    summary: 'List all sites',
    scope: 'read',
    idempotent: true,
    args: [
      { name: 'output', type: 'string', cliOnly: true, description: 'Output format: text or json.' },
    ],
    examples: ['site ls'],
    http: { method: 'GET', path: '/api/sites' },
    outputShape: 'SitesResponse',
  },
  {
    id: 'overview',
    name: 'Overview analytics',
    summary: 'Show overview analytics',
    scope: 'read',
    idempotent: true,
    args: [
      { name: 'output', type: 'string', cliOnly: true, description: 'Output format: text or json.' },
      { name: 'days', type: 'number', description: 'Trailing window in days.' },
    ],
    examples: ['overview --days 30'],
    http: { method: 'GET', path: '/api/overview', query: ['days'] },
    outputShape: 'OverviewResponse',
  },
  {
    id: 'site:show',
    name: 'Show site',
    summary: 'Show a single site',
    description:
      'Shows a single site (id, domain, integration fields) plus `embed_snippet`: the ' +
      'copy-pasteable first-party tracking tag `<script src="<api>/t.js" data-site="<id>" ' +
      'defer></script>` for the site\'s <head> (KEH-201). The collector script reads ' +
      '`data-site` and POSTs pageviews/events to /api/collect; the snippet src follows the ' +
      'resolved API base (`--api` / ARCOPS_API).',
    scope: 'read',
    idempotent: true,
    args: [
      { name: 'site', type: 'string', required: true, positional: true, description: 'Site id or domain.' },
      { name: 'output', type: 'string', cliOnly: true, description: 'Output format: text or json.' },
    ],
    examples: ['site show acme.com'],
    http: { method: 'GET', path: '/api/sites/:siteId' },
    outputShape: 'unknown',
  },
  {
    id: 'site:profile',
    name: 'Site marketing profile',
    summary: 'Show the site marketing profile',
    scope: 'read',
    idempotent: true,
    args: [
      { name: 'site', type: 'string', required: true, positional: true, description: 'Site id or domain.' },
      { name: 'output', type: 'string', cliOnly: true, description: 'Output format: text or json.' },
    ],
    examples: ['site profile acme.com'],
    http: { method: 'GET', path: '/api/sites/:siteId/profile' },
    outputShape: 'unknown',
  },
  {
    id: 'site:submissions',
    name: 'Directory submissions',
    summary: 'Show directory submission status (with tracked UTM URLs)',
    scope: 'read',
    idempotent: true,
    args: [
      { name: 'site', type: 'string', required: true, positional: true, description: 'Site id or domain.' },
      { name: 'output', type: 'string', cliOnly: true, description: 'Output format: text or json.' },
    ],
    examples: ['site submissions acme.com'],
    http: { method: 'GET', path: '/api/sites/:siteId/submissions' },
    outputShape: 'unknown',
  },
  {
    id: 'site:create',
    name: 'Create site',
    summary: 'Create a site in your org',
    description:
      'Creates a site in the caller\'s organization via the public collection endpoint ' +
      '(POST /api/sites). The server stamps org_id from the request\'s tenant context (never ' +
      'from input), normalizes the domain (strips scheme + trailing slash), and returns the ' +
      'created site (id, domain, name, org_id). A duplicate domain in the same org is refused ' +
      'with 409. --name is an optional display label; when omitted it defaults to the domain, ' +
      'so `arcops site create acme.com` works as a one-arg command. This is step 1 of the ' +
      'product value path ("connect your first site"). The success output includes the ' +
      'site\'s tracking embed tag (`embed_snippet` in JSON, an `embed:` line in text; KEH-201) - ' +
      'paste it into the site\'s <head> to start first-party collection. Note: this only ' +
      'creates the site row; wiring a data source (Stripe key / GSC) is a separate step.',
    scope: 'write',
    idempotent: false,
    args: [
      { name: 'domain', type: 'string', required: true, positional: true, description: 'New site domain (e.g. acme.com).' },
      { name: 'name', type: 'string', description: 'Display name for the site (defaults to the domain).' },
      { name: 'output', type: 'string', cliOnly: true, description: 'Output format: text or json.' },
    ],
    examples: ['site create acme.com', 'site create acme.com --name Acme'],
    http: { method: 'POST', path: '/api/sites', body: ['domain', 'name'] },
    outputShape: 'unknown',
  },
  {
    id: 'site:onboard',
    name: 'Site onboarding checklist',
    summary: 'Show tiered onboarding status and next steps for a site',
    description:
      'Returns a tiered onboarding checklist (core, recommended, optional) for an existing ' +
      'site via GET /api/sites/:siteId/onboarding. Separates agent-automatable actions ' +
      '(tracking embed, Product Fact Sheet, daemon check) from browser-only OAuth or secret ' +
      'entry steps (Cloudflare/Resend Email, Stripe, Google Search Console, Bing, Telegram), ' +
      'providing direct manage_url deep links and step-by-step instructions.',
    scope: 'read',
    idempotent: true,
    args: [
      { name: 'site', type: 'string', required: true, positional: true, description: 'Site id or domain.' },
      { name: 'output', type: 'string', cliOnly: true, description: 'Output format: text or json.' },
    ],
    examples: ['site onboard acme.com', 'site onboard acme.com --output json'],
    http: { method: 'GET', path: '/api/sites/:siteId/onboarding' },
    outputShape: 'SiteOnboardingResponse',
  },
  {
    id: 'site:move',
    name: 'Move site between orgs',
    summary: 'Move a site to another organization (human-admin only)',
    description:
      'Re-homes a site (and its site-level integrations) to another organization via the ' +
      'public site-move endpoint (arcops-server #23 / KEH-161). The server requires an ' +
      'IDENTIFIED HUMAN admin: a ts_ token bridged to a Better Auth user who is owner/admin ' +
      'of BOTH the source and target orgs. Org-scoped BA api-keys are refused with 403 ' +
      'move_requires_human_admin (no personal identity to prove dual-admin) - so this verb ' +
      'uses the normal `arcops auth login` human token, not an org-scoped key. Everything ' +
      'keyed by site_id alone (analytics, Stripe, GSC) follows the site automatically; ' +
      'outbound_events history stays attributed to the emitting org. The response reports ' +
      'retired_site_keys: source-org BA keys constrained to this site that are now inert ' +
      '(org mismatch fails closed) - re-issue them under the target org. Not idempotent: a ' +
      'retry after a successful move 422s (already_in_org) or 404s (cross-org from the ' +
      'source token). Gated by a typed confirm (site domain) unless --yes is passed.',
    scope: 'write',
    idempotent: false,
    args: [
      { name: 'site', type: 'string', required: true, positional: true, description: 'Site id or domain (must be in your org).' },
      { name: 'to_org', cliName: 'to-org', type: 'string', required: true, description: 'Target organization slug or id (you must be owner/admin).' },
      { name: 'yes', type: 'boolean', cliOnly: true, description: 'Skip the typed confirmation.' },
      { name: 'output', type: 'string', cliOnly: true, description: 'Output format: text or json.' },
    ],
    examples: ['site move acme.com --to-org wodex --yes'],
    http: { method: 'POST', path: '/api/sites/:siteId/move', body: ['target_org'] },
    outputShape: 'unknown',
  },
  {
    id: 'directory:ls',
    name: 'List directory catalog',
    summary: 'List the global directory catalog',
    scope: 'read',
    idempotent: true,
    args: [
      { name: 'output', type: 'string', cliOnly: true, description: 'Output format: text or json.' },
    ],
    examples: ['directory ls'],
    http: { method: 'GET', path: '/api/directories' },
    outputShape: 'unknown',
  },

  // ── Analytics ────────────────────────────────────────────────────────
  {
    id: 'revenue',
    name: 'Revenue analytics',
    summary: 'Show revenue analytics',
    scope: 'read',
    idempotent: true,
    args: [
      { name: 'site', type: 'string', required: true, positional: true, description: 'Site id or domain.' },
      { name: 'output', type: 'string', cliOnly: true, description: 'Output format: text or json.' },
      { name: 'days', type: 'number', description: 'Trailing window in days.' },
      { name: 'group_by', cliName: 'group-by', type: 'string', description: 'Aggregation bucket (day/week/month).' },
    ],
    examples: ['revenue acme.com --days 30'],
    http: { method: 'GET', path: '/api/sites/:siteId/analytics/revenue', query: ['days', 'group_by'] },
    outputShape: 'RevenueResponse',
  },
  {
    id: 'traffic',
    name: 'Traffic analytics',
    summary: 'Show traffic analytics',
    scope: 'read',
    idempotent: true,
    args: [
      { name: 'site', type: 'string', required: true, positional: true, description: 'Site id or domain.' },
      { name: 'output', type: 'string', cliOnly: true, description: 'Output format: text or json.' },
      { name: 'days', type: 'number', description: 'Trailing window in days.' },
      { name: 'group_by', cliName: 'group-by', type: 'string', description: 'Aggregation bucket (day/week/month).' },
    ],
    examples: ['traffic acme.com --days 7 --group-by day'],
    http: { method: 'GET', path: '/api/sites/:siteId/analytics/traffic', query: ['days', 'group_by'] },
    outputShape: 'unknown',
  },

  // ── Campaigns (UTM tracking) ─────────────────────────────────────────
  {
    id: 'campaign:ls',
    name: 'List campaigns',
    summary: 'List campaigns for a site',
    scope: 'read',
    idempotent: true,
    args: [
      { name: 'site', type: 'string', required: true, positional: true, description: 'Site id or domain.' },
      { name: 'output', type: 'string', cliOnly: true, description: 'Output format: text or json.' },
    ],
    examples: ['campaign ls acme.com'],
    http: { method: 'GET', path: '/api/sites/:siteId/campaigns' },
    outputShape: 'unknown',
  },
  {
    id: 'campaign:show',
    name: 'Show campaign',
    summary: 'Show a campaign',
    scope: 'read',
    idempotent: true,
    args: [
      { name: 'site', type: 'string', required: true, positional: true, description: 'Site id or domain.' },
      { name: 'id', type: 'number', required: true, positional: true, description: 'Campaign id.' },
      { name: 'output', type: 'string', cliOnly: true, description: 'Output format: text or json.' },
    ],
    examples: ['campaign show acme.com 42'],
    http: { method: 'GET', path: '/api/sites/:siteId/campaigns/:campaignId' },
    outputShape: 'unknown',
  },
  {
    id: 'campaign:create',
    name: 'Create campaign',
    summary: 'Create tracked campaign URL',
    scope: 'write',
    idempotent: false,
    args: [
      { name: 'site', type: 'string', required: true, positional: true, description: 'Site id or domain.' },
      { name: 'source', type: 'string', description: 'UTM source.' },
      { name: 'medium', type: 'string', description: 'UTM medium (defaults to referral).' },
      { name: 'campaign', type: 'string', description: 'UTM campaign name.' },
      { name: 'term', type: 'string', description: 'UTM term.' },
      { name: 'content', type: 'string', description: 'UTM content.' },
      { name: 'dest', type: 'string', description: 'Destination URL.' },
      { name: 'name', type: 'string', description: 'Campaign label (defaults to source/campaign).' },
      { name: 'output', type: 'string', cliOnly: true, description: 'Output format: text or json.' },
    ],
    examples: ['campaign create acme.com --source newsletter --campaign july --dest https://acme.com/july'],
    http: { method: 'POST', path: '/api/sites/:siteId/campaigns', body: ['label', 'destination', 'utm_source', 'utm_medium', 'utm_campaign', 'utm_term', 'utm_content'] },
    outputShape: 'unknown',
  },

  // ── Funnels ──────────────────────────────────────────────────────────
  {
    id: 'funnel:ls',
    name: 'List funnels',
    summary: 'List funnels for a site',
    scope: 'read',
    idempotent: true,
    args: [
      { name: 'site', type: 'string', required: true, positional: true, description: 'Site id or domain.' },
      { name: 'output', type: 'string', cliOnly: true, description: 'Output format: text or json.' },
    ],
    examples: ['funnel ls acme.com'],
    http: { method: 'GET', path: '/api/sites/:siteId/funnels' },
    outputShape: 'unknown',
  },
  {
    id: 'funnel:show',
    name: 'Show funnel',
    summary: 'Show a funnel',
    scope: 'read',
    idempotent: true,
    args: [
      { name: 'site', type: 'string', required: true, positional: true, description: 'Site id or domain.' },
      { name: 'id', type: 'number', required: true, positional: true, description: 'Funnel id.' },
      { name: 'output', type: 'string', cliOnly: true, description: 'Output format: text or json.' },
    ],
    examples: ['funnel show acme.com 3'],
    http: { method: 'GET', path: '/api/sites/:siteId/funnels/:funnelId' },
    outputShape: 'unknown',
  },

  // ── GSC (Google Search Console) ──────────────────────────────────────
  {
    id: 'gsc:query',
    name: 'GSC top queries',
    summary: 'GSC top queries (use --page to verify cannibalization)',
    scope: 'read',
    idempotent: true,
    args: [
      { name: 'site', type: 'string', required: true, positional: true, description: 'Site id or domain.' },
      { name: 'days', type: 'number', description: 'Trailing window in days.' },
      { name: 'limit', type: 'number', description: 'Max rows to return.' },
      { name: 'page', type: 'string', description: 'Restrict to a single page URL (cannibalization check).' },
      { name: 'output', type: 'string', cliOnly: true, description: 'Output format: text or json.' },
    ],
    examples: ['gsc query acme.com --days 28 --limit 50'],
    http: { method: 'GET', path: '/api/sites/:siteId/gsc', query: ['dim', 'days', 'limit', 'page'] },
    outputShape: 'unknown',
  },
  {
    id: 'gsc:page',
    name: 'GSC top pages',
    summary: 'GSC top pages',
    scope: 'read',
    idempotent: true,
    args: [
      { name: 'site', type: 'string', required: true, positional: true, description: 'Site id or domain.' },
      { name: 'days', type: 'number', description: 'Trailing window in days.' },
      { name: 'limit', type: 'number', description: 'Max rows to return.' },
      { name: 'output', type: 'string', cliOnly: true, description: 'Output format: text or json.' },
    ],
    examples: ['gsc page acme.com --limit 20'],
    http: { method: 'GET', path: '/api/sites/:siteId/gsc', query: ['dim', 'days', 'limit'] },
    outputShape: 'unknown',
  },
  {
    id: 'gsc:country',
    name: 'GSC top countries',
    summary: 'GSC top countries',
    scope: 'read',
    idempotent: true,
    args: [
      { name: 'site', type: 'string', required: true, positional: true, description: 'Site id or domain.' },
      { name: 'days', type: 'number', description: 'Trailing window in days.' },
      { name: 'limit', type: 'number', description: 'Max rows to return.' },
      { name: 'output', type: 'string', cliOnly: true, description: 'Output format: text or json.' },
    ],
    examples: ['gsc country acme.com --days 28'],
    http: { method: 'GET', path: '/api/sites/:siteId/gsc', query: ['dim', 'days', 'limit'] },
    outputShape: 'unknown',
  },
  {
    id: 'gsc:anomalies',
    name: 'GSC anomalies',
    summary: 'Check deterministic 7d-vs-28d GSC drops and URL indexability anomalies',
    scope: 'read',
    idempotent: true,
    args: [
      { name: 'site', type: 'string', required: true, positional: true, description: 'Site id or domain.' },
      { name: 'drop_pct', cliName: 'drop-pct', type: 'number', description: 'Minimum weekly-normalized drop percentage to flag (default 40).' },
      { name: 'min_clicks', cliName: 'min-clicks', type: 'number', description: 'Minimum baseline weekly clicks floor (default 50).' },
      { name: 'min_impressions', cliName: 'min-impressions', type: 'number', description: 'Minimum baseline weekly impressions floor (default 500).' },
      { name: 'no_url_check', cliName: 'no-url-check', type: 'boolean', description: 'Skip live HTTP/canonical/noindex URL probes.' },
      { name: 'output', type: 'string', cliOnly: true, description: 'Output format: text or json.' },
    ],
    examples: ['gsc anomalies acme.com', 'gsc anomalies acme.com --drop-pct 30 --output json'],
    http: { method: 'GET', path: '/api/sites/:siteId/gsc/anomalies', query: ['drop_pct', 'min_clicks', 'min_impressions', 'check_urls'] },
    outputShape: 'unknown',
  },

  // ── Integration Control Plane v2 (read-only agent surface) ─────────
  {
    id: 'integration:ls',
    name: 'List integrations',
    summary: 'List integration grants, bindings, and effective routes',
    description: 'Read-only workspace or site integration inventory. It never refreshes credentials, calls a provider, or executes remediation.',
    scope: 'read',
    idempotent: true,
    args: [
      { name: 'site', type: 'string', description: 'Optional site id or domain; omit for workspace scope.' },
      { name: 'output', type: 'string', cliOnly: true, description: 'Output format: text or json.' },
    ],
    examples: ['integration ls', 'integration ls --site acme.com'],
    http: { method: 'GET', path: '/api/integrations', query: ['site_id'] },
    outputShape: 'IntegrationListResponse',
  },
  {
    id: 'integration:doctor',
    name: 'Integration Doctor',
    summary: 'Read a cached Integration Doctor snapshot',
    description: 'Returns deterministic grant, binding, route, health, and freshness checks. Credential writes and remediation remain Web-only human-admin actions.',
    scope: 'read',
    idempotent: true,
    args: [
      { name: 'provider', type: 'enum', required: true, positional: true, enum: ['email', 'search-console', 'bing', 'stripe'], description: 'Integration provider family.' },
      { name: 'grant_uid', cliName: 'grant', type: 'string', description: 'Opaque grant id when a workspace provider has multiple grants.' },
      { name: 'site', type: 'string', description: 'Optional site id or domain; omit for workspace scope.' },
      { name: 'output', type: 'string', cliOnly: true, description: 'Output format: text or json.' },
    ],
    examples: ['integration doctor email', 'integration doctor search-console --site acme.com', 'integration doctor bing --grant bing_abc123'],
    http: { method: 'GET', path: '/api/integrations/:provider/doctor', query: ['grant_uid'] },
    outputShape: 'IntegrationDoctorResponse',
  },

  // ── Customers / attribution ──────────────────────────────────────────
  {
    id: 'customer:ls',
    name: 'List customers',
    summary: 'List customers',
    scope: 'read',
    idempotent: true,
    args: [
      { name: 'site', type: 'string', required: true, positional: true, description: 'Site id or domain.' },
      { name: 'output', type: 'string', cliOnly: true, description: 'Output format: text or json.' },
    ],
    examples: ['customer ls acme.com'],
    http: { method: 'GET', path: '/api/sites/:siteId/customers' },
    outputShape: 'unknown',
  },
  {
    id: 'attribution:diag',
    name: 'Attribution diagnostics',
    summary: 'Attribution coverage health for a site',
    scope: 'read',
    idempotent: true,
    args: [
      { name: 'site', type: 'string', required: true, positional: true, description: 'Site id or domain.' },
      { name: 'output', type: 'string', cliOnly: true, description: 'Output format: text or json.' },
    ],
    examples: ['attribution diag acme.com'],
    http: { method: 'GET', path: '/api/sites/:siteId/attribution-diag' },
    outputShape: 'unknown',
  },
  {
    id: 'attribution:backfill',
    name: 'Attribution backfill',
    summary: 'Retroactive first-touch UTM for unattributed customers',
    scope: 'write',
    idempotent: true,
    args: [
      { name: 'site', type: 'string', required: true, positional: true, description: 'Site id or domain.' },
      { name: 'limit', type: 'number', description: 'Customers per pass (default 100).' },
      { name: 'all', type: 'boolean', description: 'Loop until the backlog drains.' },
      { name: 'output', type: 'string', cliOnly: true, description: 'Output format: text or json.' },
    ],
    examples: ['attribution backfill acme.com --all'],
    http: { method: 'POST', path: '/api/sites/:siteId/attribution-backfill', query: ['limit'] },
    outputShape: 'unknown',
  },

  // ── Inbox lifecycle (read / snooze / assign / archive / draft / reply) ─
  {
    id: 'inbox:ls',
    name: 'List inbox threads',
    summary: 'List inbox threads (cursor-paginated via --cursor)',
    scope: 'read',
    idempotent: true,
    args: [
      { name: 'site', type: 'string', required: true, positional: true, description: 'Site id or domain.' },
      { name: 'unread', type: 'boolean', description: 'Only unread threads.' },
      { name: 'status', type: 'string', description: 'Filter by status (open/snoozed/closed).' },
      { name: 'channel', type: 'string', description: 'Filter by channel (all/email/telegram).' },
      { name: 'assignee', type: 'string', description: 'Filter by assignee email.' },
      { name: 'unassigned', type: 'boolean', description: 'Only unassigned threads.' },
      { name: 'from', type: 'string', description: 'Filter by participant email.' },
      { name: 'search', type: 'string', description: 'Full-text search.' },
      { name: 'limit', type: 'number', description: 'Page size.' },
      { name: 'cursor', type: 'string', description: 'Opaque next-page cursor from a prior listing.' },
      { name: 'output', type: 'string', cliOnly: true, description: 'Output format: text or json.' },
    ],
    examples: ['inbox ls acme.com --unread --limit 50', 'inbox ls acme.com --channel telegram', 'inbox ls acme.com --cursor <next_cursor>'],
    http: { method: 'GET', path: '/api/sites/:siteId/inbox/threads', query: ['unread', 'status', 'channel', 'assignee', 'from', 'search', 'limit', 'cursor'] },
    outputShape: 'unknown',
  },
  {
    id: 'inbox:search',
    name: 'Search inbox threads across all sites',
    summary: 'Search thread subjects across all sites (subject match)',
    scope: 'read',
    idempotent: true,
    // CLI-orchestrated fan-out (single-site server endpoint called per site),
    // so it is local to the CLI and never exposed as a server-backed MCP tool.
    local: true,
    args: [
      { name: 'term', type: 'string', required: true, positional: true, description: 'Subject search term.' },
      { name: 'status', type: 'string', description: 'Filter by status (open/snoozed/closed).' },
      { name: 'unread', type: 'boolean', description: 'Only unread threads.' },
      { name: 'limit', type: 'number', description: 'Max threads per site (default 10, max 50).' },
      { name: 'output', type: 'string', cliOnly: true, description: 'Output format: text or json.' },
    ],
    examples: ['inbox search legnext', 'inbox search pricing --unread --limit 20'],
    outputShape: 'unknown',
  },
  {
    id: 'inbox:show',
    name: 'Show inbox thread',
    summary: 'Show thread + messages (does not mark read; use `inbox read`)',
    scope: 'read',
    idempotent: true,
    args: [
      { name: 'site', type: 'string', required: true, positional: true, description: 'Site id or domain.' },
      { name: 'thread_id', cliName: 'thread-id', type: 'number', required: true, positional: true, description: 'Thread id.' },
      { name: 'full', type: 'boolean', cliOnly: true, description: 'Fetch the full body (body_text/body_html) of every message via the message body endpoint; default output keeps the 500-char snippet. Messages whose body was never backfilled carry body_truncated=true - never silently shortened.' },
      { name: 'with_context', cliName: 'with-context', type: 'boolean', cliOnly: true, description: 'Include verified customer revenue, attribution, and prior-thread context (unverified Telegram users return no customer billing data).' },
      { name: 'output', type: 'string', cliOnly: true, description: 'Output format: text or json.' },
    ],
    examples: ['inbox show acme.com 123', 'inbox show acme.com 123 --full --with-context --output json'],
    http: { method: 'GET', path: '/api/sites/:siteId/inbox/threads/:threadId' },
    outputShape: 'unknown',
  },
  {
    id: 'inbox:read',
    name: 'Mark thread read',
    summary: 'Mark thread as read (clears unread_for_ops)',
    scope: 'write',
    idempotent: true,
    args: [
      { name: 'site', type: 'string', required: true, positional: true, description: 'Site id or domain.' },
      { name: 'thread_id', cliName: 'thread-id', type: 'number', required: true, positional: true, description: 'Thread id.' },
    ],
    examples: ['inbox read acme.com 123'],
    http: { method: 'POST', path: '/api/sites/:siteId/inbox/threads/:threadId/mark-read' },
    outputShape: 'void',
  },
  {
    id: 'inbox:snooze',
    name: 'Snooze thread',
    summary: 'Snooze thread until --until (3d / tomorrow / ISO)',
    scope: 'write',
    idempotent: true,
    args: [
      { name: 'site', type: 'string', required: true, positional: true, description: 'Site id or domain.' },
      { name: 'thread_id', cliName: 'thread-id', type: 'number', required: true, positional: true, description: 'Thread id.' },
      { name: 'until', type: 'string', required: true, description: 'Snooze until (3d / tomorrow / ISO 8601).' },
    ],
    examples: ['inbox snooze acme.com 123 --until 3d'],
    http: { method: 'POST', path: '/api/sites/:siteId/inbox/threads/:threadId/snooze', body: ['until'] },
    outputShape: 'void',
  },
  {
    id: 'inbox:assign',
    name: 'Assign thread',
    summary: 'Assign thread to operator email',
    scope: 'write',
    idempotent: true,
    args: [
      { name: 'site', type: 'string', required: true, positional: true, description: 'Site id or domain.' },
      { name: 'thread_id', cliName: 'thread-id', type: 'number', required: true, positional: true, description: 'Thread id.' },
      { name: 'to', type: 'string', required: true, description: 'Operator email to assign.' },
    ],
    examples: ['inbox assign acme.com 123 --to ops@acme.com'],
    http: { method: 'POST', path: '/api/sites/:siteId/inbox/threads/:threadId/assign', body: ['email'] },
    outputShape: 'void',
  },
  {
    id: 'inbox:unassign',
    name: 'Unassign thread',
    summary: 'Clear thread assignee',
    scope: 'write',
    idempotent: true,
    args: [
      { name: 'site', type: 'string', required: true, positional: true, description: 'Site id or domain.' },
      { name: 'thread_id', cliName: 'thread-id', type: 'number', required: true, positional: true, description: 'Thread id.' },
    ],
    examples: ['inbox unassign acme.com 123'],
    http: { method: 'POST', path: '/api/sites/:siteId/inbox/threads/:threadId/assign', body: ['email'] },
    outputShape: 'void',
  },
  {
    id: 'inbox:archive',
    name: 'Archive thread',
    summary: 'Archive (close) an inbox thread',
    scope: 'write',
    idempotent: true,
    args: [
      { name: 'site', type: 'string', required: true, positional: true, description: 'Site id or domain.' },
      { name: 'thread_id', cliName: 'thread-id', type: 'number', required: true, positional: true, description: 'Thread id.' },
    ],
    examples: ['inbox archive acme.com 123'],
    http: { method: 'POST', path: '/api/sites/:siteId/inbox/threads/:threadId/close' },
    outputShape: 'void',
  },
  {
    id: 'inbox:unarchive',
    name: 'Reopen thread',
    summary: 'Reopen a closed thread',
    scope: 'write',
    idempotent: true,
    args: [
      { name: 'site', type: 'string', required: true, positional: true, description: 'Site id or domain.' },
      { name: 'thread_id', cliName: 'thread-id', type: 'number', required: true, positional: true, description: 'Thread id.' },
    ],
    examples: ['inbox unarchive acme.com 123'],
    http: { method: 'POST', path: '/api/sites/:siteId/inbox/threads/:threadId/open' },
    outputShape: 'void',
  },
  {
    id: 'inbox:spam',
    name: 'Mark thread as spam',
    summary: 'Mark an inbox thread as spam (undo: inbox unarchive)',
    description:
      'Sets the thread status to spam, clears unread and snooze, and retires unsent drafts (retired drafts stay retired). ' +
      'Affects only this thread; a later message on it reopens it. To block the sender for future mail use `inbox block` (workspace admin). ' +
      '`inbox unarchive <site> <thread-id>` reopens a spam thread.',
    scope: 'write',
    idempotent: true,
    args: [
      { name: 'site', type: 'string', required: true, positional: true, description: 'Site id or domain.' },
      { name: 'thread_id', cliName: 'thread-id', type: 'number', required: true, positional: true, description: 'Thread id.' },
    ],
    examples: ['inbox spam acme.com 123'],
    http: { method: 'POST', path: '/api/sites/:siteId/inbox/threads/:threadId/spam' },
    outputShape: 'void',
  },
  {
    id: 'inbox:block',
    name: 'Block sender',
    summary: 'Block a sender email or @domain and mark its threads spam (workspace admin)',
    description:
      'Adds the pattern to the site inbox blocklist: future mail from it lands as spam. ' +
      'By default existing threads from the sender are marked spam too; --keep-existing leaves them. ' +
      'Requires an identified workspace owner/admin (browser session or a legacy ts_ token mapped to one); org-scoped API keys always get workspace_admin_required.',
    scope: 'write',
    idempotent: true,
    args: [
      { name: 'site', type: 'string', required: true, positional: true, description: 'Site id or domain.' },
      { name: 'pattern', type: 'string', required: true, positional: true, description: 'Sender email (a@b.com) or domain (@b.com).' },
      { name: 'keep_existing', cliName: 'keep-existing', type: 'boolean', description: 'Do not mark existing threads from this sender as spam.' },
      { name: 'output', type: 'string', cliOnly: true, description: 'Output format: text or json.' },
    ],
    examples: ['inbox block acme.com phisher@evil.example', 'inbox block acme.com @evil.example --keep-existing'],
    http: { method: 'POST', path: '/api/sites/:siteId/inbox/blocklist', body: ['action', 'pattern', 'markExistingSpam'], bodyAdapter: 'inbox.block' },
    outputShape: 'unknown',
  },
  {
    id: 'inbox:unblock',
    name: 'Unblock sender',
    summary: 'Remove a sender email or @domain from the blocklist (workspace admin)',
    description:
      'Removes the pattern from the site inbox blocklist. Threads already marked spam stay spam; reopen them with `inbox unarchive`. ' +
      'Requires an identified workspace owner/admin (browser session or a legacy ts_ token mapped to one); org-scoped API keys always get workspace_admin_required.',
    scope: 'write',
    idempotent: true,
    args: [
      { name: 'site', type: 'string', required: true, positional: true, description: 'Site id or domain.' },
      { name: 'pattern', type: 'string', required: true, positional: true, description: 'Sender email (a@b.com) or domain (@b.com).' },
      { name: 'output', type: 'string', cliOnly: true, description: 'Output format: text or json.' },
    ],
    examples: ['inbox unblock acme.com @evil.example'],
    http: { method: 'POST', path: '/api/sites/:siteId/inbox/blocklist', body: ['action', 'pattern'], bodyAdapter: 'inbox.unblock' },
    outputShape: 'unknown',
  },
  {
    id: 'inbox:blocklist',
    name: 'List blocked senders',
    summary: 'List blocked sender patterns for a site',
    scope: 'read',
    idempotent: true,
    args: [
      { name: 'site', type: 'string', required: true, positional: true, description: 'Site id or domain.' },
      { name: 'output', type: 'string', cliOnly: true, description: 'Output format: text or json.' },
    ],
    examples: ['inbox blocklist acme.com'],
    http: { method: 'GET', path: '/api/sites/:siteId/inbox/blocklist' },
    outputShape: 'unknown',
  },
  {
    id: 'inbox:reply',
    name: 'Reply to thread',
    summary: 'Queue reply (send scope; preview + typed-confirm unless --yes)',
    scope: 'send',
    idempotent: false,
    supportsIdempotencyKey: true,
    args: [
      { name: 'site', type: 'string', required: true, positional: true, description: 'Site id or domain.' },
      { name: 'thread_id', cliName: 'thread-id', type: 'number', required: true, positional: true, description: 'Thread id.' },
      { name: 'body', type: 'string', description: 'Reply body (Markdown is rendered to email-safe HTML and sent as the text/html part).' },
      { name: 'body_file', cliName: 'body-file', type: 'string', description: 'Path to a file containing the body (- for stdin); Markdown is rendered to HTML.' },
      { name: 'template', type: 'string', description: 'Name of a local template.' },
      { name: 'attach', type: 'string[]', repeatable: true, description: 'Attachment path; repeat for multiple files.' },
      { name: 'quote', type: 'boolean', description: 'Quote the most recent inbound message inline.' },
      { name: 'reply_all', cliName: 'reply-all', type: 'boolean', description: 'CC the other participants of the last inbound message (default: reply only to the sender - the preview shows the real recipient, never a reply-all lie).' },
      { name: 'yes', type: 'boolean', cliOnly: true, description: 'Skip interactive confirmation.' },
      { name: 'dry_run', cliName: 'dry-run', type: 'boolean', cliOnly: true, description: 'Render and print the would-be-delivered email (HTML + plain text) without sending, consuming no idempotency key or draft.' },
      { name: 'idempotency_key', cliName: 'idempotency-key', type: 'string', cliOnly: true, description: 'Override the derived Idempotency-Key.' },
      { name: 'output', type: 'string', cliOnly: true, description: 'Output format: text or json.' },
    ],
    examples: ['inbox reply acme.com 123 --body "Thanks for reaching out." --yes'],
    http: { method: 'POST', path: '/api/sites/:siteId/inbox/threads/:threadId/reply', body: ['body', 'replyAll', 'bodyHtml'] },
    outputShape: 'unknown',
  },
  {
    id: 'inbox:send',
    name: 'Send new email',
    summary: 'Queue a new email - creates a fresh thread (send scope)',
    scope: 'send',
    idempotent: false,
    supportsIdempotencyKey: true,
    args: [
      { name: 'site', type: 'string', required: true, positional: true, description: 'Site id or domain.' },
      { name: 'to', type: 'string', required: true, description: 'Comma-separated recipient emails.' },
      { name: 'cc', type: 'string', description: 'Comma-separated CC emails.' },
      { name: 'subject', type: 'string', required: true, description: 'Email subject.' },
      { name: 'from', type: 'string', description: 'Local part of the From address (default support).' },
      { name: 'body', type: 'string', description: 'Email body (Markdown is rendered to email-safe HTML and sent as the text/html part).' },
      { name: 'body_file', cliName: 'body-file', type: 'string', description: 'Path to a file containing the body (- for stdin); Markdown is rendered to HTML.' },
      { name: 'template', type: 'string', description: 'Name of a local template.' },
      { name: 'attach', type: 'string[]', repeatable: true, description: 'Attachment path; repeat for multiple files.' },
      { name: 'yes', type: 'boolean', cliOnly: true, description: 'Skip interactive confirmation.' },
      { name: 'dry_run', cliName: 'dry-run', type: 'boolean', cliOnly: true, description: 'Render and print the would-be-delivered email (HTML + plain text) without sending, consuming no idempotency key or draft.' },
      { name: 'output', type: 'string', cliOnly: true, description: 'Output format: text or json.' },
      { name: 'idempotency_key', cliName: 'idempotency-key', type: 'string', cliOnly: true, description: 'Override the derived Idempotency-Key.' },
    ],
    examples: ['inbox send acme.com --to jane@example.com --subject "Hello" --body "Hi Jane" --yes'],
    http: { method: 'POST', path: '/api/sites/:siteId/inbox/send', body: ['to', 'cc', 'subject', 'body', 'bodyHtml', 'from'] },
    outputShape: 'unknown',
  },
  {
    id: 'inbox:delivery:show',
    name: 'Show inbox delivery',
    summary: 'Show durable outbound delivery state',
    scope: 'read',
    idempotent: true,
    args: [
      { name: 'site', type: 'string', required: true, positional: true, description: 'Site id or domain.' },
      { name: 'delivery_id', cliName: 'delivery-id', type: 'string', required: true, positional: true, description: 'Delivery uid returned by inbox send/reply.' },
      { name: 'output', type: 'string', cliOnly: true, description: 'Output format: text or json.' },
    ],
    examples: ['inbox delivery show acme.com idl_123'],
    http: { method: 'GET', path: '/api/sites/:siteId/inbox/deliveries/:deliveryId' },
    outputShape: 'unknown',
  },
  {
    id: 'inbox:delivery:retry',
    name: 'Retry inbox delivery',
    summary: 'Retry a failed delivery or explicitly retry an uncertain delivery (send scope)',
    scope: 'send',
    idempotent: true,
    args: [
      { name: 'site', type: 'string', required: true, positional: true, description: 'Site id or domain.' },
      { name: 'delivery_id', cliName: 'delivery-id', type: 'string', required: true, positional: true, description: 'Failed or uncertain delivery uid.' },
      { name: 'confirm_duplicate_risk', cliName: 'confirm-duplicate-risk', type: 'boolean', description: 'Explicitly accept the risk of a duplicate email when retrying a delivery whose provider acceptance is uncertain.' },
      { name: 'yes', type: 'boolean', cliOnly: true, description: 'Skip interactive confirmation.' },
      { name: 'output', type: 'string', cliOnly: true, description: 'Output format: text or json.' },
    ],
    examples: ['inbox delivery retry acme.com idl_123 --yes'],
    http: { method: 'POST', path: '/api/sites/:siteId/inbox/deliveries/:deliveryId/retry', body: ['confirmDuplicateRisk'] },
    outputShape: 'unknown',
  },

  // ── Inbox drafts ─────────────────────────────────────────────────────
  {
    id: 'inbox:draft:create',
    name: 'Create draft',
    summary: 'Save a draft reply',
    scope: 'write',
    idempotent: false,
    args: [
      { name: 'site', type: 'string', required: true, positional: true, description: 'Site id or domain.' },
      { name: 'thread_id', cliName: 'thread-id', type: 'number', required: true, positional: true, description: 'Thread id.' },
      { name: 'body', type: 'string', description: 'Draft body (Markdown is rendered to email-safe HTML and stored as the text/html part; sent when the draft is promoted).' },
      { name: 'body_file', cliName: 'body-file', type: 'string', description: 'Path to a file containing the body (- for stdin); Markdown is rendered to HTML.' },
      { name: 'template', type: 'string', description: 'Name of a local template.' },
      { name: 'quote', type: 'boolean', description: 'Quote the most recent inbound message inline.' },
    ],
    examples: ['inbox draft create acme.com 123 --body "Drafting a reply."'],
    http: { method: 'POST', path: '/api/sites/:siteId/inbox/threads/:threadId/drafts', body: ['body_text', 'bodyHtml'] },
    outputShape: 'unknown',
  },
  {
    id: 'inbox:draft:ls',
    name: 'List drafts',
    summary: 'List pending drafts on a thread',
    scope: 'read',
    idempotent: true,
    args: [
      { name: 'site', type: 'string', required: true, positional: true, description: 'Site id or domain.' },
      { name: 'thread_id', cliName: 'thread-id', type: 'number', required: true, positional: true, description: 'Thread id.' },
      { name: 'output', type: 'string', cliOnly: true, description: 'Output format: text or json.' },
    ],
    examples: ['inbox draft ls acme.com 123'],
    http: { method: 'GET', path: '/api/sites/:siteId/inbox/threads/:threadId/drafts' },
    outputShape: 'unknown',
  },
  {
    id: 'inbox:draft:show',
    name: 'Show draft',
    summary: 'Print a draft body',
    scope: 'read',
    idempotent: true,
    args: [
      { name: 'site', type: 'string', required: true, positional: true, description: 'Site id or domain.' },
      { name: 'thread_id', cliName: 'thread-id', type: 'number', required: true, positional: true, description: 'Thread id.' },
      { name: 'draft_id', cliName: 'draft-id', type: 'number', required: true, positional: true, description: 'Draft id.' },
      { name: 'output', type: 'string', cliOnly: true, description: 'Output format: text or json.' },
    ],
    examples: ['inbox draft show acme.com 123 5'],
    http: { method: 'GET', path: '/api/sites/:siteId/inbox/threads/:threadId/drafts/:draftId' },
    outputShape: 'unknown',
  },
  {
    id: 'inbox:draft:send',
    name: 'Send draft',
    summary: 'Queue a draft as an outbound reply (send scope)',
    scope: 'send',
    idempotent: false,
    supportsIdempotencyKey: true,
    args: [
      { name: 'site', type: 'string', required: true, positional: true, description: 'Site id or domain.' },
      { name: 'thread_id', cliName: 'thread-id', type: 'number', required: true, positional: true, description: 'Thread id.' },
      { name: 'draft_id', cliName: 'draft-id', type: 'number', required: true, positional: true, description: 'Draft id.' },
      { name: 'yes', type: 'boolean', cliOnly: true, description: 'Skip interactive confirmation.' },
      { name: 'idempotency_key', cliName: 'idempotency-key', type: 'string', cliOnly: true, description: 'Override the derived Idempotency-Key.' },
    ],
    examples: ['inbox draft send acme.com 123 5 --yes'],
    http: { method: 'POST', path: '/api/sites/:siteId/inbox/threads/:threadId/drafts/:draftId/send' },
    outputShape: 'unknown',
  },
  {
    id: 'inbox:draft:approve',
    name: 'Approve draft',
    summary: 'Approve (and optionally send) a draft with safety checks (send scope)',
    scope: 'send',
    idempotent: false,
    supportsIdempotencyKey: true,
    args: [
      { name: 'site', type: 'string', required: true, positional: true, description: 'Site id or domain.' },
      { name: 'thread_id', cliName: 'thread-id', type: 'number', required: true, positional: true, description: 'Thread id.' },
      { name: 'draft_id', cliName: 'draft-id', type: 'number', required: true, positional: true, description: 'Draft id.' },
      { name: 'body', type: 'string', description: 'Optional replacement reply text.' },
      { name: 'body_file', cliName: 'body-file', type: 'string', description: 'Optional path to a file containing replacement reply text (- for stdin).' },
      { name: 'no_send', cliName: 'no-send', type: 'boolean', description: 'Approve without sending immediately.' },
      { name: 'yes', type: 'boolean', cliOnly: true, description: 'Skip interactive confirmation.' },
      { name: 'idempotency_key', cliName: 'idempotency-key', type: 'string', cliOnly: true, description: 'Override the derived Idempotency-Key.' },
      { name: 'output', type: 'string', cliOnly: true, description: 'Output format: text or json.' },
    ],
    examples: ['inbox draft approve acme.com 123 5 --yes', 'inbox draft approve acme.com 123 5 --no-send'],
    http: { method: 'POST', path: '/api/sites/:siteId/inbox/threads/:threadId/drafts/:draftId/approve', body: ['body_text', 'send'] },
    outputShape: 'unknown',
  },
  {
    id: 'inbox:draft:reject',
    name: 'Reject draft',
    summary: 'Reject a pending draft',
    scope: 'write',
    idempotent: true,
    args: [
      { name: 'site', type: 'string', required: true, positional: true, description: 'Site id or domain.' },
      { name: 'thread_id', cliName: 'thread-id', type: 'number', required: true, positional: true, description: 'Thread id.' },
      { name: 'draft_id', cliName: 'draft-id', type: 'number', required: true, positional: true, description: 'Draft id.' },
      { name: 'reason', type: 'string', description: 'Optional rejection reason.' },
      { name: 'output', type: 'string', cliOnly: true, description: 'Output format: text or json.' },
    ],
    examples: ['inbox draft reject acme.com 123 5 --reason "Exposes internal details"'],
    http: { method: 'POST', path: '/api/sites/:siteId/inbox/threads/:threadId/drafts/:draftId/reject', body: ['reason'] },
    outputShape: 'unknown',
  },
  {
    id: 'inbox:draft:rm',
    name: 'Discard draft',
    summary: 'Discard a draft',
    scope: 'write',
    idempotent: true,
    args: [
      { name: 'site', type: 'string', required: true, positional: true, description: 'Site id or domain.' },
      { name: 'thread_id', cliName: 'thread-id', type: 'number', required: true, positional: true, description: 'Thread id.' },
      { name: 'draft_id', cliName: 'draft-id', type: 'number', required: true, positional: true, description: 'Draft id.' },
    ],
    examples: ['inbox draft rm acme.com 123 5'],
    http: { method: 'DELETE', path: '/api/sites/:siteId/inbox/threads/:threadId/drafts/:draftId' },
    outputShape: 'void',
  },

  // ── Templates (~/.arcops/templates/<name>.md) - local ────────────────
  {
    id: 'template:ls',
    name: 'List templates',
    summary: 'List reply templates in ~/.arcops/templates',
    scope: 'read',
    idempotent: true,
    local: true,
    args: [
      { name: 'output', type: 'string', cliOnly: true, description: 'Output format: text or json.' },
    ],
    examples: ['template ls'],
    outputShape: 'void',
  },
  {
    id: 'template:show',
    name: 'Show template',
    summary: 'Print a template body',
    scope: 'read',
    idempotent: true,
    local: true,
    args: [
      { name: 'name', type: 'string', required: true, positional: true, description: 'Template name.' },
      { name: 'output', type: 'string', cliOnly: true, description: 'Output format: text or json.' },
    ],
    examples: ['template show welcome'],
    outputShape: 'void',
  },
  {
    id: 'template:edit',
    name: 'Edit template',
    summary: 'Open template in $EDITOR (creates if missing)',
    scope: 'read',
    idempotent: true,
    local: true,
    args: [
      { name: 'name', type: 'string', required: true, positional: true, description: 'Template name.' },
    ],
    examples: ['template edit welcome'],
    outputShape: 'void',
  },

  // ── Audit (§8.3.2 ③: what did my agent do for this site) ──────────────
  {
    id: 'audit:ls',
    name: 'List site audit log',
    summary: 'Show send/write scope operations for a site (what agents did)',
    scope: 'read',
    idempotent: true,
    args: [
      { name: 'site', type: 'string', required: true, positional: true, description: 'Site id or domain.' },
      { name: 'limit', type: 'number', description: 'Max entries (server caps at 1000).' },
      { name: 'output', type: 'string', cliOnly: true, description: 'Output format: text or json.' },
    ],
    examples: ['audit ls acme.com', 'audit ls acme.com --limit 50 --output json'],
    http: { method: 'GET', path: '/api/sites/:siteId/audit', query: ['limit'] },
    outputShape: 'unknown',
  },

  // ── Invite administration (KEH-179 / INV-2) ───────────────────────────
  // Hits the server's invite-admin wrap routes (arcops-server PR #29), which
  // gate on withAuthOrToken + invite-admin membership. The plugin's own admin
  // endpoints are session-cookie authed and unreachable by the CLI's Bearer
  // token. The plaintext code is returned by the server ONLY at create time.
  {
    id: 'invite:create',
    name: 'Create invite code',
    summary: 'Create an invite code (plaintext shown once)',
    description:
      'Codes are single-use per email by default. v1 form limits: ' +
      '(1) max-uses>1 is bound to the invitation email - only that address can ' +
      'spend the uses on the email signup path (others get EMAIL_MISMATCH), so ' +
      'multi-use is only meaningful for repeated signups of the SAME email; ' +
      '(2) the OAuth redeem path does NOT enforce email binding - whoever holds ' +
      'the invite cookie consumes the code. --org-name provisions a new org on ' +
      'redeem (redeemer becomes owner); omit it for a user-only code.',
    scope: 'write',
    idempotent: false,
    args: [
      { name: 'email', type: 'string', required: true, description: 'Invitee email (signup email must match on the email path).' },
      { name: 'org_name', cliName: 'org-name', type: 'string', description: 'Org to provision on redeem (redeemer becomes owner). Omit for a user-only code.' },
      { name: 'max_uses', cliName: 'max-uses', type: 'number', description: 'Max redemptions (default 1). >1 is email-bound on the email path - see form limits.' },
      { name: 'expires', type: 'string', description: 'Expiry: duration (30d, 12h, 45m) or ISO 8601. Default 7d.' },
      { name: 'note', type: 'string', description: 'Operator note (stored in metadata; not shown to the invitee).' },
      { name: 'output', type: 'string', cliOnly: true, description: 'Output format: text or json.' },
    ],
    examples: ['invite create --email jane@example.com --org-name "Acme Inc" --note "Q3 onboarding"'],
    http: { method: 'POST', path: '/api/invites', body: ['email', 'org_name', 'max_uses', 'expires', 'note'] },
    outputShape: 'unknown',
  },
  {
    id: 'invite:ls',
    name: 'List invite codes',
    summary: 'List invite codes (code plaintext never shown)',
    scope: 'read',
    idempotent: true,
    args: [
      { name: 'status', type: 'string', description: 'Filter: pending|used|expired|revoked|all.' },
      { name: 'output', type: 'string', cliOnly: true, description: 'Output format: text or json.' },
    ],
    examples: ['invite ls', 'invite ls --status pending'],
    http: { method: 'GET', path: '/api/invites', query: ['status'] },
    outputShape: 'unknown',
  },
  {
    id: 'invite:revoke',
    name: 'Revoke invite code',
    summary: 'Revoke an invite code (idempotent)',
    scope: 'write',
    idempotent: true,
    args: [
      { name: 'id', type: 'string', required: true, positional: true, description: 'Invitation id.' },
      { name: 'output', type: 'string', cliOnly: true, description: 'Output format: text or json.' },
    ],
    examples: ['invite revoke abc123'],
    http: { method: 'DELETE', path: '/api/invites/:id' },
    outputShape: 'unknown',
  },
  {
    id: 'invite:stats',
    name: 'Invite code stats',
    summary: 'Aggregate invite-code counts by status',
    scope: 'read',
    idempotent: true,
    args: [
      { name: 'output', type: 'string', cliOnly: true, description: 'Output format: text or json.' },
    ],
    examples: ['invite stats'],
    http: { method: 'GET', path: '/api/invites/stats' },
    outputShape: 'unknown',
  },

  // ── Organizations (KEH-198; hits arcops-server #35 / KEH-197 wrap routes) ──
  // The better-auth organization plugin's list/create endpoints are session-
  // cookie authed (unreachable by the CLI's Bearer token - the KEH-188 wall);
  // these wrap the same operations behind withAuthOrToken so the CLI can
  // list/create orgs with its existing ts_ token. Human-admin only - org-scoped
  // BA api-keys are refused with 403 org_admin_required (no attributable user).
  {
    id: 'org:ls',
    name: 'List organizations',
    summary: 'List orgs you own or admin',
    description:
      'Lists organizations where the caller is an owner or admin member via the ' +
      'org-admin wrap endpoint (GET /api/orgs, arcops-server #35 / KEH-197). The ' +
      'server requires an IDENTIFIED HUMAN admin - a ts_ token bridged to a Better ' +
      'Auth user, or a browser/CF-Access session; org-scoped BA api-keys are ' +
      'refused with 403 org_admin_required (no attributable user to list orgs for) ' +
      '- so this verb uses the normal `arcops auth login` human token, not an ' +
      'org-scoped key. Cross-tenant safe by construction: the query JOINs on the ' +
      'caller\'s member rows, so a non-member\'s org is never returned (no ' +
      'existence leak); plain-member orgs are excluded - only orgs you own/admin ' +
      'appear. Returns id, name, slug, your role (owner/admin), and createdAt.',
    scope: 'read',
    idempotent: true,
    args: [
      { name: 'output', type: 'string', cliOnly: true, description: 'Output format: text or json.' },
    ],
    examples: ['org ls'],
    http: { method: 'GET', path: '/api/orgs' },
    outputShape: 'unknown',
  },
  {
    id: 'org:create',
    name: 'Create organization',
    summary: 'Create an org with you as owner (human-admin only)',
    description:
      'Creates an organization with the caller as owner via the org-admin wrap ' +
      'endpoint (POST /api/orgs, arcops-server #35 / KEH-197). The server ' +
      'requires an IDENTIFIED HUMAN admin - a ts_ token bridged to a Better Auth ' +
      'user, or a browser/CF-Access session; org-scoped BA api-keys are refused ' +
      'with 403 org_admin_required (no attributable creator to own the org), and ' +
      'a read-scope key is refused earlier with 403 insufficient_scope - so this ' +
      'verb uses the normal `arcops auth login` human token, not an org-scoped ' +
      'key. Reuses the better-auth organization plugin\'s own createOrganization ' +
      '(system-action mode), so the org is indistinguishable from one created in ' +
      'the UI. --name is required (1-100 chars); --slug is optional and must be ' +
      'lowercase letters, digits, and single hyphens between (e.g. my-org, <= 60 ' +
      'chars) - when omitted it is derived from the name (e.g. "My Org" -> ' +
      'my-org). A duplicate slug is refused with 409 org_already_exists; bad ' +
      'name/slug returns 422 invalid_input (with detail.field). Returns the ' +
      'created org (id, name, slug, your owner role, createdAt).',
    scope: 'write',
    idempotent: false,
    args: [
      { name: 'name', type: 'string', required: true, description: 'Organization display name (1-100 chars).' },
      { name: 'slug', type: 'string', description: 'URL slug (lowercase, digits, single hyphens; <= 60 chars). Derived from --name when omitted.' },
      { name: 'output', type: 'string', cliOnly: true, description: 'Output format: text or json.' },
    ],
    examples: ['org create --name "Acme Inc"', 'org create --name "Acme Inc" --slug acme'],
    http: { method: 'POST', path: '/api/orgs', body: ['name', 'slug'] },
    outputShape: 'unknown',
  },

  // ── Product identity → Stripe link ──────────────────────────────────
  {
    id: 'growth:identity:upsert',
    name: 'Upsert product identity',
    summary: 'Upsert product user/account identity and trusted Stripe link',
    description:
      'Creates or updates stable product users/accounts, optional account membership, anonymous visitor linkage, and an authenticated Stripe customer link.',
    scope: 'write',
    idempotent: true,
    supportsIdempotencyKey: true,
    args: [
      { name: 'site', type: 'string', required: true, positional: true, description: 'Site id or domain.' },
      { name: 'user_id', cliName: 'user-id', type: 'string', description: 'Stable product user id.' },
      { name: 'email', type: 'string', description: 'Product user email.' },
      { name: 'user_traits', cliName: 'user-traits', type: 'string', description: 'User traits JSON or @path.' },
      { name: 'account_id', cliName: 'account-id', type: 'string', description: 'Stable product account/workspace id.' },
      { name: 'account_name', cliName: 'account-name', type: 'string', description: 'Account display name.' },
      { name: 'plan', type: 'string', description: 'Account plan.' },
      { name: 'role', type: 'string', description: 'User role in the account.' },
      { name: 'account_traits', cliName: 'account-traits', type: 'string', description: 'Account traits JSON or @path.' },
      { name: 'visitor_id', cliName: 'visitor-id', type: 'string', description: 'Anonymous tracker visitor id to bind.' },
      { name: 'session_id', cliName: 'session-id', type: 'string', description: 'Tracker session id at identify time.' },
      { name: 'stripe_customer_id', cliName: 'stripe-customer-id', type: 'string', description: 'Existing Stripe customer id to bind (authenticated path only).' },
      { name: 'idempotency_key', cliName: 'idempotency-key', type: 'string', cliOnly: true, description: 'Override the derived Idempotency-Key.' },
      { name: 'output', type: 'string', cliOnly: true, description: 'Output format: text or json.' },
    ],
    examples: ['growth identity upsert acme.com --user-id usr_123 --account-id acct_456 --email founder@example.com'],
    http: {
      method: 'POST',
      path: '/api/sites/:siteId/growth/identity',
      body: ['user', 'account', 'visitor_id', 'session_id', 'stripe_customer_id'],
      bodyAdapter: 'growth.identity.upsert',
    },
    outputShape: 'unknown',
  },

  // ── Product facts & local agent daemon ─────────────────────────────
  {
    id: 'facts:show',
    name: 'Show product fact sheet',
    summary: 'Show Product Fact Sheet (derived facts and policy cards)',
    scope: 'read',
    idempotent: true,
    args: [
      { name: 'site', type: 'string', required: true, positional: true, description: 'Site id or domain.' },
      { name: 'output', type: 'string', cliOnly: true, description: 'Output format: text or json.' },
    ],
    examples: ['facts show acme.com', 'facts show acme.com --output json'],
    http: { method: 'GET', path: '/api/sites/:siteId/facts' },
    outputShape: 'unknown',
  },
  {
    id: 'facts:push',
    name: 'Push derived facts',
    summary: 'Push auto-derived facts from a JSON or Markdown file',
    scope: 'write',
    idempotent: true,
    args: [
      { name: 'site', type: 'string', required: true, positional: true, description: 'Site id or domain.' },
      { name: 'file', type: 'string', description: 'Path to JSON bundle or Markdown file.' },
      { name: 'commit', type: 'string', description: 'Source commit SHA to attach to derived facts.' },
      { name: 'output', type: 'string', cliOnly: true, description: 'Output format: text or json.' },
    ],
    examples: ['facts push acme.com --file facts.json --commit abc1234'],
    http: { method: 'POST', path: '/api/sites/:siteId/facts/push', body: ['source_commit_sha', 'facts'] },
    outputShape: 'unknown',
  },
  {
    id: 'daemon',
    name: 'Run sandboxed local agent daemon',
    summary: 'Run sandboxed local agent daemon for draft_reply and optional fix_issue jobs',
    scope: 'write',
    idempotent: false,
    local: true,
    args: [
      { name: 'once', type: 'boolean', description: 'Claim at most one job (or exit 0 immediately if queue is empty).' },
      { name: 'driver', type: 'string', description: 'Local CLI driver: auto, claude, codex, or opencode.' },
      { name: 'poll_ms', cliName: 'poll-ms', type: 'number', description: 'Poll interval in milliseconds when queue is empty (default 5000).' },
      { name: 'diag_cmd', cliName: 'diag-cmd', type: 'string', description: 'Optional local read-only diagnostic executable receiving validated --user-id/--email args.' },
      { name: 'sandbox', type: 'string', description: 'Sandbox wrapper: auto, none, or bwrap.' },
      { name: 'allow_non_runtime_key', cliName: 'allow-non-runtime-key', type: 'boolean', description: 'Allow starting with a broader API key instead of an agent_runtime key.' },
      { name: 'token_file', cliName: 'token-file', type: 'string', cliOnly: true, description: 'Read agent_runtime token (raw or JSON {token, api?}) from a chmod-600 file instead of --token.' },
      { name: 'runtime_uid', cliName: 'runtime-uid', type: 'string', cliOnly: true, description: 'Explicit unique runtime_uid for this daemon (required when running multiple site-scoped daemons on one host; default: host+user hash).' },
      { name: 'coding', type: 'boolean', description: 'Explicit opt-in to enable fix_issue jobs in isolated git worktrees (default OFF).' },
      { name: 'coding_only', cliName: 'coding-only', type: 'boolean', description: 'Only claim fix_issue jobs; skip draft_reply (requires --coding).' },
      { name: 'repo', type: 'string[]', repeatable: true, description: 'Bind a lowercase site domain to an absolute local git repo path (<domain>=<abs_path>).' },
      { name: 'repos_file', cliName: 'repos-file', type: 'string', description: 'JSON file mapping lowercase site domains to absolute local git repo paths.' },
      { name: 'max_turns', cliName: 'max-turns', type: 'number', description: 'Max agent turns per fix_issue job (default 25, hard cap 50).' },
      { name: 'coding_timeout', cliName: 'coding-timeout', type: 'number', description: 'Wall-clock timeout in seconds per fix_issue job (default 900, hard cap 1800).' },
      { name: 'allow_shared_dispatch', cliName: 'allow-shared-dispatch', type: 'boolean', description: 'Allow executing fix_issue jobs dispatched by another workspace member (default false; fail closed on unowned or shared dispatches).' },
      { name: 'output', type: 'string', cliOnly: true, description: 'Output format: text or json.' },
    ],
    examples: [
      'daemon --once --driver auto',
      'daemon --driver claude --poll-ms 5000 --sandbox auto',
      'daemon --coding --repo acme.com=/path/to/acme --max-turns 25',
    ],
    outputShape: 'unknown',
  },

  // ── Ops issues (Gear 1 local agent triage & fix loop) ──────────────
  {
    id: 'issue:ls',
    name: 'List ops issues',
    summary: 'List workspace ops issues',
    scope: 'read',
    idempotent: true,
    args: [
      { name: 'site', type: 'string', description: 'Filter by site id or domain.' },
      { name: 'status', type: 'enum', enum: ['attention', 'open', 'in_progress', 'verifying', 'resolved', 'dismissed', 'active', 'all'], description: 'Filter by status (default attention).' },
      { name: 'kind', type: 'enum', enum: ['revenue_anomaly', 'gsc_drop', 'url_probe', 'fact_sheet_stale', 'integration_health', 'support_pattern', 'authority_broken_backlink', 'manual'], description: 'Filter by issue kind.' },
      { name: 'severity', type: 'enum', enum: ['critical', 'warning', 'info'], description: 'Filter by severity.' },
      { name: 'limit', type: 'number', description: 'Max issues to return (default 50, max 200).' },
      { name: 'output', type: 'string', cliOnly: true, description: 'Output format: text, table, or json.' },
    ],
    examples: ['issue ls', 'issue ls --status attention --output json', 'issue ls --site acme.com --severity critical'],
    http: { method: 'GET', path: '/api/workspace/issues', query: ['site_id', 'status', 'kind', 'severity', 'limit'] },
    outputShape: 'IssueListResponse',
  },
  {
    id: 'issue:show',
    name: 'Show ops issue',
    summary: 'Show an ops issue and its handoff prompt',
    scope: 'read',
    idempotent: true,
    args: [
      { name: 'issueId', type: 'string', required: true, positional: true, description: 'Issue id or issue_uid.' },
      { name: 'output', type: 'string', cliOnly: true, description: 'Output format: text, table, or json.' },
    ],
    examples: ['issue show 42', 'issue show 42 --output json'],
    http: { method: 'GET', path: '/api/workspace/issues/:issueId' },
    outputShape: 'OpsIssueDto',
  },
  {
    id: 'issue:claim',
    name: 'Claim ops issue',
    summary: 'Claim an ops issue for local agent work',
    scope: 'write',
    idempotent: true,
    args: [
      { name: 'issueId', type: 'string', required: true, positional: true, description: 'Issue id or issue_uid.' },
      { name: 'label', type: 'string', description: 'Agent/operator label (defaults to agent-cli@hostname).' },
      { name: 'output', type: 'string', cliOnly: true, description: 'Output format: text, table, or json.' },
    ],
    examples: ['issue claim 42', 'issue claim 42 --label claude-maco'],
    http: { method: 'POST', path: '/api/workspace/issues/:issueId/claim', body: ['claimed_by_type', 'claimed_by_label'] },
    outputShape: 'OpsIssueDto',
  },
  {
    id: 'issue:submit',
    name: 'Submit ops issue fix',
    summary: 'Submit a fix (PR URL / note) for an ops issue',
    scope: 'write',
    idempotent: false,
    args: [
      { name: 'issueId', type: 'string', required: true, positional: true, description: 'Issue id or issue_uid.' },
      { name: 'pr', type: 'string', description: 'Pull request URL (http:// or https://).' },
      { name: 'note', type: 'string', description: 'Short resolution note.' },
      { name: 'no_verify', cliName: 'no-verify', type: 'boolean', description: 'Skip immediate verification probe on submit.' },
      { name: 'resolve', type: 'boolean', description: 'Mark the issue resolved immediately (manual/verifying issues).' },
      { name: 'output', type: 'string', cliOnly: true, description: 'Output format: text, table, or json.' },
    ],
    examples: ['issue submit 42 --pr https://github.com/org/repo/pull/12 --note "Fixed canonical tag"', 'issue submit 42 --resolve'],
    http: { method: 'POST', path: '/api/workspace/issues/:issueId/submit', body: ['pr_url', 'resolution_note', 'run_verify', 'mark_resolved'] },
    outputShape: 'OpsIssueDto',
  },
  {
    id: 'issue:verify',
    name: 'Verify ops issue',
    summary: 'Run verification probe on an ops issue',
    scope: 'write',
    idempotent: true,
    args: [
      { name: 'issueId', type: 'string', required: true, positional: true, description: 'Issue id or issue_uid.' },
      { name: 'output', type: 'string', cliOnly: true, description: 'Output format: text, table, or json.' },
    ],
    examples: ['issue verify 42', 'issue verify 42 --output json'],
    http: { method: 'POST', path: '/api/workspace/issues/:issueId/verify' },
    outputShape: 'OpsIssueDto',
  },
  {
    id: 'issue:dismiss',
    name: 'Dismiss ops issue',
    summary: 'Dismiss or snooze an ops issue',
    scope: 'write',
    idempotent: true,
    args: [
      { name: 'issueId', type: 'string', required: true, positional: true, description: 'Issue id or issue_uid.' },
      { name: 'reason', type: 'string', description: 'Reason for dismissing or snoozing.' },
      { name: 'snooze', type: 'number', description: 'Snooze duration in hours (1-720).' },
      { name: 'output', type: 'string', cliOnly: true, description: 'Output format: text, table, or json.' },
    ],
    examples: ['issue dismiss 42 --snooze 24 --reason "Waiting on DNS propagation"', 'issue dismiss 42 --reason "False positive"'],
    http: { method: 'POST', path: '/api/workspace/issues/:issueId/dismiss', body: ['reason', 'snooze_hours'] },
    outputShape: 'OpsIssueDto',
  },
  {
    id: 'issue:create',
    name: 'Create ops issue',
    summary: 'Create an ops issue for a site',
    scope: 'write',
    idempotent: false,
    args: [
      { name: 'site', type: 'string', required: true, positional: true, description: 'Site id or domain.' },
      { name: 'title', type: 'string', required: true, description: 'Short issue title.' },
      { name: 'summary', type: 'string', required: true, description: 'Detailed issue summary.' },
      { name: 'kind', type: 'enum', enum: ['revenue_anomaly', 'gsc_drop', 'url_probe', 'fact_sheet_stale', 'integration_health', 'support_pattern', 'authority_broken_backlink', 'manual'], description: 'Issue kind (default manual).' },
      { name: 'severity', type: 'enum', enum: ['critical', 'warning', 'info'], description: 'Issue severity.' },
      { name: 'fingerprint', type: 'string', description: 'Optional deduplication fingerprint.' },
      { name: 'verification_mode', cliName: 'verification-mode', type: 'enum', enum: ['instant_probe', 'metric_window_7d', 'manual'], description: 'Verification mode.' },
      { name: 'output', type: 'string', cliOnly: true, description: 'Output format: text, table, or json.' },
    ],
    examples: ['issue create acme.com --title "Pricing page 404" --summary "GET /pricing returned 404" --severity critical'],
    http: { method: 'POST', path: '/api/workspace/issues', body: ['site_id', 'title', 'summary', 'kind', 'severity', 'fingerprint', 'verification_mode'] },
    outputShape: 'OpsIssueDto',
  },

  // ── Authority & SEO managed tools (Track 2) ─────────────────────────
  {
    id: 'authority:snapshot',
    name: 'Authority snapshot',
    summary: 'Show latest authority & backlink snapshot (pass --refresh to fetch live)',
    description: 'Reads cached site authority metrics via GET /api/sites/:siteId/tools/authority, or triggers a billed/BYOK refresh via POST /api/sites/:siteId/tools/authority/refresh when --refresh is passed.',
    scope: 'read',
    idempotent: true,
    args: [
      { name: 'site', type: 'string', required: true, positional: true, description: 'Site id or domain.' },
      { name: 'refresh', type: 'boolean', description: 'Trigger a live authority snapshot refresh via ToolGateway (write scope).' },
      { name: 'output', type: 'string', cliOnly: true, description: 'Output format: text, table, or json.' },
    ],
    examples: ['authority snapshot acme.com', 'authority snapshot acme.com --refresh --output json'],
    http: { method: 'GET', path: '/api/sites/:siteId/tools/authority' },
    outputShape: 'AuthorityToolResponse',
  },
  {
    id: 'authority:broken',
    name: 'Broken backlinks',
    summary: 'List verified broken backlink targets from authority snapshot',
    scope: 'read',
    idempotent: true,
    args: [
      { name: 'site', type: 'string', required: true, positional: true, description: 'Site id or domain.' },
      { name: 'output', type: 'string', cliOnly: true, description: 'Output format: text, table, or json.' },
    ],
    examples: ['authority broken acme.com', 'authority broken acme.com --output json'],
    http: { method: 'GET', path: '/api/sites/:siteId/tools/authority' },
    outputShape: 'AuthorityBrokenTargetsResponse',
  },
  {
    id: 'seo:audit',
    name: 'Site SEO audit',
    summary: 'Show latest site SEO audit snapshot and findings',
    scope: 'read',
    idempotent: true,
    args: [
      { name: 'site', type: 'string', required: true, positional: true, description: 'Site id or domain.' },
      { name: 'output', type: 'string', cliOnly: true, description: 'Output format: text, table, or json.' },
    ],
    examples: ['seo audit acme.com', 'seo audit acme.com --output json'],
    http: { method: 'GET', path: '/api/sites/:siteId/seo-audit' },
    outputShape: 'SeoAuditResponse',
  },
  {
    id: 'seo:keywords',
    name: 'SEO keyword demand',
    summary: 'Research keyword demand for seed terms via ToolGateway',
    scope: 'write',
    idempotent: true,
    args: [
      { name: 'site', type: 'string', required: true, positional: true, description: 'Site id or domain.' },
      { name: 'seeds', type: 'string', required: true, description: 'Comma-separated seed keywords (e.g. "k1,k2").' },
      { name: 'country', type: 'string', description: 'Country code (default US).' },
      { name: 'language', type: 'string', description: 'Language code (default en).' },
      { name: 'output', type: 'string', cliOnly: true, description: 'Output format: text, table, or json.' },
    ],
    examples: ['seo keywords acme.com --seeds "ai video,video api" --country US --language en'],
    http: { method: 'POST', path: '/api/sites/:siteId/tools/seo/keywords', body: ['seeds', 'country', 'language'] },
    outputShape: 'SeoKeywordsResponse',
  },
  {
    id: 'seo:serp',
    name: 'SEO SERP lookup',
    summary: 'Inspect Google organic SERP results for queries via ToolGateway',
    scope: 'write',
    idempotent: true,
    args: [
      { name: 'site', type: 'string', required: true, positional: true, description: 'Site id or domain.' },
      { name: 'queries', type: 'string', required: true, description: 'Comma-separated search queries (e.g. "q1,q2").' },
      { name: 'country', type: 'string', description: 'Country code (default US).' },
      { name: 'language', type: 'string', description: 'Language code (default en).' },
      { name: 'output', type: 'string', cliOnly: true, description: 'Output format: text, table, or json.' },
    ],
    examples: ['seo serp acme.com --queries "acme pricing,acme review" --country US --language en'],
    http: { method: 'POST', path: '/api/sites/:siteId/tools/seo/serp', body: ['queries', 'country', 'language'] },
    outputShape: 'SeoSerpResponse',
  },
  {
    id: 'tools:usage',
    name: 'Workspace tool usage',
    summary: 'Show workspace managed tool usage and billing ledger',
    scope: 'read',
    idempotent: true,
    args: [
      { name: 'days', type: 'number', description: 'Trailing window in days (default 30).' },
      { name: 'output', type: 'string', cliOnly: true, description: 'Output format: text, table, or json.' },
    ],
    examples: ['tools usage', 'tools usage --days 30 --output json'],
    http: { method: 'GET', path: '/api/workspace/tools/usage', query: ['days'] },
    outputShape: 'WorkspaceToolsUsageResponse',
  },

  // ── Capability discovery (local; prints this registry) ──────────────
  {
    id: 'verbs',
    name: 'Verb registry',
    summary: 'Print the verb registry (use --json for machine-readable catalog)',
    scope: 'read',
    idempotent: true,
    local: true,
    args: [
      { name: 'json', type: 'boolean', cliOnly: true, description: 'Print the full registry as JSON.' },
      { name: 'output', type: 'string', cliOnly: true, description: 'Output format: text or json.' },
    ],
    examples: ['verbs --json'],
    outputShape: 'void',
  },
];
