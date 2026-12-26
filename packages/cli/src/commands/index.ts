// src/commands/index.ts
//
// Catalog-as-data: each command is a row. Adding a new command = appending
// to this array. Dispatch reads `path` and routes; never switch on name.
//
// Agent-readable help (C4 / KEH-118): every command carries `examples`
// (>=1 - enforced by help.test.ts) and its flags/positionals carry a type
// (`string` | `number` | `bool` | `string[]`) so `arcops <verb> --help` can
// show an agent what each argument takes without reading source. A bare
// string entry (e.g. `'output'`) defaults to type `string`.

import * as action from './action';
import * as attribution from './attribution';
import * as audit from './audit';
import * as auth from './auth';
import * as authority from './authority';
import * as campaign from './campaign';
import * as channel from './channel';
import * as customer from './customer';
import * as daemon from './daemon';
import * as directory from './directory';
import * as facts from './facts';
import * as funnel from './funnel';
import * as geo from './geo';
import * as gsc from './gsc';
import * as growth from './growth';
import * as inbox from './inbox';
import * as invite from './invite';
import * as integration from './integration';
import * as issue from './issue';
import * as org from './org';
import * as overview from './overview';
import * as profile from './profile';
import * as revenue from './revenue';
import * as search from './search';
import * as seo from './seo';
import * as site from './site';
import * as social from './social';
import * as template from './template';
import * as tools from './tools';
import * as traffic from './traffic';
import * as verbsCmd from './verbs';
import * as webhook from './webhook';
import type { VerbScope } from '../verbs/registry';
import { VERBS } from '../verbs/registry';
import { generateCommandDefs } from '../verbs/to-cli';

export type CommandHandler = (args: Record<string, string>) => Promise<void> | void;

export type FlagType = 'string' | 'number' | 'bool' | 'string[]';

// A flag is either a bare name (defaults to `string`) or `{ name, type }` for
// non-string flags. `bool` = a switch that takes no value; `string[]` = a
// repeatable flag (`--attach`); `number` = numeric value (`--days`, `--limit`).
export type FlagSpec = string | { name: string; type?: FlagType };

export type PositionalSpec = string | { name: string; type?: 'string' | 'number' };

export type CommandDef = {
  path: string[];           // e.g. ['auth', 'login']
  summary: string;
  flags?: FlagSpec[];         // documented option names (with optional type)
  positional?: PositionalSpec[];  // documented positional names (with optional type)
  examples?: string[];        // >=1 example invocation, without the `arcops ` prefix
  handler: CommandHandler;
  // C2/KEH-150: scope badge source for --help (design §7.2). Present on
  // generated commands (from the registry); legacy hand-written entries leave
  // it unset. Non-enforced for local verbs (design §5.1).
  scope?: VerbScope;
  // KEH-179: longer prose carried from the registry verb's `description` into
  // `--help` (Details section) and SKILL.md. Only generated commands carry it;
  // the consistency test does not compare it (flags/positionals/summary/examples
  // only), so legacy hand-written entries leave it unset.
  description?: string;
};

// Accessors that normalize bare-string specs to `{ name, type }` for renderers.
export function flagName(f: FlagSpec): string {
  return typeof f === 'string' ? f : f.name;
}
export function flagType(f: FlagSpec): FlagType {
  return typeof f === 'string' ? 'string' : f.type ?? 'string';
}
export function positionalName(p: PositionalSpec): string {
  return typeof p === 'string' ? p : p.name;
}
export function positionalType(p: PositionalSpec): 'string' | 'number' {
  return typeof p === 'string' ? 'string' : p.type ?? 'string';
}

export const COMMANDS: CommandDef[] = [
  { path: ['auth', 'login'],  summary: 'Save API token to ~/.arcops/credentials.json',
    flags: ['--token', '--api'],
    examples: ['auth login --token ts_abc123'],
    handler: (a) => auth.login({ token: a.token, api: a.api, workspace: a.workspace }) },
  { path: ['auth', 'status'], summary: 'Show current auth state',
    flags: ['--output'],
    examples: ['auth status --output json'],
    handler: (a) => auth.status({ token: a.token, api: a.api, workspace: a.workspace, output: a.output }) },
  { path: ['auth', 'logout'], summary: 'Clear stored credentials',
    examples: ['auth logout'],
    handler: (a) => auth.logout({ workspace: a.workspace }) },
  { path: ['site', 'ls'], summary: 'List all sites',
    flags: ['--output'],
    examples: ['site ls'],
    handler: (a) => site.ls(a) },
  { path: ['overview'], summary: 'Show overview analytics',
    flags: ['--output', { name: '--days', type: 'number' }],
    examples: ['overview --days 30'],
    handler: (a) => overview.overview({ token: a.token, api: a.api, workspace: a.workspace, output: a.output, days: a.days }) },
  { path: ['site', 'show'], summary: 'Show a single site',
    positional: ['site'],
    flags: ['--output'],
    examples: ['site show acme.com'],
    handler: (a) => site.show(a) },
  { path: ['site', 'profile'], summary: 'Show the site marketing profile',
    positional: ['site'],
    flags: ['--output'],
    examples: ['site profile acme.com'],
    handler: (a) => profile.show({ site: a.site, token: a.token, api: a.api, workspace: a.workspace, output: a.output }) },
  { path: ['site', 'submissions'], summary: 'Show directory submission status (deprecated: use authority placement ls)',
    positional: ['site'],
    flags: ['--output'],
    examples: ['site submissions acme.com'],
    handler: (a) => directory.submissions({ site: a.site, workspace: a.workspace, token: a.token, api: a.api, output: a.output }) },
  { path: ['site', 'create'], summary: 'Create a site in your org',
    positional: ['domain'],
    flags: ['--name', '--output'],
    examples: ['site create acme.com', 'site create acme.com --name Acme'],
    handler: (a) => site.create(a) },
  { path: ['site', 'onboard'], summary: 'Show tiered onboarding status and next steps for a site',
    positional: ['site'],
    flags: ['--output'],
    examples: ['site onboard acme.com', 'site onboard acme.com --output json'],
    handler: (a) => site.onboard(a) },
  { path: ['site', 'move'], summary: 'Move a site to another organization (human-admin only)',
    positional: ['site'],
    flags: ['--to-org', { name: '--yes', type: 'bool' }, '--output'],
    examples: ['site move acme.com --to-org examplepartner --yes'],
    handler: (a) => site.move(a) },
  { path: ['directory', 'ls'], summary: 'List the global directory catalog',
    flags: ['--output'],
    examples: ['directory ls'],
    handler: (a) => directory.ls({ token: a.token, api: a.api, workspace: a.workspace, output: a.output }) },
  { path: ['revenue'], summary: 'Show revenue analytics',
    positional: ['site'],
    flags: ['--output', { name: '--days', type: 'number' }, '--group-by'],
    examples: ['revenue acme.com --days 30'],
    handler: (a) => revenue.revenue({ site: a.site, days: a.days, group_by: a.group_by, token: a.token, api: a.api, workspace: a.workspace, output: a.output }) },
  { path: ['traffic'], summary: 'Show traffic analytics',
    positional: ['site'],
    flags: ['--output', { name: '--days', type: 'number' }, '--group-by'],
    examples: ['traffic acme.com --days 7 --group-by day'],
    handler: (a) => traffic.traffic({ site: a.site, days: a.days, group_by: a.group_by, token: a.token, api: a.api, workspace: a.workspace, output: a.output }) },
  { path: ['campaign', 'ls'], summary: 'List campaigns for a site',
    positional: ['site'],
    flags: ['--output'],
    examples: ['campaign ls acme.com'],
    handler: (a) => campaign.ls({ site: a.site, token: a.token, api: a.api, workspace: a.workspace, output: a.output }) },
  { path: ['campaign', 'show'], summary: 'Show a campaign',
    positional: ['site', { name: 'id', type: 'number' }],
    flags: ['--output'],
    examples: ['campaign show acme.com 42'],
    handler: (a) => campaign.show({ site: a.site, id: a.id, token: a.token, api: a.api, workspace: a.workspace, output: a.output }) },
  { path: ['campaign', 'create'], summary: 'Create tracked campaign URL',
    positional: ['site'],
    flags: ['--source', '--medium', '--campaign', '--term', '--content', '--dest', '--name', '--output'],
    examples: ['campaign create acme.com --source newsletter --campaign july --dest https://acme.com/july'],
    handler: (a) => campaign.create({ site: a.site, source: a.source, medium: a.medium, campaign: a.campaign, term: a.term, content: a.content, dest: a.dest, name: a.name, token: a.token, api: a.api, workspace: a.workspace, output: a.output }) },
  { path: ['funnel', 'ls'], summary: 'List funnels for a site',
    positional: ['site'],
    flags: ['--output'],
    examples: ['funnel ls acme.com'],
    handler: (a) => funnel.ls({ site: a.site, token: a.token, api: a.api, workspace: a.workspace, output: a.output }) },
  { path: ['funnel', 'show'], summary: 'Show a funnel',
    positional: ['site', { name: 'id', type: 'number' }],
    flags: ['--output'],
    examples: ['funnel show acme.com 3'],
    handler: (a) => funnel.show({ site: a.site, id: a.id, token: a.token, api: a.api, workspace: a.workspace, output: a.output }) },
  { path: ['funnel', 'create'], summary: 'Create a conversion funnel for a site',
    positional: ['site'],
    flags: ['--label', '--steps', '--notes', '--output'],
    examples: ['funnel create acme.com --label "Signup to Paid" --steps "pageview:/,event:signup,event:checkout_completed"'],
    handler: (a) => funnel.create({ site: a.site, label: a.label, steps: a.steps, notes: a.notes, token: a.token, api: a.api, workspace: a.workspace, output: a.output }) },
  { path: ['funnel', 'suggest'], summary: 'Suggest starter funnels from observed site events and entry pages',
    positional: ['site'],
    flags: [{ name: '--days', type: 'number' }, '--output'],
    examples: ['funnel suggest acme.com', 'funnel suggest acme.com --days 30 --output json'],
    handler: (a) => funnel.suggest({ site: a.site, days: a.days, token: a.token, api: a.api, workspace: a.workspace, output: a.output }) },
  { path: ['gsc', 'query'], summary: 'GSC top queries (use --page to verify cannibalization)',
    positional: ['site'], flags: [{ name: '--days', type: 'number' }, { name: '--limit', type: 'number' }, '--page', '--output'],
    examples: ['gsc query acme.com --days 28 --limit 50'],
    handler: (a) => gsc.query({ site: a.site, days: a.days, limit: a.limit, page: a.page, token: a.token, api: a.api, workspace: a.workspace, output: a.output }) },
  { path: ['gsc', 'page'], summary: 'GSC top pages',
    positional: ['site'], flags: [{ name: '--days', type: 'number' }, { name: '--limit', type: 'number' }, '--output'],
    examples: ['gsc page acme.com --limit 20'],
    handler: (a) => gsc.page({ site: a.site, days: a.days, limit: a.limit, token: a.token, api: a.api, workspace: a.workspace, output: a.output }) },
  { path: ['gsc', 'country'], summary: 'GSC top countries',
    positional: ['site'], flags: [{ name: '--days', type: 'number' }, { name: '--limit', type: 'number' }, '--output'],
    examples: ['gsc country acme.com --days 28'],
    handler: (a) => gsc.country({ site: a.site, days: a.days, limit: a.limit, token: a.token, api: a.api, workspace: a.workspace, output: a.output }) },
  { path: ['gsc', 'anomalies'], summary: 'Check deterministic 7d-vs-28d GSC drops and URL indexability anomalies',
    positional: ['site'],
    flags: [
      { name: '--drop-pct', type: 'number' },
      { name: '--min-clicks', type: 'number' },
      { name: '--min-impressions', type: 'number' },
      { name: '--no-url-check', type: 'bool' },
      '--output',
    ],
    examples: ['gsc anomalies acme.com', 'gsc anomalies acme.com --drop-pct 30 --output json'],
    handler: (a) => gsc.anomalies(a) },
  { path: ['gsc', 'sitemaps'], summary: 'Show GSC sitemap status, submitted/indexed counts, and errors',
    positional: ['site'],
    flags: ['--output'],
    examples: ['gsc sitemaps acme.com', 'gsc sitemaps acme.com --output json'],
    handler: (a) => gsc.sitemaps({ site: a.site, token: a.token, api: a.api, workspace: a.workspace, output: a.output }) },
  { path: ['gsc', 'index-health'], summary: 'Show stratified GSC URL Inspection index health and coverage breakdown',
    positional: ['site'],
    flags: ['--output'],
    examples: ['gsc index-health acme.com', 'gsc index-health acme.com --output json'],
    handler: (a) => gsc.indexHealth({ site: a.site, token: a.token, api: a.api, workspace: a.workspace, output: a.output }) },
  { path: ['integration', 'ls'], summary: 'List integration grants, bindings, and effective routes',
    flags: ['--site', '--output'],
    examples: ['integration ls', 'integration ls --site acme.com'],
    handler: (a) => integration.ls(a) },
  { path: ['integration', 'doctor'], summary: 'Read a cached Integration Doctor snapshot',
    positional: ['provider'], flags: ['--grant', '--site', '--output'],
    examples: ['integration doctor email', 'integration doctor search-console --site acme.com', 'integration doctor bing --grant bing_abc123'],
    handler: (a) => integration.doctor({ ...a, provider: a.provider }) },
  { path: ['customer', 'ls'], summary: 'List customers',
    positional: ['site'], flags: ['--output'],
    examples: ['customer ls acme.com'],
    handler: (a) => customer.ls({ site: a.site, 'min-ltv': a['min-ltv'], token: a.token, api: a.api, workspace: a.workspace, output: a.output }) },
  { path: ['attribution', 'diag'], summary: 'Attribution coverage health for a site',
    positional: ['site'], flags: ['--output'],
    examples: ['attribution diag acme.com'],
    handler: (a) => attribution.diag({ site: a.site, token: a.token, api: a.api, workspace: a.workspace, output: a.output }) },
  { path: ['attribution', 'backfill'], summary: 'Retroactive first-touch UTM for unattributed customers',
    positional: ['site'], flags: [{ name: '--limit', type: 'number' }, { name: '--all', type: 'bool' }, '--output'],
    examples: ['attribution backfill acme.com --all'],
    handler: (a) => attribution.backfill({ site: a.site, limit: a.limit, all: a.all, token: a.token, api: a.api, workspace: a.workspace, output: a.output }) },

  // ── Inbox lifecycle (read / snooze / assign / archive / draft / reply) ──
  { path: ['inbox', 'ls'], summary: 'List inbox threads (cursor-paginated via --cursor)',
    positional: ['site'],
    flags: [{ name: '--unread', type: 'bool' }, '--status', '--channel', '--assignee', { name: '--unassigned', type: 'bool' }, '--from', '--search', { name: '--limit', type: 'number' }, '--cursor', '--output'],
    examples: ['inbox ls acme.com --unread --limit 50', 'inbox ls acme.com --channel telegram', 'inbox ls acme.com --cursor <next_cursor>'],
    handler: (a) => inbox.ls(a) },
  { path: ['inbox', 'search'], summary: 'Search thread subjects across all sites (subject match)',
    positional: ['term'],
    flags: ['--status', { name: '--unread', type: 'bool' }, { name: '--limit', type: 'number' }, '--output'],
    examples: ['inbox search exampleco', 'inbox search pricing --unread --limit 20'],
    handler: (a) => inbox.search(a) },
  { path: ['inbox', 'show'], summary: 'Show thread + messages (does not mark read; use `inbox read`)',
    positional: ['site', { name: 'thread-id', type: 'number' }],
    flags: [{ name: '--full', type: 'bool' }, { name: '--with-context', type: 'bool' }, '--output'],
    examples: ['inbox show acme.com 123', 'inbox show acme.com 123 --full --with-context --output json'],
    handler: (a) => inbox.show(a) },
  { path: ['inbox', 'read'], summary: 'Mark thread as read (clears unread_for_ops)',
    positional: ['site', { name: 'thread-id', type: 'number' }],
    examples: ['inbox read acme.com 123'],
    handler: (a) => inbox.read(a) },
  { path: ['inbox', 'snooze'], summary: 'Snooze thread until --until (3d / tomorrow / ISO)',
    positional: ['site', { name: 'thread-id', type: 'number' }], flags: ['--until'],
    examples: ['inbox snooze acme.com 123 --until 3d'],
    handler: (a) => inbox.snooze(a) },
  { path: ['inbox', 'assign'], summary: 'Assign thread to operator email',
    positional: ['site', { name: 'thread-id', type: 'number' }], flags: ['--to'],
    examples: ['inbox assign acme.com 123 --to ops@acme.com'],
    handler: (a) => inbox.assign(a) },
  { path: ['inbox', 'unassign'], summary: 'Clear thread assignee',
    positional: ['site', { name: 'thread-id', type: 'number' }],
    examples: ['inbox unassign acme.com 123'],
    handler: (a) => inbox.unassign(a) },
  { path: ['inbox', 'archive'], summary: 'Archive (close) an inbox thread',
    positional: ['site', { name: 'thread-id', type: 'number' }],
    examples: ['inbox archive acme.com 123'],
    handler: (a) => inbox.archive(a) },
  { path: ['inbox', 'unarchive'], summary: 'Reopen a closed thread',
    positional: ['site', { name: 'thread-id', type: 'number' }],
    examples: ['inbox unarchive acme.com 123'],
    handler: (a) => inbox.unarchive(a) },
  { path: ['inbox', 'spam'], summary: 'Mark an inbox thread as spam (undo: inbox unarchive)',
    positional: ['site', { name: 'thread-id', type: 'number' }],
    examples: ['inbox spam acme.com 123'],
    handler: (a) => inbox.spam(a) },
  { path: ['inbox', 'block'], summary: 'Block a sender email or @domain and mark its threads spam (workspace admin)',
    positional: ['site', 'pattern'],
    flags: [{ name: '--keep-existing', type: 'bool' }, '--output'],
    examples: ['inbox block acme.com phisher@evil.example', 'inbox block acme.com @evil.example --keep-existing'],
    handler: (a) => inbox.block(a) },
  { path: ['inbox', 'unblock'], summary: 'Remove a sender email or @domain from the blocklist (workspace admin)',
    positional: ['site', 'pattern'],
    flags: ['--output'],
    examples: ['inbox unblock acme.com @evil.example'],
    handler: (a) => inbox.unblock(a) },
  { path: ['inbox', 'blocklist'], summary: 'List blocked sender patterns for a site',
    positional: ['site'],
    flags: ['--output'],
    examples: ['inbox blocklist acme.com'],
    handler: (a) => inbox.blocklist(a) },
  { path: ['inbox', 'reply'], summary: 'Queue reply (send scope; preview + typed-confirm unless --yes)',
    positional: ['site', { name: 'thread-id', type: 'number' }],
    flags: ['--body', '--body-file', '--template', { name: '--attach', type: 'string[]' }, { name: '--quote', type: 'bool' }, { name: '--reply-all', type: 'bool' }, { name: '--yes', type: 'bool' }, { name: '--dry-run', type: 'bool' }, '--idempotency-key', '--output'],
    examples: ['inbox reply acme.com 123 --body "Thanks for reaching out." --yes'],
    handler: (a) => inbox.reply(a) },
  { path: ['inbox', 'send'], summary: 'Queue a new email - creates a fresh thread (send scope)',
    positional: ['site'],
    flags: ['--to', '--cc', '--subject', '--from', '--body', '--body-file', '--template', { name: '--attach', type: 'string[]' }, { name: '--yes', type: 'bool' }, { name: '--dry-run', type: 'bool' }, '--output', '--idempotency-key'],
    examples: ['inbox send acme.com --to jane@example.com --subject "Hello" --body "Hi Jane" --yes'],
    handler: (a) => inbox.send(a) },
  { path: ['inbox', 'delivery', 'show'], summary: 'Show durable outbound delivery state',
    positional: ['site', 'delivery-id'], flags: ['--output'],
    examples: ['inbox delivery show acme.com idl_123'],
    handler: (a) => inbox.delivery.show(a) },
  { path: ['inbox', 'delivery', 'retry'], summary: 'Retry a failed delivery or explicitly retry an uncertain delivery (send scope)',
    positional: ['site', 'delivery-id'], flags: [{ name: '--confirm-duplicate-risk', type: 'bool' }, { name: '--yes', type: 'bool' }, '--output'],
    examples: ['inbox delivery retry acme.com idl_123 --yes'],
    handler: (a) => inbox.delivery.retry(a) },
  { path: ['inbox', 'draft', 'create'], summary: 'Save a draft reply',
    positional: ['site', { name: 'thread-id', type: 'number' }],
    flags: ['--body', '--body-file', '--template', { name: '--quote', type: 'bool' }],
    examples: ['inbox draft create acme.com 123 --body "Drafting a reply."'],
    handler: (a) => inbox.draft.create(a) },
  { path: ['inbox', 'draft', 'ls'], summary: 'List pending drafts on a thread',
    positional: ['site', { name: 'thread-id', type: 'number' }], flags: ['--output'],
    examples: ['inbox draft ls acme.com 123'],
    handler: (a) => inbox.draft.ls(a) },
  { path: ['inbox', 'draft', 'show'], summary: 'Print a draft body',
    positional: ['site', { name: 'thread-id', type: 'number' }, { name: 'draft-id', type: 'number' }], flags: ['--output'],
    examples: ['inbox draft show acme.com 123 5'],
    handler: (a) => inbox.draft.show(a) },
  { path: ['inbox', 'draft', 'send'], summary: 'Queue a draft as an outbound reply (send scope)',
    positional: ['site', { name: 'thread-id', type: 'number' }, { name: 'draft-id', type: 'number' }], flags: [{ name: '--yes', type: 'bool' }, '--idempotency-key'],
    examples: ['inbox draft send acme.com 123 5 --yes'],
    handler: (a) => inbox.draft.send(a) },
  { path: ['inbox', 'draft', 'approve'], summary: 'Approve (and optionally send) a draft with safety checks (send scope)',
    positional: ['site', { name: 'thread-id', type: 'number' }, { name: 'draft-id', type: 'number' }],
    flags: ['--body', '--body-file', { name: '--no-send', type: 'bool' }, { name: '--yes', type: 'bool' }, '--idempotency-key', '--output'],
    examples: ['inbox draft approve acme.com 123 5 --yes', 'inbox draft approve acme.com 123 5 --no-send'],
    handler: (a) => inbox.draft.approve(a) },
  { path: ['inbox', 'draft', 'reject'], summary: 'Reject a pending draft',
    positional: ['site', { name: 'thread-id', type: 'number' }, { name: 'draft-id', type: 'number' }],
    flags: ['--reason', '--output'],
    examples: ['inbox draft reject acme.com 123 5 --reason "Exposes internal details"'],
    handler: (a) => inbox.draft.reject(a) },
  { path: ['inbox', 'draft', 'rm'], summary: 'Discard a draft',
    positional: ['site', { name: 'thread-id', type: 'number' }, { name: 'draft-id', type: 'number' }],
    examples: ['inbox draft rm acme.com 123 5'],
    handler: (a) => inbox.draft.rm(a) },

  // ── Templates (~/.arcops/templates/<name>.md) ──
  { path: ['template', 'ls'], summary: 'List reply templates in ~/.arcops/templates',
    flags: ['--output'],
    examples: ['template ls'],
    handler: (a) => template.ls({ output: a.output }) },
  { path: ['template', 'show'], summary: 'Print a template body',
    positional: ['name'], flags: ['--output'],
    examples: ['template show welcome'],
    handler: (a) => template.show({ name: a.name, output: a.output }) },
  { path: ['template', 'edit'], summary: 'Open template in $EDITOR (creates if missing)',
    positional: ['name'],
    examples: ['template edit welcome'],
    handler: (a) => template.edit({ name: a.name }) },

  // ── Product identity → Stripe link ──
  { path: ['growth', 'identity', 'upsert'], summary: 'Upsert product user/account identity and trusted Stripe link',
    positional: ['site'],
    flags: ['--user-id', '--email', '--user-traits', '--account-id', '--account-name', '--plan', '--role', '--account-traits', '--visitor-id', '--session-id', '--stripe-customer-id', '--idempotency-key', '--output'],
    examples: ['growth identity upsert acme.com --user-id usr_123 --account-id acct_456 --email founder@example.com'],
    handler: (a) => growth.identity.upsert(a) },

  // ── Capability discovery (C2/KEH-150, design §5.3) ──
  { path: ['verbs'], summary: 'Print the verb registry (use --json for machine-readable catalog)',
    flags: [{ name: '--json', type: 'bool' }, '--output'],
    examples: ['verbs --json'],
    handler: (a) => verbsCmd.verbs({ json: a.json, output: a.output }) },

  // ── Audit (§8.3.2 ③: what did my agent do for this site) ──
  { path: ['audit', 'ls'], summary: 'Show send/write scope operations for a site (what agents did)',
    positional: ['site'], flags: [{ name: '--limit', type: 'number' }, '--output'],
    examples: ['audit ls acme.com', 'audit ls acme.com --limit 50 --output json'],
    handler: (a) => audit.ls({ site: a.site, limit: a.limit, token: a.token, api: a.api, workspace: a.workspace, output: a.output }) },

  // ── Invite administration (KEH-179 / INV-2; hits arcops-server wrap routes) ──
  { path: ['invite', 'create'], summary: 'Create an invite code (plaintext shown once)',
    flags: ['--email', '--org-name', { name: '--max-uses', type: 'number' }, '--expires', '--note', '--output'],
    examples: ['invite create --email jane@example.com --org-name "Acme Inc" --note "Q3 onboarding"'],
    handler: (a) => invite.create({ email: a.email, org_name: a.org_name, max_uses: a.max_uses, expires: a.expires, note: a.note, token: a.token, api: a.api, workspace: a.workspace, output: a.output }) },
  { path: ['invite', 'ls'], summary: 'List invite codes (code plaintext never shown)',
    flags: ['--status', '--output'],
    examples: ['invite ls', 'invite ls --status pending'],
    handler: (a) => invite.ls({ status: a.status, token: a.token, api: a.api, workspace: a.workspace, output: a.output }) },
  { path: ['invite', 'revoke'], summary: 'Revoke an invite code (idempotent)',
    positional: ['id'], flags: ['--output'],
    examples: ['invite revoke abc123'],
    handler: (a) => invite.revoke({ id: a.id, token: a.token, api: a.api, workspace: a.workspace, output: a.output }) },
  { path: ['invite', 'stats'], summary: 'Aggregate invite-code counts by status',
    flags: ['--output'],
    examples: ['invite stats'],
    handler: (a) => invite.stats({ token: a.token, api: a.api, workspace: a.workspace, output: a.output }) },

  // ── Organization administration (KEH-198; hits arcops-server #35 wrap routes) ──
  { path: ['org', 'ls'], summary: 'List orgs you own or admin',
    flags: ['--output'],
    examples: ['org ls'],
    handler: (a) => org.ls({ token: a.token, api: a.api, workspace: a.workspace, output: a.output }) },
  { path: ['org', 'create'], summary: 'Create an org with you as owner (human-admin only)',
    flags: ['--name', '--slug', '--output'],
    examples: ['org create --name "Acme Inc"', 'org create --name "Acme Inc" --slug acme'],
    handler: (a) => org.create({ name: a.name, slug: a.slug, token: a.token, api: a.api, workspace: a.workspace, output: a.output }) },
  { path: ['facts', 'show'], summary: 'Show Product Fact Sheet (derived facts and policy cards)',
    positional: ['site'],
    flags: ['--output'],
    examples: ['facts show acme.com', 'facts show acme.com --output json'],
    handler: (a) => facts.show(a) },
  { path: ['facts', 'push'], summary: 'Push auto-derived facts from a JSON or Markdown file',
    positional: ['site'],
    flags: ['--file', '--commit', '--output'],
    examples: ['facts push acme.com --file facts.json --commit abc1234'],
    handler: (a) => facts.push(a) },
  { path: ['daemon'], summary: 'Run sandboxed local agent daemon for draft_reply and optional fix_issue jobs',
    flags: [
      { name: '--once', type: 'bool' },
      '--driver',
      { name: '--poll-ms', type: 'number' },
      '--diag-cmd',
      '--sandbox',
      { name: '--allow-non-runtime-key', type: 'bool' },
      '--token-file',
      '--runtime-uid',
      { name: '--coding', type: 'bool' },
      { name: '--coding-only', type: 'bool' },
      { name: '--repo', type: 'string[]' },
      '--repos-file',
      { name: '--max-turns', type: 'number' },
      { name: '--coding-timeout', type: 'number' },
      { name: '--allow-shared-dispatch', type: 'bool' },
      '--output',
    ],
    examples: [
      'daemon --once --driver auto',
      'daemon --driver claude --poll-ms 5000 --sandbox auto',
      'daemon --coding --repo acme.com=/path/to/acme --max-turns 25',
    ],
    handler: (a) => daemon.run(a) },

  // ── Ops issues (Gear 1 local agent triage & fix loop) ───────────────
  { path: ['issue', 'ls'], summary: 'List workspace ops issues',
    flags: ['--site', '--status', '--kind', '--severity', { name: '--limit', type: 'number' }, '--output'],
    examples: ['issue ls', 'issue ls --status attention --output json', 'issue ls --site acme.com --severity critical'],
    handler: (a) => issue.ls(a) },
  { path: ['issue', 'show'], summary: 'Show an ops issue and its handoff prompt',
    positional: ['issueId'],
    flags: ['--output'],
    examples: ['issue show 42', 'issue show 42 --output json'],
    handler: (a) => issue.show(a) },
  { path: ['issue', 'claim'], summary: 'Claim an ops issue for local agent work',
    positional: ['issueId'],
    flags: ['--label', '--output'],
    examples: ['issue claim 42', 'issue claim 42 --label claude-maco'],
    handler: (a) => issue.claim(a) },
  { path: ['issue', 'submit'], summary: 'Submit a fix (PR URL / note) for an ops issue',
    positional: ['issueId'],
    flags: ['--pr', '--note', { name: '--no-verify', type: 'bool' }, { name: '--resolve', type: 'bool' }, '--output'],
    examples: ['issue submit 42 --pr https://github.com/org/repo/pull/12 --note "Fixed canonical tag"', 'issue submit 42 --resolve'],
    handler: (a) => issue.submit(a) },
  { path: ['issue', 'verify'], summary: 'Run verification probe on an ops issue',
    positional: ['issueId'],
    flags: ['--output'],
    examples: ['issue verify 42', 'issue verify 42 --output json'],
    handler: (a) => issue.verify(a) },
  { path: ['issue', 'dismiss'], summary: 'Dismiss or snooze an ops issue',
    positional: ['issueId'],
    flags: ['--reason', { name: '--snooze', type: 'number' }, '--output'],
    examples: ['issue dismiss 42 --snooze 24 --reason "Waiting on DNS propagation"', 'issue dismiss 42 --reason "False positive"'],
    handler: (a) => issue.dismiss(a) },
  { path: ['issue', 'create'], summary: 'Create an ops issue for a site',
    positional: ['site'],
    flags: ['--title', '--summary', '--kind', '--severity', '--fingerprint', '--verification-mode', '--output'],
    examples: ['issue create acme.com --title "Pricing page 404" --summary "GET /pricing returned 404" --severity critical'],
    handler: (a) => issue.create(a) },

  // ── Authority & SEO managed tools (Track 2) ─────────────────────────
  { path: ['authority', 'snapshot'], summary: 'Show latest authority & backlink snapshot (pass --refresh to fetch live)',
    positional: ['site'],
    flags: [{ name: '--refresh', type: 'bool' }, '--output'],
    examples: ['authority snapshot acme.com', 'authority snapshot acme.com --refresh --output json'],
    handler: (a) => authority.snapshot(a) },
  { path: ['authority', 'broken'], summary: 'List verified broken backlink targets from authority snapshot',
    positional: ['site'],
    flags: ['--output'],
    examples: ['authority broken acme.com', 'authority broken acme.com --output json'],
    handler: (a) => authority.broken(a) },
  { path: ['authority', 'placement', 'ls'], summary: 'List authority placements and unclaimed channels for a site',
    positional: ['site'],
    flags: ['--status', '--output'],
    examples: ['authority placement ls acme.com', 'authority placement ls acme.com --status live --output json'],
    handler: (a) => authority.placement.ls(a) },
  { path: ['authority', 'placement', 'upsert'], summary: 'Create or update one or more authority placements',
    positional: ['site'],
    flags: [
      '--kind',
      '--domain',
      '--title',
      '--key',
      '--listing-url',
      { name: '--target-url', type: 'string[]' },
      '--status',
      '--link-rel',
      { name: '--cost-cents', type: 'number' },
      { name: '--badge-required', type: 'bool' },
      '--follow-up-at',
      '--owner-channel',
      '--notes',
      '--file',
      { name: '--verify', type: 'bool' },
      '--output',
    ],
    examples: [
      'authority placement upsert acme.com --kind directory --domain saashub.com --title SaaSHub --listing-url https://saashub.com/acme',
      'authority placement upsert acme.com --file placements.json --verify',
    ],
    handler: (a) => authority.placement.upsert(a) },
  { path: ['authority', 'placement', 'verify'], summary: 'Run live verification probes on authority placements',
    positional: ['site'],
    flags: ['--ids', '--output'],
    examples: ['authority placement verify acme.com', 'authority placement verify acme.com --ids 1,2 --output json'],
    handler: (a) => authority.placement.verify(a) },
  { path: ['authority', 'placement', 'retire'], summary: 'Retire an authority placement by placement key',
    positional: ['site'],
    flags: ['--key', '--output'],
    examples: ['authority placement retire acme.com --key directory:saashub.com'],
    handler: (a) => authority.placement.retire(a) },
  { path: ['seo', 'audit'], summary: 'Show latest site SEO audit snapshot and findings',
    positional: ['site'],
    flags: ['--output'],
    examples: ['seo audit acme.com', 'seo audit acme.com --output json'],
    handler: (a) => seo.audit(a) },
  { path: ['seo', 'keywords'], summary: 'Research keyword demand for seed terms via ToolGateway',
    positional: ['site'],
    flags: ['--seeds', '--country', '--language', '--output'],
    examples: ['seo keywords acme.com --seeds "ai video,video api" --country US --language en'],
    handler: (a) => seo.keywords(a) },
  { path: ['seo', 'serp'], summary: 'Inspect Google organic SERP results for queries via ToolGateway',
    positional: ['site'],
    flags: ['--queries', '--country', '--language', '--output'],
    examples: ['seo serp acme.com --queries "acme pricing,acme review" --country US --language en'],
    handler: (a) => seo.serp(a) },
  { path: ['tools', 'usage'], summary: 'Show workspace managed tool usage and billing ledger',
    flags: [{ name: '--days', type: 'number' }, '--output'],
    examples: ['tools usage', 'tools usage --days 30 --output json'],
    handler: (a) => tools.usage(a) },
  // ── GEO / AEO & Evidence Network (Phase 1 & 2) ──────────────────────
  { path: ['geo', 'overview'], summary: 'Show unified GEO overview (AI referrals, revenue, GSC AI, crawlers, gaps)',
    positional: ['site'],
    flags: [{ name: '--days', type: 'number' }, '--output'],
    examples: ['geo overview acme.com', 'geo overview acme.com --days 30 --output json'],
    handler: (a) => geo.overview(a) },
  { path: ['geo', 'referrals'], summary: 'Break down AI assistant referral sessions and Stripe revenue by engine',
    positional: ['site'],
    flags: [{ name: '--days', type: 'number' }, '--touch', '--output'],
    examples: ['geo referrals acme.com', 'geo referrals acme.com --days 30 --touch first --output json'],
    handler: (a) => geo.referrals(a) },
  { path: ['geo', 'crawlers'], summary: 'Show AI crawler telemetry and latest robots/WAF/llms.txt readiness snapshot',
    positional: ['site'],
    flags: [{ name: '--days', type: 'number' }, '--output'],
    examples: ['geo crawlers acme.com', 'geo crawlers acme.com --days 30 --output json'],
    handler: (a) => geo.crawlers(a) },
  { path: ['geo', 'crawlers', 'probe'], summary: 'Run live AI crawler, robots.txt, WAF, and llms.txt readiness probes',
    positional: ['site'],
    flags: [{ name: '--days', type: 'number' }, '--output'],
    examples: ['geo crawlers probe acme.com', 'geo crawlers probe acme.com --output json'],
    handler: (a) => geo.crawlersProbe(a) },
  { path: ['geo', 'prompts', 'ls'], summary: 'List tracked GEO prompts with rolling 28-day Wilson 95% CI stats',
    positional: ['site'],
    flags: ['--output'],
    examples: ['geo prompts ls acme.com', 'geo prompts ls acme.com --output json'],
    handler: (a) => geo.prompts.ls(a) },
  { path: ['geo', 'prompts', 'add'], summary: 'Add or update a tracked GEO prompt for a site',
    positional: ['site'],
    flags: ['--prompt', '--cluster', '--stage', '--tier', '--cadence', '--engines', '--aliases', '--competitors', '--output'],
    examples: ['geo prompts add acme.com --prompt "best video api" --stage bofu --engines deepseek_search'],
    handler: (a) => geo.prompts.add(a) },
  { path: ['geo', 'prompts', 'rm'], summary: 'Delete a tracked GEO prompt by id',
    positional: ['site', 'prompt_id'],
    flags: ['--output'],
    examples: ['geo prompts rm acme.com 12'],
    handler: (a) => geo.prompts.rm(a) },
  { path: ['geo', 'run'], summary: 'Run metered grounded prompt visibility probes via ToolGateway',
    positional: ['site'],
    flags: [{ name: '--prompt-id', type: 'number' }, '--engines', { name: '--bypass-cache', type: 'bool' }, '--output'],
    examples: ['geo run acme.com', 'geo run acme.com --prompt-id 12 --engines deepseek_search --output json'],
    handler: (a) => geo.run(a) },
  { path: ['geo', 'gaps'], summary: 'List ranked third-party citation gaps or promote one into authority placements',
    positional: ['site'],
    flags: ['--status', { name: '--promote', type: 'number' }, { name: '--limit', type: 'number' }, '--output'],
    examples: ['geo gaps acme.com', 'geo gaps acme.com --promote 7 --output json'],
    handler: (a) => geo.gaps(a) },
  { path: ['geo', 'import-runs'], summary: 'Import external prompt probe captures (JSON) and recompute citation gaps',
    positional: ['site'],
    flags: ['--file', '--output'],
    examples: ['geo import-runs acme.com --file runs.json'],
    handler: (a) => geo.importRuns(a) },

  // ── Social (X studio, media upload, scheduling, articles, metrics) ──
  { path: ['social', 'status'], summary: 'Show X connection status, permissions, and post counts by status',
    positional: ['site'],
    flags: ['--output'],
    examples: ['social status acme.com', 'social status 130 --output json'],
    handler: (a) => social.status(a) },
  { path: ['social', 'ls'], summary: 'List social drafts, scheduled posts, published posts, and articles',
    positional: ['site'],
    flags: ['--status', '--kind', '--output'],
    examples: ['social ls acme.com', 'social ls 130 --status failed --kind post --output json'],
    handler: (a) => social.ls(a) },
  { path: ['social', 'upload'], summary: 'Upload an image, GIF, or MP4 video to R2 for social posts',
    positional: ['site', 'file'],
    flags: ['--output'],
    examples: ['social upload acme.com ./launch.png', 'social upload 130 ./demo.mp4 --output json'],
    handler: (a) => social.upload(a) },
  { path: ['social', 'draft'], summary: 'Create a social post, thread, or X Article draft',
    positional: ['site'],
    flags: [
      { name: '--tweet', type: 'string[]' },
      '--file',
      '--kind',
      '--title',
      '--subtitle',
      '--cover-url',
      '--canonical-url',
      { name: '--media', type: 'string[]' },
      { name: '--alt', type: 'string[]' },
      '--quote',
      '--campaign',
      '--plug',
      { name: '--plug-delay', type: 'number' },
      { name: '--plug-min-likes', type: 'number' },
      '--schedule',
      '--output',
    ],
    examples: [
      'social draft acme.com --tweet "Shipping today" --campaign launch-v2',
      'social draft acme.com --kind x_article --title "Launch Notes" --file article.md',
    ],
    handler: (a) => social.draft(a) },
  { path: ['social', 'schedule'], summary: 'Set or clear scheduled publish time on a social draft (send scope)',
    positional: ['site', 'post-uid'],
    flags: ['--at', { name: '--clear', type: 'bool' }, '--output'],
    examples: [
      'social schedule acme.com sp_123 --at 2026-12-27T14:00:00Z',
      'social schedule acme.com sp_123 --clear',
    ],
    handler: (a) => social.schedule(a) },
  { path: ['social', 'publish'], summary: 'Publish a social draft to X (send scope; preview + confirm unless --yes)',
    positional: ['site', 'post-uid'],
    flags: [{ name: '--yes', type: 'bool' }, '--output'],
    examples: ['social publish acme.com sp_123 --yes'],
    handler: (a) => social.publish(a) },
  { path: ['social', 'mark-published'], summary: 'Mark a social post or X Article as manually published with its X URL',
    positional: ['site', 'post-uid'],
    flags: ['--url', '--output'],
    examples: ['social mark-published acme.com sp_123 --url https://x.com/acme/article/1234567890'],
    handler: (a) => social.markPublished(a) },
  { path: ['social', 'sync'], summary: 'Sync engagement metrics for published social posts',
    positional: ['site'],
    flags: ['--output'],
    examples: ['social sync acme.com', 'social sync 130 --output json'],
    handler: (a) => social.sync(a) },
  { path: ['social', 'preview'], summary: 'Download rendered PNG preview for a social draft tweet',
    positional: ['site', 'post-uid'],
    flags: [
      { name: '--tweet-index', type: 'number' },
      '--theme',
      { name: '--width', type: 'number' },
      { name: '--dpr', type: 'number' },
      '--out',
      '--output',
    ],
    examples: ['social preview acme.com sp_123 --theme dark --width 600 --out preview.png'],
    handler: (a) => social.preview(a) },
  // Search (Bing, IndexNow & Yandex)
  { path: ['bing', 'data'], summary: 'Show Bing Webmaster search performance snapshot for a site',
    positional: ['site'],
    flags: [{ name: '--days', type: 'number' }, '--from', '--to', '--output'],
    examples: ['bing data acme.com --days 30', 'bing data acme.com --output json'],
    handler: (a) => search.bingData(a) },
  { path: ['bing', 'doctor'], summary: 'Check Bing Webmaster integration grant, binding, and health',
    positional: ['site'],
    flags: ['--output'],
    examples: ['bing doctor acme.com', 'bing doctor acme.com --output json'],
    handler: (a) => search.bingDoctor(a) },
  { path: ['bing', 'quota'], summary: 'Show Bing URL submission daily and monthly quota for a site',
    positional: ['site'],
    flags: ['--output'],
    examples: ['bing quota acme.com', 'bing quota acme.com --output json'],
    handler: (a) => search.bingQuota(a) },
  { path: ['indexnow', 'doctor'], summary: 'Check IndexNow credential status and health for a site',
    positional: ['site'],
    flags: ['--output'],
    examples: ['indexnow doctor acme.com', 'indexnow doctor acme.com --output json'],
    handler: (a) => search.indexnowDoctor(a) },
  { path: ['yandex', 'data'], summary: 'Show Yandex Webmaster search snapshot for a site',
    positional: ['site'],
    flags: [{ name: '--days', type: 'number' }, '--from', '--to', { name: '--refresh', type: 'bool' }, '--output'],
    examples: ['yandex data acme.com --days 30', 'yandex data acme.com --refresh --output json'],
    handler: (a) => search.yandexData(a) },
  { path: ['yandex', 'doctor'], summary: 'Check Yandex Webmaster integration grant, binding, and health',
    positional: ['site'],
    flags: ['--output'],
    examples: ['yandex doctor acme.com', 'yandex doctor acme.com --output json'],
    handler: (a) => search.yandexDoctor(a) },
  { path: ['yandex', 'quota'], summary: 'Show Yandex Webmaster recrawl quota for a site',
    positional: ['site'],
    flags: ['--output'],
    examples: ['yandex quota acme.com', 'yandex quota acme.com --output json'],
    handler: (a) => search.yandexQuota(a) },
  // Webhooks & outbound events
  { path: ['webhook', 'ls'], summary: 'List org outbound webhook, Lark, and Slack event destinations',
    flags: ['--output'],
    examples: ['webhook ls', 'webhook ls --output json'],
    handler: (a) => webhook.webhookLs(a) },
  { path: ['webhook', 'show'], summary: 'Show a single outbound event destination (secret is never returned)',
    positional: ['id'],
    flags: ['--output'],
    examples: ['webhook show we_abc123', 'webhook show we_abc123 --output json'],
    handler: (a) => webhook.webhookShow(a) },
  { path: ['webhook', 'create'], summary: 'Create an outbound webhook, Lark, or Slack destination (secret shown once)',
    flags: ['--name', '--url', { name: '--events', type: 'string[]' }, '--transport', '--secret', { name: '--site-filter', type: 'string[]' }, '--output'],
    examples: ['webhook create --name "Ops Hook" --url https://example.com/hook --events "inbox.*"'],
    handler: (a) => webhook.webhookCreate(a) },
  { path: ['webhook', 'update'], summary: 'Update an event destination, toggle status, or rotate its signing secret',
    positional: ['id'],
    flags: ['--name', '--url', { name: '--events', type: 'string[]' }, { name: '--site-filter', type: 'string[]' }, '--status', { name: '--rotate-secret', type: 'bool' }, '--output'],
    examples: ['webhook update we_abc123 --status active', 'webhook update we_abc123 --rotate-secret'],
    handler: (a) => webhook.webhookUpdate(a) },
  { path: ['webhook', 'delete'], summary: 'Delete an outbound event destination (confirm unless --yes)',
    positional: ['id'],
    flags: [{ name: '--yes', type: 'bool' }, '--output'],
    examples: ['webhook delete we_abc123 --yes'],
    handler: (a) => webhook.webhookDelete(a) },
  { path: ['webhook', 'ping'], summary: 'Send a synchronous test ping event to verify an endpoint end-to-end',
    positional: ['id'],
    flags: ['--output'],
    examples: ['webhook ping we_abc123', 'webhook ping we_abc123 --output json'],
    handler: (a) => webhook.webhookPing(a) },
  { path: ['event', 'ls'], summary: 'List org outbound events (newest first, cursor-paginated)',
    flags: ['--type', '--site', '--since', { name: '--limit', type: 'number' }, '--cursor', '--output'],
    examples: ['event ls --limit 20', 'event ls --type inbox.message.received --site acme.com'],
    handler: (a) => webhook.eventLs(a) },
  { path: ['event', 'show'], summary: 'Show an outbound event envelope and its per-endpoint deliveries',
    positional: ['id'],
    flags: ['--output'],
    examples: ['event show evt_abc123', 'event show evt_abc123 --output json'],
    handler: (a) => webhook.eventShow(a) },
  { path: ['event', 'deliveries'], summary: 'List delivery attempts for a webhook endpoint',
    positional: ['id'],
    flags: ['--status', { name: '--limit', type: 'number' }, '--cursor', '--output'],
    examples: ['event deliveries we_abc123', 'event deliveries we_abc123 --status failed'],
    handler: (a) => webhook.eventDeliveries(a) },
  { path: ['event', 'retry'], summary: 'Re-arm a failed or dead webhook delivery for retry',
    positional: [{ name: 'id', type: 'number' }],
    flags: ['--output'],
    examples: ['event retry 42', 'event retry 42 --output json'],
    handler: (a) => webhook.eventRetry(a) },
  // Actions & billing
  { path: ['action', 'ls'], summary: 'List actions awaiting human approval (approve/reject is browser-admin-only)',
    flags: ['--site', '--status', '--output'],
    examples: ['action ls', 'action ls --site acme.com --output json'],
    handler: (a) => action.ls(a) },
  { path: ['billing', 'status'], summary: 'Show current workspace plan, billing status, and usage summary',
    flags: ['--output'],
    examples: ['billing status', 'billing status --output json'],
    handler: (a) => action.billingStatus(a) },
  // Site snippet
  { path: ['site', 'snippet'], summary: 'Print the /t.js tracking tag and optional Stripe attribution snippet for a site',
    positional: ['site'],
    flags: ['--output'],
    examples: ['site snippet acme.com', 'site snippet acme.com --output json'],
    handler: (a) => site.snippet(a) },
  // Channels
  { path: ['channel', 'email', 'ls'], summary: 'List configured inbound/outbound email channels and effective routing for a site',
    positional: ['site'],
    flags: ['--output'],
    examples: ['channel email ls acme.com', 'channel email ls acme.com --output json'],
    handler: (a) => channel.emailLs(a) },
  { path: ['channel', 'telegram', 'ls'], summary: 'List configured Telegram support bots for a site',
    positional: ['site'],
    flags: ['--output'],
    examples: ['channel telegram ls acme.com', 'channel telegram ls acme.com --output json'],
    handler: (a) => channel.telegramLs(a) },
];

// Top-level noun aliases resolved by dispatch.ts without duplicating entries
// in COMMANDS / VERBS / `arcops verbs --json`.
export const COMMAND_ALIASES: Record<string, string> = {
  issues: 'issue',
};

// ── C2/KEH-150 Phase 2 coexistence (design §6.2) ──────────────────────
// The registry (`VERBS`) is the authoritative verb contract; the generator
// turns it into a `CommandDef[]` that must be structurally equivalent to the
// legacy hand-written `COMMANDS` above. registry-consistency.test.ts asserts
// that equivalence. Both catalogs are mounted in dispatch with generated
// entries taking precedence on path collisions; legacy display order is
// preserved so root help is unchanged apart from the new scope badge.

// Phase 2 handler bridge: generated commands reuse the exact legacy handler
// closures (design §5.1 - handlers stay hand-written). This keeps runtime
// behavior identical while the registry owns command structure. Phase 3 will
// extract handlers into a dedicated module and drop legacy `COMMANDS`.
export const HANDLERS: Record<string, CommandHandler> = {};
for (const c of COMMANDS) HANDLERS[c.path.join(':')] = c.handler;

export const GENERATED_COMMANDS: CommandDef[] = generateCommandDefs(VERBS, HANDLERS);

// Merge generated + legacy. Generated wins on path collision; legacy order is
// kept (so `arcops --help` reads in the same order); generated-only entries
// (none today - `verbs` is in both) append at the end.
export const DISPATCH_COMMANDS: CommandDef[] = mergeByPath(GENERATED_COMMANDS, COMMANDS);

function mergeByPath(generated: CommandDef[], legacy: CommandDef[]): CommandDef[] {
  const genByPath = new Map<string, CommandDef>();
  for (const c of generated) genByPath.set(c.path.join('\0'), c);
  const out: CommandDef[] = [];
  const seen = new Set<string>();
  for (const c of legacy) {
    const key = c.path.join('\0');
    out.push(genByPath.get(key) ?? c);   // generated takes precedence
    seen.add(key);
  }
  for (const c of generated) {
    const key = c.path.join('\0');
    if (!seen.has(key)) { out.push(c); seen.add(key); }
  }
  return out;
}
