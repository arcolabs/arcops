import { resolveAuth, CliUsageError } from '../config';
import { apiDelete, apiGet, apiPatch, apiPost } from '../api';
import { detectOutputFormat, error, info, printJson, printTable, success } from '../output';
import { splitList } from '../dispatch';
import { confirmByTyping } from '../lib/confirm';
import { parsePositiveSiteId, resolveSiteOrExit } from '../lib/site-resolve';

type AuthArgs = {
  token?: string;
  api?: string;
  workspace?: string;
  output?: string;
};

type EndpointRow = {
  id: string;
  transport: string;
  name: string;
  enabled_events: string[];
  site_filter: number[] | null;
  status: string;
  consecutive_failures: number;
  url_host: string | null;
  created_at: string;
  updated_at: string;
};

type DeliveryRow = {
  id: number;
  event_id?: string;
  endpoint_id: string;
  endpoint_name?: string;
  transport: string;
  status: string;
  attempt_count: number;
  next_attempt_at?: string;
  last_http_status: number | null;
  last_error: string | null;
  delivered_at: string | null;
  created_at: string;
};

function parseEventsList(raw?: string): string[] {
  const out: string[] = [];
  for (const chunk of splitList(raw)) {
    for (const item of chunk.split(',')) {
      const trimmed = item.trim();
      if (trimmed) out.push(trimmed);
    }
  }
  return out;
}

function parseSiteFilterList(raw?: string): number[] {
  const items = parseEventsList(raw);
  const out: number[] = [];
  for (const item of items) {
    const n = Number(item);
    if (!Number.isInteger(n) || n <= 0) {
      throw new CliUsageError(`Invalid --site-filter value "${item}": must be positive integer site IDs.`);
    }
    out.push(n);
  }
  return out;
}

function requireId(id: string | undefined, label: string): string {
  if (!id) throw new CliUsageError(`${label} argument required.`);
  return id;
}

// ── Webhook endpoints ────────────────────────────────────────────────────

export async function webhookLs(args: AuthArgs) {
  const auth = resolveAuth(args);
  const data = await apiGet<{ endpoints: EndpointRow[] }>('/api/webhook-endpoints', auth);
  if (detectOutputFormat(args.output) === 'json') return printJson(data);
  printTable(
    data.endpoints.map((e) => ({
      id: e.id,
      name: e.name,
      transport: e.transport,
      status: e.status,
      url_host: e.url_host ?? '-',
      events: e.enabled_events.join(','),
      failures: e.consecutive_failures,
    })),
    ['id', 'name', 'transport', 'status', 'url_host', 'events', 'failures'],
  );
}

export async function webhookShow(args: AuthArgs & { id?: string }) {
  const auth = resolveAuth(args);
  const id = requireId(args.id, 'endpoint id (we_...)');
  const data = await apiGet<{ endpoint: EndpointRow }>(`/api/webhook-endpoints/${encodeURIComponent(id)}`, auth);
  if (detectOutputFormat(args.output) === 'json') return printJson(data);
  const e = data.endpoint;
  printTable(
    [
      {
        id: e.id,
        name: e.name,
        transport: e.transport,
        status: e.status,
        url_host: e.url_host ?? '-',
        events: e.enabled_events.join(','),
        site_filter: e.site_filter ? e.site_filter.join(',') : 'all',
        failures: e.consecutive_failures,
      },
    ],
    ['id', 'name', 'transport', 'status', 'url_host', 'events', 'site_filter', 'failures'],
  );
}

export async function webhookCreate(
  args: AuthArgs & {
    name?: string;
    url?: string;
    events?: string;
    transport?: string;
    secret?: string;
    site_filter?: string;
  },
) {
  const auth = resolveAuth(args);
  if (!args.name) throw new CliUsageError('--name is required.');
  if (!args.url) throw new CliUsageError('--url is required.');
  const enabledEvents = parseEventsList(args.events);
  if (enabledEvents.length === 0) {
    throw new CliUsageError('--events is required (e.g. --events "*" or --events "inbox.*").');
  }
  const body: Record<string, unknown> = {
    name: args.name,
    url: args.url,
    enabled_events: enabledEvents,
  };
  if (args.transport) body.transport = args.transport;
  if (args.secret) body.secret = args.secret;
  if (args.site_filter !== undefined) body.site_filter = parseSiteFilterList(args.site_filter);

  const data = await apiPost<{ endpoint: EndpointRow; secret?: string }>('/api/webhook-endpoints', {
    api: auth.api,
    token: auth.token,
    body,
  });
  if (detectOutputFormat(args.output) === 'json') return printJson(data);
  success(`Created webhook endpoint ${data.endpoint.id} (${data.endpoint.name})`);
  info(`transport: ${data.endpoint.transport}`);
  info(`host:      ${data.endpoint.url_host ?? '-'}`);
  info(`events:    ${data.endpoint.enabled_events.join(', ')}`);
  if (data.secret) {
    info(`secret:    ${data.secret}  (shown once; store it securely)`);
  }
}

export async function webhookUpdate(
  args: AuthArgs & {
    id?: string;
    name?: string;
    url?: string;
    events?: string;
    site_filter?: string;
    status?: string;
    rotate_secret?: string;
  },
) {
  const auth = resolveAuth(args);
  const id = requireId(args.id, 'endpoint id (we_...)');
  const body: Record<string, unknown> = {};
  if (args.name !== undefined) body.name = args.name;
  if (args.url !== undefined) body.url = args.url;
  if (args.events !== undefined) {
    const enabledEvents = parseEventsList(args.events);
    if (enabledEvents.length === 0) throw new CliUsageError('--events cannot be empty.');
    body.enabled_events = enabledEvents;
  }
  if (args.site_filter !== undefined) {
    body.site_filter = args.site_filter === 'null' || args.site_filter === ''
      ? null
      : parseSiteFilterList(args.site_filter);
  }
  if (args.status !== undefined) body.status = args.status;
  if (args.rotate_secret === 'true') body.rotate_secret = true;

  if (Object.keys(body).length === 0) {
    throw new CliUsageError('Provide at least one field to update (--name, --url, --events, --site-filter, --status, --rotate-secret).');
  }

  const data = await apiPatch<{ endpoint: EndpointRow; secret?: string }>(
    `/api/webhook-endpoints/${encodeURIComponent(id)}`,
    { api: auth.api, token: auth.token, body },
  );
  if (detectOutputFormat(args.output) === 'json') return printJson(data);
  success(`Updated webhook endpoint ${data.endpoint.id} (${data.endpoint.status})`);
  if (data.secret) {
    info(`secret: ${data.secret}  (rotated plaintext shown once; store it securely)`);
  }
}

export async function webhookDelete(args: AuthArgs & { id?: string; yes?: string }) {
  const auth = resolveAuth(args);
  const id = requireId(args.id, 'endpoint id (we_...)');
  if (args.yes !== 'true') {
    const ok = await confirmByTyping(
      id,
      `Deleting webhook endpoint ${id}. Type the endpoint id (${id}) to confirm: `,
    );
    if (!ok) {
      error('Delete aborted.');
      process.exit(1);
    }
  }
  const data = await apiDelete<{ deleted: boolean; id: string }>(
    `/api/webhook-endpoints/${encodeURIComponent(id)}`,
    { api: auth.api, token: auth.token },
  );
  if (detectOutputFormat(args.output) === 'json') return printJson(data);
  success(`Deleted webhook endpoint ${data.id}`);
}

export async function webhookPing(args: AuthArgs & { id?: string }) {
  const auth = resolveAuth(args);
  const id = requireId(args.id, 'endpoint id (we_...)');
  const data = await apiPost<{
    event_id: string;
    outcome: unknown;
    delivery: DeliveryRow | null;
  }>(`/api/webhook-endpoints/${encodeURIComponent(id)}/test`, {
    api: auth.api,
    token: auth.token,
  });
  if (detectOutputFormat(args.output) === 'json') return printJson(data);
  const status = data.delivery?.status ?? 'unknown';
  const httpStatus = data.delivery?.last_http_status ?? '-';
  info(`Ping event ${data.event_id}: status=${status} http_status=${httpStatus}`);
  if (data.delivery?.last_error) info(`error: ${data.delivery.last_error}`);
}

// ── Outbound events & deliveries ─────────────────────────────────────────

export async function eventLs(
  args: AuthArgs & {
    type?: string;
    site?: string;
    since?: string;
    limit?: string;
    cursor?: string;
  },
) {
  const auth = resolveAuth(args);
  const query: Record<string, string | number | undefined> = {};
  if (args.type) query.type = args.type;
  if (args.since) query.since = args.since;
  if (args.cursor) query.cursor = args.cursor;
  if (args.limit !== undefined) {
    const limit = Number(args.limit);
    if (!Number.isInteger(limit) || limit < 1 || limit > 200) {
      throw new CliUsageError('--limit must be an integer between 1 and 200.');
    }
    query.limit = limit;
  }
  if (args.site) {
    const numeric = parsePositiveSiteId(args.site);
    query.site = numeric ?? (await resolveSiteOrExit(args.site, auth)).id;
  }
  const data = await apiGet<{
    events: Array<{ id: string; type: string; site_id: number | null; created_at: string }>;
    next_cursor: string | null;
  }>('/api/events', { api: auth.api, token: auth.token, query });
  if (detectOutputFormat(args.output) === 'json') return printJson(data);
  printTable(
    data.events.map((e) => ({
      id: e.id,
      type: e.type,
      site_id: e.site_id ?? '-',
      created_at: e.created_at,
    })),
    ['id', 'type', 'site_id', 'created_at'],
  );
  if (data.next_cursor) info(`next_cursor: ${data.next_cursor}`);
}

export async function eventShow(args: AuthArgs & { id?: string }) {
  const auth = resolveAuth(args);
  const id = requireId(args.id, 'event id (evt_...)');
  const data = await apiGet<{
    event: { id: string; type: string; created_at: string; site: { id: number; domain: string } | null; data: unknown };
    deliveries: DeliveryRow[];
  }>(`/api/events/${encodeURIComponent(id)}`, auth);
  if (detectOutputFormat(args.output) === 'json') return printJson(data);
  info(`Event ${data.event.id} (${data.event.type}) at ${data.event.created_at}`);
  printTable(
    data.deliveries.map((d) => ({
      id: d.id,
      endpoint_id: d.endpoint_id,
      status: d.status,
      attempts: d.attempt_count,
      http: d.last_http_status ?? '-',
      error: d.last_error ?? '',
    })),
    ['id', 'endpoint_id', 'status', 'attempts', 'http', 'error'],
  );
}

export async function eventDeliveries(
  args: AuthArgs & {
    id?: string;
    status?: string;
    limit?: string;
    cursor?: string;
  },
) {
  const auth = resolveAuth(args);
  const id = requireId(args.id, 'endpoint id (we_...)');
  const query: Record<string, string | number | undefined> = {};
  if (args.status) query.status = args.status;
  if (args.cursor) query.cursor = args.cursor;
  if (args.limit !== undefined) {
    const limit = Number(args.limit);
    if (!Number.isInteger(limit) || limit < 1 || limit > 200) {
      throw new CliUsageError('--limit must be an integer between 1 and 200.');
    }
    query.limit = limit;
  }
  const data = await apiGet<{
    deliveries: DeliveryRow[];
    next_cursor: string | null;
  }>(`/api/webhook-endpoints/${encodeURIComponent(id)}/deliveries`, {
    api: auth.api,
    token: auth.token,
    query,
  });
  if (detectOutputFormat(args.output) === 'json') return printJson(data);
  printTable(
    data.deliveries.map((d) => ({
      id: d.id,
      event_id: d.event_id ?? '-',
      status: d.status,
      attempts: d.attempt_count,
      http: d.last_http_status ?? '-',
      error: d.last_error ?? '',
      created_at: d.created_at,
    })),
    ['id', 'event_id', 'status', 'attempts', 'http', 'error', 'created_at'],
  );
  if (data.next_cursor) info(`next_cursor: ${data.next_cursor}`);
}

export async function eventRetry(args: AuthArgs & { id?: string }) {
  const auth = resolveAuth(args);
  const raw = requireId(args.id, 'delivery id (positive integer)');
  const deliveryId = Number(raw);
  if (!Number.isInteger(deliveryId) || deliveryId < 1) {
    throw new CliUsageError(`Invalid delivery id "${raw}": must be a positive integer.`);
  }
  const data = await apiPost<{ delivery: DeliveryRow | null }>(
    `/api/event-deliveries/${deliveryId}/replay`,
    { api: auth.api, token: auth.token },
  );
  if (detectOutputFormat(args.output) === 'json') return printJson(data);
  success(`Re-armed delivery #${deliveryId} (status=${data.delivery?.status ?? 'pending'})`);
}
