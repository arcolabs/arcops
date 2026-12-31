export type TenantResourceKind =
  | 'action'
  | 'agent_job'
  | 'agent_runtime'
  | 'attention_record'
  | 'api_token'
  | 'ba_api_key'
  | 'bing_connection'
  | 'bing_property'
  | 'campaign'
  | 'calendar_item'
  | 'connection'
  | 'stripe_connection'
  | 'context_node'
  | 'draft'
  | 'event'
  | 'event_delivery'
  | 'experiment'
  | 'funnel'
  | 'geo_citation_gap'
  | 'geo_prompt'
  | 'grant'
  | 'inbox_delivery'
  | 'inbox_message'
  | 'inbox_thread'
  | 'employee_thread'
  | 'learned_rule'
  | 'opportunity'
  | 'ops_issue'
  | 'organization'
  | 'receive_address'
  | 'signal'
  | 'site'
  | 'submission'
  | 'discord_bot'
  | 'telegram_bot'
  | 'webhook_endpoint'
  | 'work_card'
  | 'yandex_connection'
  | 'yandex_property';

export type PlatformResourceKind = 'directory' | 'invitation';

export type ManifestParam =
  | { kind: 'tenant_resource'; resource: TenantResourceKind }
  | { kind: 'platform_resource'; resource: PlatformResourceKind }
  | { kind: 'literal'; value: string };

export type RequestResourceLocation = 'query' | 'body';

export type RequestResource = {
  location: RequestResourceLocation;
  field: string;
  resource: TenantResourceKind;
  array?: boolean;
};

export type RequestMethod = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';

// Human-admin routes are intentionally checked in as a separate security
// manifest. Do not derive this list from the production guard text: deleting
// a guard must make the suite fail, not make the test forget the route.
export const HUMAN_ADMIN_ROUTE_METHODS: Readonly<Record<string, readonly RequestMethod[]>> = {
  '/api/sites/$id': ['PUT', 'DELETE'],
  '/api/sites/$id/inbox/blocklist': ['POST'],
  '/api/sites/$id/inbox/decision-policy': ['PATCH'],
  '/api/sites/$id/email/channels/$direction': ['PUT'],
  '/api/sites/$id/email/channels/$direction/disable': ['POST'],
  '/api/sites/$id/email/channels/$direction/health': ['POST'],
  '/api/sites/$id/email/channels/$direction/provision': ['POST'],
  '/api/sites/$id/email/channels/receive/addresses': ['POST'],
  '/api/sites/$id/email/channels/receive/addresses/$addressUid': ['PATCH'],
  '/api/sites/$id/profile': ['PUT'],
  '/api/sites/$id/agent-policy': ['PUT', 'PATCH'],
  '/api/sites/$id/source-mapping': ['PUT'],
  '/api/sites/$id/source-mapping/archive': ['POST'],
  '/api/sites/$id/source-mapping/release-contract': ['POST'],
  '/api/attention-records/$recordUid/resolve': ['POST'],
  '/api/bing/connections/$connectionUid/disconnect': ['POST', 'DELETE'],
  '/api/bing/connections/api-token': ['POST'],
  '/api/bing/connections/connect': ['POST'],
  '/api/stripe/connections': ['POST'],
  '/api/sites/$id/stripe': ['POST', 'PUT', 'DELETE'],
  '/api/sites/$id/payments/ingest': ['DELETE'],
  '/api/settings/integrations/bing/credentials': ['POST', 'DELETE'],
  '/api/sites/$id/bing/link': ['POST'],
  '/api/sites/$id/bing/submit': ['POST'],
  '/api/sites/$id/indexnow/credentials': ['POST', 'DELETE'],
  '/api/sites/$id/indexnow/submit': ['POST'],
  '/api/bing/oauth/callback': ['GET'],
  '/api/yandex/connections/$connectionUid/disconnect': ['POST', 'DELETE'],
  '/api/yandex/connections/api-token': ['POST'],
  '/api/sites/$id/yandex/link': ['POST'],
  '/api/sites/$id/yandex/recrawl': ['POST'],
};

const NAMED_PARAMS: Record<string, ManifestParam> = {
  campaignId: { kind: 'tenant_resource', resource: 'campaign' },
  connectionUid: { kind: 'tenant_resource', resource: 'connection' },
  recordUid: { kind: 'tenant_resource', resource: 'attention_record' },
  deliveryUid: { kind: 'tenant_resource', resource: 'inbox_delivery' },
  direction: { kind: 'literal', value: 'send' },
  addressUid: { kind: 'tenant_resource', resource: 'receive_address' },
  attachmentId: { kind: 'literal', value: 'email-1-0' },
  botId: { kind: 'tenant_resource', resource: 'telegram_bot' },
  draftId: { kind: 'tenant_resource', resource: 'draft' },
  funnelId: { kind: 'tenant_resource', resource: 'funnel' },
  gapId: { kind: 'tenant_resource', resource: 'geo_citation_gap' },
  idx: { kind: 'literal', value: '0' },
  issueId: { kind: 'tenant_resource', resource: 'ops_issue' },
  jobUid: { kind: 'tenant_resource', resource: 'agent_job' },
  messageId: { kind: 'tenant_resource', resource: 'inbox_message' },
  nodeId: { kind: 'tenant_resource', resource: 'context_node' },
  promptId: { kind: 'tenant_resource', resource: 'geo_prompt' },
  provider: { kind: 'literal', value: 'resend' },
  runtimeId: { kind: 'tenant_resource', resource: 'agent_runtime' },
  siteId: { kind: 'tenant_resource', resource: 'site' },
  submissionId: { kind: 'tenant_resource', resource: 'submission' },
  threadId: { kind: 'tenant_resource', resource: 'inbox_thread' },
  threadUid: { kind: 'tenant_resource', resource: 'employee_thread' },
  itemUid: { kind: 'tenant_resource', resource: 'calendar_item' },
  workCardUid: { kind: 'tenant_resource', resource: 'work_card' },
  opportunityUid: { kind: 'tenant_resource', resource: 'opportunity' },
  ruleUid: { kind: 'tenant_resource', resource: 'learned_rule' },
};

const GLOBAL_ID_RESOURCES: Array<[RegExp, TenantResourceKind]> = [
  [/^\/api\/actions\/\$id(?:\/|$)/, 'action'],
  [/^\/api\/auth\/api-keys\/\$id$/, 'ba_api_key'],
  [/^\/api\/auth\/tokens\/\$id$/, 'api_token'],
  [/^\/api\/event-deliveries\/\$id(?:\/|$)/, 'event_delivery'],
  [/^\/api\/events\/\$id$/, 'event'],
  [/^\/api\/webhook-endpoints\/\$id(?:\/|$)/, 'webhook_endpoint'],
];

const PLATFORM_ID_RESOURCES: Array<[RegExp, PlatformResourceKind]> = [
  [/^\/api\/directories\/\$id$/, 'directory'],
  [/^\/api\/invites\/\$id$/, 'invitation'],
];

// Dynamic path params are only one way a caller can smuggle a tenant-owned
// identifier. Keep query/body resource fields in the same checked-in manifest
// so the real-auth suite can replace them with an org-B fixture too.
const REQUEST_RESOURCES: Record<
  string,
  Partial<Record<RequestMethod, readonly RequestResource[]>>
> = {
  '/api/integrations': {
    GET: [{ location: 'query', field: 'site_id', resource: 'site' }],
  },
  '/api/integrations/$provider/doctor': {
    GET: [{ location: 'query', field: 'grant_uid', resource: 'grant' }],
  },
  '/api/sites/$id/integrations/$provider/doctor': {
    GET: [{ location: 'query', field: 'grant_uid', resource: 'grant' }],
  },
  '/api/bing/connections/connect': {
    POST: [{ location: 'body', field: 'site_id', resource: 'site' }],
  },
  '/api/stripe/connections': {
    POST: [],
  },
  '/api/sites/$id/stripe': {
    POST: [{ location: 'body', field: 'connection_uid', resource: 'stripe_connection' }],
    PUT: [{ location: 'body', field: 'connection_uid', resource: 'stripe_connection' }],
  },
  '/api/sites/$id/bing/link': {
    POST: [
      { location: 'body', field: 'connection_uid', resource: 'bing_connection' },
      { location: 'body', field: 'property_uid', resource: 'bing_property' },
    ],
  },
  '/api/sites/$id/bing/properties': {
    GET: [{ location: 'query', field: 'connection_uid', resource: 'bing_connection' }],
  },
  '/api/sites/$id/yandex/link': {
    POST: [
      { location: 'body', field: 'connection_uid', resource: 'yandex_connection' },
      { location: 'body', field: 'property_uid', resource: 'yandex_property' },
    ],
  },
  '/api/sites/$id/yandex/properties': {
    GET: [{ location: 'query', field: 'connection_uid', resource: 'yandex_connection' }],
  },
  '/api/auth/api-keys': {
    GET: [{ location: 'query', field: 'organizationId', resource: 'organization' }],
    POST: [
      { location: 'body', field: 'organizationId', resource: 'organization' },
      { location: 'body', field: 'siteId', resource: 'site' },
    ],
  },
  '/api/auth/api-keys/$id': {
    DELETE: [{ location: 'query', field: 'organizationId', resource: 'organization' }],
  },
  '/api/auth/workspace': {
    PATCH: [{ location: 'body', field: 'organizationId', resource: 'organization' }],
  },
  '/api/auth/workspace/logo': {
    POST: [{ location: 'query', field: 'organizationId', resource: 'organization' }],
  },
  '/api/sites/$id/context/nodes': {
    POST: [{ location: 'body', field: 'parentId', resource: 'context_node' }],
  },
  '/api/sites/$id/context/nodes/$nodeId': {
    PUT: [{ location: 'body', field: 'relatedNodeIds', resource: 'context_node', array: true }],
  },
  '/api/sites/$id/email/channels/$direction': {
    PUT: [{ location: 'body', field: 'connection_uid', resource: 'connection' }],
  },
  '/api/email/connections/$provider/adopt-legacy': {
    POST: [
      { location: 'body', field: 'source_site_id', resource: 'site' },
      { location: 'body', field: 'shared_site_ids', resource: 'site', array: true },
    ],
  },
  '/api/inbox/events': {
    GET: [{ location: 'query', field: 'site', resource: 'site' }],
  },
  '/api/inbox/threads': {
    GET: [{ location: 'query', field: 'site', resource: 'site' }],
  },
  '/api/workspace/issues': {
    GET: [{ location: 'query', field: 'site_id', resource: 'site' }],
    POST: [{ location: 'body', field: 'site_id', resource: 'site' }],
  },
};

const REQUEST_BODY_DEFAULTS: Record<string, Record<string, unknown>> = {
  '/api/actions/$id': { payloadJson: {} },
  '/api/agent/runtimes/heartbeat': {
    runtime_uid: 'rt_cross_tenant_probe',
    machine_name: 'cross-tenant-probe',
  },
  '/api/agent/jobs/claim': { runtime_uid: 'rt_cross_tenant_probe' },
  '/api/agent/jobs/$jobUid/logs': {
    runtime_uid: 'rt_cross_tenant_probe',
    lease_token: 'lease_cross_tenant_probe',
    log_tail: 'probe',
  },
  '/api/agent/jobs/$jobUid/complete': {
    runtime_uid: 'rt_cross_tenant_probe',
    lease_token: 'lease_cross_tenant_probe',
    status: 'failed',
    error_message: 'probe',
  },
  '/api/attention-records/$recordUid/resolve': { resolution: 'dismissed' },
  '/api/auth/api-keys': { name: 'cross-tenant-probe', scope: 'read' },
  '/api/auth/workspace': { name: 'cross-tenant-probe' },
  '/api/stripe/connections': { api_token: 'sk_test_cross_tenant_fixture_token' },
  '/api/sites/$id/stripe': { webhook_secret: 'whsec_cross_tenant_fixture_secret' },
  '/api/sites/$id/payments/ingest': {
    provider: 'oxapay',
    external_charge_id: 'ORD-CROSS-TENANT-PROBE',
    amount_cents: 1000,
  },
  '/api/sites/$id/context/nodes': { kind: 'leaf', title: 'cross-tenant-probe' },
  '/api/sites/$id/context/nodes/$nodeId': { relatedNodeIds: [] },
  '/api/sites/$id/inbox/blocklist': { action: 'block', pattern: 'spam@example.com' },
  '/api/sites/$id/inbox/decision-policy': { profile: 'lead_gen' },
  '/api/sites/$id/email/channels/$direction': { address: 'probe@cross-tenant.test' },
  '/api/sites/$id/email/channels/receive/addresses': { local_part: 'probe' },
  '/api/sites/$id/email/channels/receive/addresses/$addressUid': { desired_enabled: false },
  '/api/sites/$id/inbox/threads/$threadId/reply': { body: 'cross-tenant probe' },
  '/api/sites/$id/inbox/threads/$threadId/snooze': { until: '2099-01-01T00:00:00.000Z' },
  '/api/sites/$id/inbox/threads/$threadId/drafts/$draftId/approve': { body_text: 'probe' },
  '/api/sites/$id/inbox/threads/$threadId/drafts/$draftId/reject': { reason: 'probe' },
  '/api/sites/$id/discord/bots': {
    bot_token: 'MTIzNDU.cross.tenant_probe',
    guild_id: '123456789012345678',
  },
  '/api/sites/$id/discord/bots/$botId': { debounce_secs: 30, max_hold_secs: 90 },
  '/api/sites/$id/discord/bots/$botId/activate': { active: false },
  '/api/sites/$id/discord/moderation/actions': {
    action: 'trust',
    discord_user_id: '999999999999999999',
  },
  '/api/sites/$id/telegram/bots': { bot_token: '12345:cross_tenant_probe' },
  '/api/sites/$id/telegram/bots/$botId': { debounce_secs: 45, max_hold_secs: 120 },
  '/api/sites/$id/telegram/bots/$botId/activate': { active: false },
  '/api/sites/$id/telegram/moderation/actions': { action: 'trust', tg_user_id: 999999 },
  '/api/sites/$id/source-mapping': {
    repository_url: 'https://github.com/arcolabs/cross-tenant-fixture',
    ref: 'main',
    ref_type: 'branch',
    verification_commands: ['bun test'],
    page_mappings: [],
  },
  '/api/sites/$id/source-mapping/archive': { reason: 'cross-tenant probe' },
  '/api/sites/$id/source-mapping/release-contract': {
    schema_version: 1,
    mode: 'github_merge',
    production_url: 'https://cross-tenant-fixture.example.com',
    commit_header: 'x-commit-sha',
  },
  '/api/sites/$id/facts/push': {
    facts: [{ slug: 'probe-fact', title: 'Probe Fact', body_md: 'cross-tenant probe' }],
  },
  '/api/sites/$id/facts/policies/$slug': {
    title: 'Probe Policy',
    body_md: 'cross-tenant probe',
    stale_after: '2099-01-01T00:00:00.000Z',
  },
  '/api/workspace/issues': {
    title: 'cross-tenant probe',
    summary: 'cross-tenant probe summary',
    kind: 'manual',
    severity: 'info',
  },
  '/api/workspace/issues/$issueId/claim': { claimed_by_type: 'agent_cli' },
  '/api/workspace/issues/$issueId/dispatch': {},
  '/api/workspace/issues/$issueId/submit': { resolution_note: 'cross-tenant probe' },
  '/api/workspace/issues/$issueId/dismiss': { reason: 'cross-tenant probe' },
  '/api/workspace/agent-runtimes/$runtimeId/policy': { dispatch_policy: 'private' },
  '/api/sites/$id/agent/runtimes/bind': { runtime_uid: 'rt_cross_tenant_probe' },
  '/api/sites/$id/tools/authority/refresh': {},
  '/api/sites/$id/tools/seo/keywords': { seeds: ['cross tenant probe'] },
  '/api/sites/$id/tools/seo/serp': { queries: ['cross tenant probe'] },
  '/api/sites/$id/geo/crawlers': {},
  '/api/sites/$id/geo/crawler-ingest': {
    hits: [{ date: '2026-12-25', user_agent: 'OAI-SearchBot/1.0', status_code: 200 }],
  },
  '/api/sites/$id/geo/prompts': { prompt_text: 'cross tenant probe' },
  '/api/sites/$id/geo/prompts/$promptId': { is_active: false },
  '/api/sites/$id/geo/prompts/run': {},
  '/api/sites/$id/geo/runs/import': {
    runs: [
      {
        prompt_text: 'cross tenant probe',
        engine: 'byok_import',
        citations: [{ url: 'https://example.com' }],
      },
    ],
  },
  '/api/sites/$id/geo/citation-gaps/$gapId': { status: 'dismissed' },
  '/api/sites/$id/geo/citation-gaps/$gapId/promote': {},
  '/api/managed-tools/execute': {
    tool_name: 'seo.keywords',
    domain: 'cross-tenant-probe.example',
    params: { seeds: ['cross tenant probe'] },
  },
};

function idResource(httpPath: string): TenantResourceKind | null {
  if (/^\/api\/sites\/\$id(?:\/|$)/.test(httpPath)) return 'site';
  for (const [pattern, resource] of GLOBAL_ID_RESOURCES) {
    if (pattern.test(httpPath)) return resource;
  }
  return null;
}

function uidResource(httpPath: string): TenantResourceKind | null {
  if (/\/growth\/experiments\/\$uid(?:\/|$)/.test(httpPath)) return 'experiment';
  if (/\/growth\/signals\/\$uid(?:\/|$)/.test(httpPath)) return 'signal';
  return null;
}

// Checked-in semantic manifest. Route discovery supplies the route and dynamic
// parameter names; this function must classify every parameter as an exact
// tenant resource, a platform-owned resource, or a non-tenant literal. Unknown
// names fail CI rather than silently falling back to a site id.
export function manifestForRoute(
  httpPath: string,
  paramNames: readonly string[],
): Record<string, ManifestParam> {
  const manifest: Record<string, ManifestParam> = {};
  for (const name of paramNames) {
    if (name === 'connectionUid' && httpPath.startsWith('/api/bing/')) {
      manifest[name] = { kind: 'tenant_resource', resource: 'bing_connection' };
      continue;
    }
    if (name === 'connectionUid' && httpPath.startsWith('/api/yandex/')) {
      manifest[name] = { kind: 'tenant_resource', resource: 'yandex_connection' };
      continue;
    }
    if (name === 'botId' && httpPath.startsWith('/api/sites/$id/discord/')) {
      manifest[name] = { kind: 'tenant_resource', resource: 'discord_bot' };
      continue;
    }
    // Integration Doctor's provider is a family identifier, not the vendor
    // literal used by the legacy email connection routes below.
    const named =
      (httpPath === '/api/integrations/$provider/doctor' ||
        httpPath === '/api/sites/$id/integrations/$provider/doctor') &&
      name === 'provider'
        ? { kind: 'literal' as const, value: 'email' }
        : httpPath === '/api/sites/$id/facts/policies/$slug' && name === 'slug'
          ? { kind: 'literal' as const, value: 'refund-policy' }
          : NAMED_PARAMS[name];
    if (named) {
      manifest[name] = named;
      continue;
    }
    if (name === 'id') {
      const resource = idResource(httpPath);
      if (resource) {
        manifest[name] = { kind: 'tenant_resource', resource };
        continue;
      }
      const platformResource = PLATFORM_ID_RESOURCES.find(([pattern]) => pattern.test(httpPath));
      if (platformResource) {
        manifest[name] = { kind: 'platform_resource', resource: platformResource[1] };
        continue;
      }
    }
    if (name === 'uid') {
      const resource = uidResource(httpPath);
      if (resource) {
        manifest[name] = { kind: 'tenant_resource', resource };
        continue;
      }
    }
    throw new Error(`cross_tenant_manifest_missing:${httpPath}:${name}`);
  }
  return manifest;
}

export function requestResourcesForRoute(
  httpPath: string,
  method: RequestMethod,
): readonly RequestResource[] {
  return REQUEST_RESOURCES[httpPath]?.[method] ?? [];
}

export function requestBodyDefaultsForRoute(httpPath: string): Record<string, unknown> {
  return REQUEST_BODY_DEFAULTS[httpPath] ?? {};
}

const REQUEST_HEADER_DEFAULTS: Record<string, Record<string, string>> = {
  '/api/agent/jobs/$jobUid/attachments/$attachmentId': {
    'x-arcops-runtime-uid': 'rt_cross_tenant_probe',
    'x-arcops-lease-token': 'lease_cross_tenant_probe',
  },
};

export function requestHeaderDefaultsForRoute(httpPath: string): Record<string, string> {
  return REQUEST_HEADER_DEFAULTS[httpPath] ?? {};
}

export function humanAdminMethodsForRoute(httpPath: string): readonly RequestMethod[] {
  return HUMAN_ADMIN_ROUTE_METHODS[httpPath] ?? [];
}
