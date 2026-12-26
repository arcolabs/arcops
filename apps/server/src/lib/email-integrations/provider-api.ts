import crypto from 'node:crypto';

import type { EmailDirection } from './contracts';
import { EmailIntegrationError } from './contracts';
import {
  ProviderResponseTooLargeError,
  readBoundedJson,
  readBoundedResponseText,
} from './response';
import { providerReadFetch } from '@/lib/integration-control-plane/provider-readback';

const TIMEOUT_MS = 30_000;
const MAX_PROVIDER_PAGES = 100;
const MAX_PROVIDER_JSON_BYTES = 16 * 1024 * 1024;
const MAX_DNS_JSON_BYTES = 2 * 1024 * 1024;
const MAX_WORKER_SOURCE_BYTES = 1024 * 1024;
const RESEND_API = 'https://api.resend.com';
const CLOUDFLARE_API = 'https://api.cloudflare.com/client/v4';
const RESEND_REQUEST_INTERVAL_MS = process.env.NODE_ENV === 'test' ? 0 : 550;
const resendNextRequestAt = new Map<string, number>();

/**
 * Granular Cloudflare error classification. The previous code mapped every
 * 401/403 to `provider_auth_rejected` and then surfaced that as "Workers Paid"
 * on the sending path, which mislabeled revoked tokens and scope failures.
 * Rules (see issue #74 / provider error classification):
 * - 401: access token invalid/revoked -> actionable reconnect error
 * - 403 + confirmed Workers Paid entitlement marker (sending only)
 *   -> 422 cloudflare_email_sending_requires_workers_paid
 * - 403 otherwise -> actionable permission/scope error
 * - 409 -> conflict with resolution
 * - 429 -> retryable rate-limit error
 * - 5xx -> transient provider error (connection must NOT auto-invalidate)
 * Network timeouts/aborts surface as transient provider errors too.
 */
export function classifyCloudflareProviderError(input: {
  status: number;
  message: string | null;
  context: 'receive' | 'send';
}): EmailIntegrationError {
  const messageText = input.message ?? '';
  if (input.status === 401) {
    return new EmailIntegrationError(
      'provider_auth_rejected',
      'Your Cloudflare authorization expired or was revoked. Reconnect the provider in Workspace settings, then retry.',
      502,
    );
  }
  if (input.status === 403) {
    if (
      input.context === 'send' &&
      /(workers\s+paid|paid\s+plan|upgrade\s+(to\s+)?(the\s+)?(workers\s+)?paid|not\s+available\s+on\s+your\s+(current\s+)?plan|requires\s+(the\s+)?(workers\s+)?paid)/i.test(
        messageText,
      )
    ) {
      return new EmailIntegrationError(
        'cloudflare_email_sending_requires_workers_paid',
        'Cloudflare Email Sending requires Workers Paid on the selected account. Upgrade in Cloudflare, or choose Resend for this sending route.',
        422,
      );
    }
    return new EmailIntegrationError(
      'cloudflare_permission_denied',
      'Cloudflare rejected this request because the authorization lacks the required account permission. Review the Cloudflare account role and the granted OAuth scope, then retry.',
      403,
    );
  }
  if (input.status === 409) {
    return new EmailIntegrationError(
      'cloudflare_conflict',
      'Cloudflare reported a conflicting resource state. Review the existing Cloudflare configuration, then generate a fresh plan.',
      409,
    );
  }
  if (input.status === 429) {
    return new EmailIntegrationError(
      'cloudflare_rate_limited',
      'Cloudflare is rate-limiting requests right now. Wait a moment and retry.',
      429,
    );
  }
  if (input.status >= 500) {
    return new EmailIntegrationError(
      'cloudflare_transient_error',
      'Cloudflare is temporarily unavailable. Retry shortly.',
      502,
    );
  }
  return new EmailIntegrationError(
    `cloudflare_http_${input.status}`,
    messageText || `Cloudflare returned HTTP ${input.status}.`,
    502,
  );
}

export const RESEND_WEBHOOK_EVENTS = [
  'email.received',
  'email.delivered',
  'email.bounced',
  'email.failed',
  'email.complained',
  'email.suppressed',
] as const;

export type ProviderDnsRecord = {
  type: string;
  name: string;
  value: string;
  priority?: number;
};

export type ResendDomain = {
  id: string;
  name: string;
  status: string;
  capabilities?: { sending?: string; receiving?: string };
  records?: Array<{
    record?: string;
    type?: string;
    name?: string;
    value?: string;
    priority?: number;
    status?: string;
  }>;
};

export type PublicMxRecord = {
  priority: number;
  target: string;
};

export type CloudflareZone = {
  id: string;
  name: string;
  account: { id: string; name?: string };
};

export type CloudflareAccount = {
  id: string;
  name: string;
};

type CloudflareMembership = {
  status: 'accepted' | 'pending';
  account: CloudflareAccount;
};

export type CloudflareSendingSubdomain = {
  tag: string;
  name: string;
  enabled: boolean;
};

export type CloudflareRoutingRule = {
  id?: string;
  enabled?: boolean;
  name?: string;
  actions?: Array<{ type?: string; value?: string[] }>;
  matchers?: Array<{ type?: string; field?: string; value?: string }>;
};

export type CloudflareRoutingSettings = {
  id: string;
  enabled: boolean;
  name: string;
  status?: 'ready' | 'unconfigured' | 'misconfigured' | 'misconfigured/locked' | 'unlocked';
  support_subaddress?: boolean;
};

function headers(accessToken: string, json = false): Record<string, string> {
  return {
    Authorization: `Bearer ${accessToken}`,
    Accept: 'application/json',
    'User-Agent': 'arcops/1.0',
    ...(json ? { 'Content-Type': 'application/json' } : {}),
  };
}

function providerString(value: unknown, maxLength: number): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= maxLength;
}

function providerObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

async function waitForResendRequestSlot(accessToken: string): Promise<void> {
  if (RESEND_REQUEST_INTERVAL_MS <= 0) return;
  const key = crypto.createHash('sha256').update(accessToken).digest('hex');
  const now = Date.now();
  const scheduledAt = Math.max(now, resendNextRequestAt.get(key) ?? now);
  resendNextRequestAt.set(key, scheduledAt + RESEND_REQUEST_INTERVAL_MS);
  if (resendNextRequestAt.size > 256) {
    const staleBefore = now - 60_000;
    for (const [candidate, nextAt] of resendNextRequestAt) {
      if (nextAt < staleBefore) resendNextRequestAt.delete(candidate);
    }
  }
  const waitMs = scheduledAt - now;
  if (waitMs > 0) {
    await new Promise<void>((resolve) => setTimeout(resolve, waitMs));
  }
}

async function providerJsonResponse(
  response: Response,
  maxBytes: number,
  provider: 'resend' | 'cloudflare' | 'dns',
): Promise<unknown> {
  try {
    return await readBoundedJson(response, maxBytes);
  } catch (error) {
    if (error instanceof ProviderResponseTooLargeError) {
      throw new EmailIntegrationError(
        `${provider}_response_too_large`,
        `${provider === 'dns' ? 'DNS resolver' : provider === 'resend' ? 'Resend' : 'Cloudflare'} returned an oversized response.`,
        502,
      );
    }
    throw error;
  }
}

function validProviderDnsRecord(value: unknown): boolean {
  if (!providerObject(value)) return false;
  const type = value.type ?? value.record;
  const recordValue = value.value ?? value.content;
  return (
    providerString(type, 100) &&
    providerString(value.name, 253) &&
    providerString(recordValue, 4_096) &&
    (value.priority === undefined ||
      (typeof value.priority === 'number' &&
        Number.isInteger(value.priority) &&
        value.priority >= 0 &&
        value.priority <= 65_535))
  );
}

function validProviderDnsRecords(value: unknown): value is unknown[] {
  return Array.isArray(value) && value.length <= 1_000 && value.every(validProviderDnsRecord);
}

function invalidProviderResources(provider: 'Resend' | 'Cloudflare'): never {
  throw new EmailIntegrationError(
    `${provider.toLowerCase()}_resources_invalid`,
    `${provider} returned an invalid resource list.`,
    502,
  );
}

function validResendDomain(value: unknown): value is ResendDomain {
  if (!providerObject(value)) return false;
  if (
    !providerString(value.id, 100) ||
    !providerString(value.name, 253) ||
    !providerString(value.status, 100)
  )
    return false;
  if (value.capabilities !== undefined) {
    if (!providerObject(value.capabilities)) return false;
    if (
      value.capabilities.sending !== undefined &&
      !providerString(value.capabilities.sending, 100)
    )
      return false;
    if (
      value.capabilities.receiving !== undefined &&
      !providerString(value.capabilities.receiving, 100)
    )
      return false;
  }
  if (value.records !== undefined) {
    if (!validProviderDnsRecords(value.records)) return false;
    if (
      value.records.some(
        (record) =>
          !providerObject(record) ||
          (record.record !== undefined && !providerString(record.record, 100)) ||
          (record.status !== undefined && !providerString(record.status, 100)),
      )
    )
      return false;
  }
  return true;
}

function requireResendDomain(value: unknown): ResendDomain {
  if (!validResendDomain(value)) invalidProviderResources('Resend');
  return value;
}

function validCloudflareZone(value: unknown): value is CloudflareZone {
  return (
    providerObject(value) &&
    providerString(value.id, 100) &&
    providerString(value.name, 253) &&
    providerObject(value.account) &&
    providerString(value.account.id, 100)
  );
}

function validCloudflareSendingSubdomain(value: unknown): value is CloudflareSendingSubdomain {
  return (
    providerObject(value) &&
    providerString(value.tag, 100) &&
    providerString(value.name, 253) &&
    typeof value.enabled === 'boolean'
  );
}

function validCloudflareRoutingRule(
  value: unknown,
  requireId = false,
): value is CloudflareRoutingRule {
  if (!providerObject(value)) return false;
  if (requireId && !providerString(value.id, 100)) return false;
  if (value.id !== undefined && !providerString(value.id, 100)) return false;
  if (value.matchers !== undefined) {
    if (!Array.isArray(value.matchers)) return false;
    if (
      value.matchers.some(
        (matcher) =>
          !providerObject(matcher) ||
          (matcher.type !== undefined && !providerString(matcher.type, 100)) ||
          (matcher.field !== undefined && !providerString(matcher.field, 100)) ||
          (matcher.value !== undefined && !providerString(matcher.value, 320)),
      )
    )
      return false;
  }
  if (value.actions !== undefined) {
    if (!Array.isArray(value.actions)) return false;
    if (
      value.actions.some(
        (action) =>
          !providerObject(action) ||
          (action.type !== undefined && !providerString(action.type, 100)) ||
          (action.value !== undefined &&
            (!Array.isArray(action.value) ||
              action.value.some((item) => !providerString(item, 500)))),
      )
    )
      return false;
  }
  return true;
}

async function resendRequest<T>(
  accessToken: string,
  path: string,
  init: RequestInit = {},
): Promise<T> {
  await waitForResendRequestSlot(accessToken);
  const response = await providerReadFetch(
    `${RESEND_API}${path}`,
    {
      ...init,
      headers: { ...headers(accessToken, Boolean(init.body)), ...(init.headers ?? {}) },
    },
    { timeoutMs: TIMEOUT_MS },
  );
  const json = await providerJsonResponse(response, MAX_PROVIDER_JSON_BYTES, 'resend');
  if (!response.ok) {
    const message =
      providerObject(json) && providerString(json.message, 2_000) ? json.message : null;
    throw new EmailIntegrationError(
      response.status === 401 || response.status === 403
        ? 'provider_auth_rejected'
        : `resend_http_${response.status}`,
      message || `Resend returned HTTP ${response.status}.`,
      502,
    );
  }
  return json as T;
}

async function listResendResources<T extends { id?: string }>(
  accessToken: string,
  path: string,
): Promise<T[]> {
  const resources: T[] = [];
  const seenCursors = new Set<string>();
  let after: string | undefined;
  for (let page = 0; page < MAX_PROVIDER_PAGES; page += 1) {
    const params = new URLSearchParams({ limit: '100' });
    if (after) params.set('after', after);
    const response = await resendRequest<{ data?: T[]; has_more?: boolean }>(
      accessToken,
      `${path}?${params.toString()}`,
    );
    if (!Array.isArray(response.data)) {
      throw new EmailIntegrationError(
        'resend_pagination_invalid',
        'Resend returned an invalid paginated response.',
        502,
      );
    }
    resources.push(...response.data);
    if (response.has_more !== true) return resources;
    const cursor = response.data.at(-1)?.id;
    if (!cursor || seenCursors.has(cursor)) {
      throw new EmailIntegrationError(
        'resend_pagination_invalid',
        'Resend pagination did not advance safely.',
        502,
      );
    }
    seenCursors.add(cursor);
    after = cursor;
  }
  throw new EmailIntegrationError(
    'resend_pagination_limit',
    'Resend returned too many resource pages to inspect safely.',
    502,
  );
}

type CloudflareResultInfo = {
  page?: number;
  per_page?: number;
  count?: number;
  total_count?: number;
  total_pages?: number;
};

type CloudflareEnvelope<T> = {
  result: T;
  resultInfo?: CloudflareResultInfo;
  response: Response;
};

function validCloudflareResultInfo(value: unknown): value is CloudflareResultInfo {
  if (!providerObject(value)) return false;
  return ['page', 'per_page', 'count', 'total_count', 'total_pages'].every((key) => {
    const item = value[key];
    return (
      item === undefined || (typeof item === 'number' && Number.isSafeInteger(item) && item >= 0)
    );
  });
}

async function cloudflareEnvelopeRequest<T>(
  accessToken: string,
  path: string,
  init: RequestInit = {},
  context: 'receive' | 'send' = 'receive',
): Promise<CloudflareEnvelope<T>> {
  const hasJsonBody = Boolean(init.body) && !(init.body instanceof FormData);
  let response: Response;
  try {
    response = await providerReadFetch(
      `${CLOUDFLARE_API}${path}`,
      {
        ...init,
        headers: { ...headers(accessToken, hasJsonBody), ...(init.headers ?? {}) },
      },
      { timeoutMs: TIMEOUT_MS },
    );
  } catch (error) {
    if (error instanceof EmailIntegrationError) throw error;
    throw new EmailIntegrationError(
      'cloudflare_transient_error',
      'Cloudflare did not respond in time. Retry shortly.',
      502,
    );
  }
  const json = await providerJsonResponse(response, MAX_PROVIDER_JSON_BYTES, 'cloudflare');
  const envelope = providerObject(json) ? json : null;
  if (!response.ok || !envelope || envelope.success !== true) {
    const errors = envelope?.errors;
    const firstError = Array.isArray(errors) ? errors[0] : null;
    const message =
      providerObject(firstError) && providerString(firstError.message, 2_000)
        ? firstError.message
        : null;
    throw classifyCloudflareProviderError({
      status: response.status,
      message,
      context,
    });
  }
  if (envelope.result_info !== undefined && !validCloudflareResultInfo(envelope.result_info)) {
    invalidProviderResources('Cloudflare');
  }
  return {
    result: envelope.result as T,
    resultInfo: envelope.result_info as CloudflareResultInfo | undefined,
    response,
  };
}

async function cloudflareRequest<T>(
  accessToken: string,
  path: string,
  init: RequestInit = {},
  context: 'receive' | 'send' = 'receive',
): Promise<T> {
  return (await cloudflareEnvelopeRequest<T>(accessToken, path, init, context)).result;
}

async function listCloudflareResources<T>(input: {
  accessToken: string;
  path: string;
  params?: URLSearchParams;
  perPage: number;
  context?: 'receive' | 'send';
}): Promise<{ resources: T[]; response: Response }> {
  const resources: T[] = [];
  const seenPages = new Set<string>();
  let firstResponse: Response | undefined;
  for (let page = 1; page <= MAX_PROVIDER_PAGES; page += 1) {
    const params = new URLSearchParams(input.params);
    params.set('page', String(page));
    params.set('per_page', String(input.perPage));
    const envelope = await cloudflareEnvelopeRequest<T[]>(
      input.accessToken,
      `${input.path}?${params.toString()}`,
      {},
      input.context ?? 'receive',
    );
    firstResponse ??= envelope.response;
    if (!Array.isArray(envelope.result)) {
      throw new EmailIntegrationError(
        'cloudflare_pagination_invalid',
        'Cloudflare returned an invalid paginated response.',
        502,
      );
    }
    const signature = crypto
      .createHash('sha256')
      .update(JSON.stringify(envelope.result))
      .digest('hex');
    if (envelope.result.length > 0 && seenPages.has(signature)) {
      throw new EmailIntegrationError(
        'cloudflare_pagination_invalid',
        'Cloudflare pagination did not advance safely.',
        502,
      );
    }
    seenPages.add(signature);
    resources.push(...envelope.result);
    const totalPages = envelope.resultInfo?.total_pages;
    if (typeof totalPages === 'number') {
      if (!Number.isInteger(totalPages) || totalPages < 0 || totalPages > MAX_PROVIDER_PAGES) {
        throw new EmailIntegrationError(
          'cloudflare_pagination_invalid',
          'Cloudflare returned invalid pagination metadata.',
          502,
        );
      }
      if (page >= totalPages) return { resources, response: firstResponse ?? envelope.response };
      if (envelope.result.length === 0) {
        throw new EmailIntegrationError(
          'cloudflare_pagination_invalid',
          'Cloudflare pagination ended before the reported final page.',
          502,
        );
      }
      continue;
    }
    if (envelope.result.length < input.perPage) {
      return { resources, response: firstResponse ?? envelope.response };
    }
  }
  throw new EmailIntegrationError(
    'cloudflare_pagination_limit',
    'Cloudflare returned too many resource pages to inspect safely.',
    502,
  );
}

export function providerDnsRecords(records: unknown[]): ProviderDnsRecord[] {
  return records.flatMap((record) => {
    if (!validProviderDnsRecord(record) || !providerObject(record)) return [];
    const type = record.type ?? record.record;
    const name = record.name;
    const value = record.value ?? record.content;
    return [
      {
        type: String(type),
        name: String(name),
        value: String(value),
        ...(typeof record.priority === 'number' ? { priority: record.priority } : {}),
      },
    ];
  });
}

function normalizedDnsTarget(value: string): string {
  const normalized = value.trim().toLowerCase();
  return normalized === '.' ? normalized : normalized.replace(/\.$/, '');
}

export function resendCapabilityRecords(
  domain: ResendDomain,
  direction: EmailDirection,
): NonNullable<ResendDomain['records']> {
  return (domain.records ?? []).filter((record) => {
    const purpose = String(record.record ?? '')
      .trim()
      .toLowerCase();
    if (direction === 'receive') return purpose.includes('receiving');
    return purpose === 'spf' || purpose === 'dkim';
  });
}

export function resendCapabilityReady(
  domain: ResendDomain | null,
  direction: EmailDirection,
): boolean {
  if (!domain) return false;
  const capability = direction === 'send' ? 'sending' : 'receiving';
  if (domain.capabilities?.[capability] !== 'enabled') return false;
  if (domain.status === 'verified') return true;
  const records = resendCapabilityRecords(domain, direction);
  return records.length > 0 && records.every((record) => record.status === 'verified');
}

export async function listPublicMxRecords(domain: string): Promise<PublicMxRecord[]> {
  const params = new URLSearchParams({ name: domain, type: 'MX' });
  const response = await providerReadFetch(
    `https://cloudflare-dns.com/dns-query?${params.toString()}`,
    {
      headers: { Accept: 'application/dns-json', 'User-Agent': 'arcops/1.0' },
    },
    { timeoutMs: TIMEOUT_MS },
  );
  const rawJson = await providerJsonResponse(response, MAX_DNS_JSON_BYTES, 'dns');
  if (!response.ok || !providerObject(rawJson) || (rawJson.Status !== 0 && rawJson.Status !== 3)) {
    throw new EmailIntegrationError('dns_lookup_failed', `MX lookup failed for ${domain}.`, 502);
  }
  const answers = rawJson.Answer ?? [];
  if (
    !Array.isArray(answers) ||
    answers.length > 1_000 ||
    answers.some(
      (answer) =>
        !providerObject(answer) ||
        typeof answer.type !== 'number' ||
        !Number.isInteger(answer.type) ||
        !providerString(answer.data, 4_096),
    )
  ) {
    throw new EmailIntegrationError('dns_lookup_failed', `MX lookup failed for ${domain}.`, 502);
  }
  const records: PublicMxRecord[] = [];
  for (const rawAnswer of answers) {
    const answer = rawAnswer as Record<string, unknown>;
    if (answer.type !== 15) continue;
    const match = String(answer.data)
      .trim()
      .match(/^(\d{1,5})\s+(\S+)$/);
    const priority = match ? Number(match[1]) : -1;
    const target = match ? normalizedDnsTarget(match[2]) : '';
    if (!match || priority < 0 || priority > 65_535 || target.length === 0 || target.length > 253) {
      throw new EmailIntegrationError(
        'dns_lookup_invalid',
        `MX lookup returned an invalid record for ${domain}.`,
        502,
      );
    }
    records.push({ priority, target });
  }
  return records;
}

export function hasMxOutsideTargets(actual: PublicMxRecord[], allowedTargets: string[]): boolean {
  const allowed = new Set(allowedTargets.map(normalizedDnsTarget));
  return actual.some((record) => !allowed.has(normalizedDnsTarget(record.target)));
}

export async function findResendDomain(
  accessToken: string,
  domain: string,
): Promise<ResendDomain | null> {
  const domains = await listResendResources<ResendDomain>(accessToken, '/domains');
  if (domains.some((item) => !validResendDomain(item))) {
    invalidProviderResources('Resend');
  }
  const match = domains.find((item) => item.name.toLowerCase() === domain.toLowerCase());
  if (!match) return null;
  return requireResendDomain(
    await resendRequest<unknown>(accessToken, `/domains/${encodeURIComponent(match.id)}`),
  );
}

export async function ensureResendDomain(input: {
  accessToken: string;
  domain: string;
  direction: EmailDirection;
  existing: ResendDomain | null;
}): Promise<ResendDomain> {
  const capability = input.direction === 'send' ? 'sending' : 'receiving';
  if (!input.existing) {
    return requireResendDomain(
      await resendRequest<unknown>(input.accessToken, '/domains', {
        method: 'POST',
        body: JSON.stringify({
          name: input.domain,
          capabilities: {
            sending: input.direction === 'send' ? 'enabled' : 'disabled',
            receiving: input.direction === 'receive' ? 'enabled' : 'disabled',
          },
        }),
      }),
    );
  }
  if (input.existing.capabilities?.[capability] !== 'enabled') {
    await resendRequest(input.accessToken, `/domains/${encodeURIComponent(input.existing.id)}`, {
      method: 'PATCH',
      body: JSON.stringify({ capabilities: { [capability]: 'enabled' } }),
    });
  }
  return requireResendDomain(
    await resendRequest<unknown>(
      input.accessToken,
      `/domains/${encodeURIComponent(input.existing.id)}`,
    ),
  );
}

export async function requestResendDomainVerification(
  accessToken: string,
  domainId: string,
): Promise<void> {
  await resendRequest(accessToken, `/domains/${encodeURIComponent(domainId)}/verify`, {
    method: 'POST',
  });
}

export async function ensureResendWebhook(input: {
  accessToken: string;
  endpoint: string;
  existingWebhook?: { id: string; status: string; events: string[] };
  existingSigningSecret?: string;
}): Promise<{ id: string; signingSecret: string }> {
  if (input.existingWebhook && input.existingSigningSecret) {
    const missingEvents = RESEND_WEBHOOK_EVENTS.filter(
      (event) => !input.existingWebhook!.events.includes(event),
    );
    if (input.existingWebhook.status !== 'enabled' || missingEvents.length > 0) {
      await resendRequest(
        input.accessToken,
        `/webhooks/${encodeURIComponent(input.existingWebhook.id)}`,
        {
          method: 'PATCH',
          body: JSON.stringify({
            endpoint: input.endpoint,
            events: RESEND_WEBHOOK_EVENTS,
            status: 'enabled',
          }),
        },
      );
    }
    return { id: input.existingWebhook.id, signingSecret: input.existingSigningSecret };
  }
  const webhooks = await listResendResources<{
    id?: string;
    endpoint?: string;
    status?: string;
  }>(input.accessToken, '/webhooks');
  if (
    webhooks.some(
      (item) => !providerString(item?.id, 100) || !providerString(item?.endpoint, 2_048),
    )
  ) {
    invalidProviderResources('Resend');
  }
  const existing = webhooks.find((webhook) => webhook.endpoint === input.endpoint);
  if (existing) {
    const details = await getResendWebhook(input.accessToken, existing.id!);
    if (details.endpoint !== input.endpoint || !details.signingSecret) {
      throw new EmailIntegrationError(
        'resend_webhook_secret_unavailable',
        'A webhook already uses this Arcops endpoint, but Resend did not return its signing secret. Delete that webhook in Resend and retry.',
        409,
      );
    }
    return ensureResendWebhook({
      ...input,
      existingWebhook: details,
      existingSigningSecret: details.signingSecret,
    });
  }
  const created = await resendRequest<{ id?: string; signing_secret?: string }>(
    input.accessToken,
    '/webhooks',
    {
      method: 'POST',
      body: JSON.stringify({
        endpoint: input.endpoint,
        events: RESEND_WEBHOOK_EVENTS,
      }),
    },
  );
  if (!providerString(created.id, 100) || !providerString(created.signing_secret, 4_096)) {
    throw new EmailIntegrationError(
      'resend_webhook_create_invalid',
      'Resend created a webhook without returning its id and signing secret.',
      502,
    );
  }
  return { id: created.id, signingSecret: created.signing_secret };
}

export async function getResendWebhook(
  accessToken: string,
  webhookId: string,
): Promise<{
  id: string;
  endpoint: string;
  status: string;
  events: string[];
  signingSecret?: string;
}> {
  const webhook = await resendRequest<unknown>(
    accessToken,
    `/webhooks/${encodeURIComponent(webhookId)}`,
  );
  if (
    !providerObject(webhook) ||
    webhook.id !== webhookId ||
    !providerString(webhook.endpoint, 2_048) ||
    (webhook.status !== undefined && !providerString(webhook.status, 100)) ||
    (webhook.events !== undefined &&
      (!Array.isArray(webhook.events) ||
        webhook.events.some((event) => !providerString(event, 100)))) ||
    (webhook.signing_secret !== undefined && !providerString(webhook.signing_secret, 4_096))
  ) {
    invalidProviderResources('Resend');
  }
  return {
    id: webhookId,
    endpoint: webhook.endpoint,
    status: providerString(webhook.status, 100) ? webhook.status : 'unknown',
    events: Array.isArray(webhook.events) ? (webhook.events as string[]) : [],
    ...(providerString(webhook.signing_secret, 4_096)
      ? { signingSecret: webhook.signing_secret }
      : {}),
  };
}

export async function findResendWebhook(
  accessToken: string,
  endpoint: string,
): Promise<{ id: string; endpoint: string; status: string; events: string[] } | null> {
  const webhooks = await listResendResources<{
    id?: string;
    endpoint?: string;
    status?: string;
    events?: string[];
  }>(accessToken, '/webhooks');
  if (
    webhooks.some(
      (item) =>
        !providerString(item?.id, 100) ||
        !providerString(item?.endpoint, 2_048) ||
        (item.status !== undefined && !providerString(item.status, 100)) ||
        (item.events !== undefined &&
          (!Array.isArray(item.events) ||
            item.events.some((event) => !providerString(event, 100)))),
    )
  ) {
    invalidProviderResources('Resend');
  }
  const webhook = webhooks.find((item) => item.endpoint === endpoint);
  if (!webhook?.id || !webhook.endpoint) return null;
  return {
    id: webhook.id,
    endpoint: webhook.endpoint,
    status: webhook.status ?? 'unknown',
    events: webhook.events ?? [],
  };
}

export async function listCloudflareZones(input: {
  accessToken: string;
  accountId: string;
}): Promise<CloudflareZone[]> {
  const params = new URLSearchParams({
    'account.id': input.accountId,
    status: 'active',
    order: 'name',
    direction: 'asc',
  });
  const zones = (
    await listCloudflareResources<CloudflareZone>({
      accessToken: input.accessToken,
      path: '/zones',
      params,
      perPage: 50,
    })
  ).resources;
  if (zones.some((zone) => !validCloudflareZone(zone))) {
    invalidProviderResources('Cloudflare');
  }
  return zones;
}

export async function listCloudflareAccounts(
  accessToken: string,
): Promise<{ accounts: CloudflareAccount[]; response: Response }> {
  const result = await listCloudflareResources<CloudflareMembership>({
    accessToken,
    path: '/memberships',
    perPage: 50,
  });
  if (
    result.resources.some(
      (membership) =>
        !providerObject(membership?.account) ||
        !providerString(membership.account.id, 100) ||
        !providerString(membership.account.name, 500) ||
        (membership.status !== 'accepted' && membership.status !== 'pending'),
    )
  ) {
    invalidProviderResources('Cloudflare');
  }
  const accounts = result.resources
    .filter((membership) => membership.status === 'accepted')
    .map((membership) => membership.account);
  return { accounts, response: result.response };
}

export async function getCloudflareZone(
  accessToken: string,
  zoneId: string,
): Promise<CloudflareZone> {
  const zone = await cloudflareRequest<unknown>(
    accessToken,
    `/zones/${encodeURIComponent(zoneId)}`,
  );
  if (!validCloudflareZone(zone)) invalidProviderResources('Cloudflare');
  return zone;
}

export function assertCloudflareZoneSelection(input: {
  zone: CloudflareZone;
  accountId: string;
  domain: string;
}): void {
  if (input.zone.account?.id !== input.accountId) {
    throw new EmailIntegrationError(
      'cloudflare_zone_account_mismatch',
      'The selected zone does not belong to the selected Cloudflare account.',
      409,
    );
  }
  const zoneName = input.zone.name.toLowerCase();
  const domain = input.domain.toLowerCase();
  if (domain !== zoneName && !domain.endsWith(`.${zoneName}`)) {
    throw new EmailIntegrationError(
      'cloudflare_zone_domain_mismatch',
      'The selected Cloudflare zone does not contain the email domain.',
      409,
    );
  }
}

export async function listCloudflareMxRecords(input: {
  accessToken: string;
  zoneId: string;
  domain: string;
}): Promise<Array<{ id: string; name: string; content: string; priority?: number }>> {
  const params = new URLSearchParams({ type: 'MX', name: input.domain });
  const records = (
    await listCloudflareResources<{ id: string; name: string; content: string; priority?: number }>(
      {
        accessToken: input.accessToken,
        path: `/zones/${encodeURIComponent(input.zoneId)}/dns_records`,
        params,
        perPage: 100,
      },
    )
  ).resources;
  if (
    records.some(
      (record) =>
        !providerString(record?.id, 100) ||
        !providerString(record?.name, 253) ||
        !providerString(record?.content, 1_024) ||
        (record.priority !== undefined && !Number.isFinite(record.priority)),
    )
  ) {
    invalidProviderResources('Cloudflare');
  }
  return records;
}

export type CloudflareZoneDnsRecord = {
  type: string;
  name: string;
  content: string;
  priority?: number;
};

function normalizedDnsValue(type: string, value: string): string {
  const unquoted = value.replace(/"\s*"/g, '').replace(/"/g, '').replace(/\s+/g, ' ').trim();
  return type.toUpperCase() === 'TXT' ? unquoted : normalizedDnsTarget(unquoted);
}

/**
 * DMARC is a policy recommendation, not a prerequisite for Cloudflare Email
 * Sending: a missing record is reported but must not demote a working channel.
 */
export function isAdvisoryDnsRecord(record: { name: string }): boolean {
  return isDmarcName(record.name);
}

function isDmarcName(name: string): boolean {
  return name.toLowerCase().replace(/\.$/, '').startsWith('_dmarc.');
}

/**
 * Compares provider-recommended DNS records with what the zone actually holds.
 * Cloudflare's sending DNS endpoint returns its recommendation (for example a
 * `p=reject` DMARC policy), not the zone contents, so stamping those records as
 * present misreports the live zone. An existing DMARC record satisfies the
 * requirement with whatever policy the owner chose, and is shown as it is.
 */
export function cloudflareDnsReadback(
  expected: ProviderDnsRecord[],
  actual: CloudflareZoneDnsRecord[],
): Array<ProviderDnsRecord & { status: 'required' | 'present' | 'conflict' }> {
  return expected.map((record) => {
    const type = record.type.toUpperCase();
    const name = normalizedDnsTarget(record.name);
    const sameName = actual.filter(
      (candidate) =>
        candidate.type.toUpperCase() === type && normalizedDnsTarget(candidate.name) === name,
    );
    if (isDmarcName(name)) {
      const dmarc = sameName.find((candidate) =>
        normalizedDnsValue(type, candidate.content).toLowerCase().startsWith('v=dmarc1'),
      );
      return dmarc
        ? { ...record, value: dmarc.content, status: 'present' as const }
        : { ...record, status: 'required' as const };
    }
    const want = normalizedDnsValue(type, record.value);
    const match = sameName.some(
      (candidate) =>
        normalizedDnsValue(type, candidate.content) === want &&
        (type !== 'MX' || record.priority === undefined || candidate.priority === record.priority),
    );
    if (match) return { ...record, status: 'present' as const };
    return {
      ...record,
      status: sameName.length > 0 ? ('conflict' as const) : ('required' as const),
    };
  });
}

export async function listCloudflareDnsRecordsByName(input: {
  accessToken: string;
  zoneId: string;
  names: string[];
}): Promise<CloudflareZoneDnsRecord[]> {
  const names = [...new Set(input.names.map((name) => normalizedDnsTarget(name)))];
  const out: CloudflareZoneDnsRecord[] = [];
  for (const name of names) {
    const params = new URLSearchParams({ name });
    const records = (
      await listCloudflareResources<CloudflareZoneDnsRecord>({
        accessToken: input.accessToken,
        path: `/zones/${encodeURIComponent(input.zoneId)}/dns_records`,
        params,
        perPage: 100,
        context: 'send',
      })
    ).resources;
    if (
      records.some(
        (record) =>
          !providerString(record?.type, 20) ||
          !providerString(record?.name, 253) ||
          !providerString(record?.content, 4_096) ||
          (record.priority !== undefined && !Number.isFinite(record.priority)),
      )
    ) {
      invalidProviderResources('Cloudflare');
    }
    out.push(...records);
  }
  return out;
}

export function hasNonCloudflareMx(
  records: Array<{ content: string }>,
  expectedRecords: ProviderDnsRecord[],
): boolean {
  const allowed = new Set(
    expectedRecords
      .filter((record) => record.type.toUpperCase() === 'MX')
      .map((record) => normalizedDnsTarget(record.value)),
  );
  return records.some((record) => !allowed.has(normalizedDnsTarget(String(record.content))));
}

function validCloudflareRoutingSettings(value: unknown): value is CloudflareRoutingSettings {
  if (!providerObject(value)) return false;
  return (
    providerString(value.id, 100) &&
    typeof value.enabled === 'boolean' &&
    providerString(value.name, 253) &&
    (value.status === undefined ||
      ['ready', 'unconfigured', 'misconfigured', 'misconfigured/locked', 'unlocked'].includes(
        String(value.status),
      )) &&
    (value.support_subaddress === undefined || typeof value.support_subaddress === 'boolean')
  );
}

export function cloudflareRoutingReady(settings: CloudflareRoutingSettings): boolean {
  return settings.enabled && settings.status === 'ready';
}

export async function getCloudflareRoutingSettings(input: {
  accessToken: string;
  zoneId: string;
}): Promise<CloudflareRoutingSettings> {
  const settings = await cloudflareRequest<unknown>(
    input.accessToken,
    `/zones/${encodeURIComponent(input.zoneId)}/email/routing`,
  );
  if (!validCloudflareRoutingSettings(settings)) invalidProviderResources('Cloudflare');
  return settings;
}

export async function enableCloudflareSubaddressing(input: {
  accessToken: string;
  zoneId: string;
}): Promise<CloudflareRoutingSettings> {
  const settings = await cloudflareRequest<unknown>(
    input.accessToken,
    `/zones/${encodeURIComponent(input.zoneId)}/email/routing`,
    { method: 'PATCH', body: JSON.stringify({ support_subaddress: true }) },
  );
  if (!validCloudflareRoutingSettings(settings)) invalidProviderResources('Cloudflare');
  return settings;
}

export async function getCloudflareRoutingDns(input: {
  accessToken: string;
  zoneId: string;
  zoneName: string;
  domain: string;
}): Promise<{ records: ProviderDnsRecord[]; missing: ProviderDnsRecord[] }> {
  const isZoneApex = input.domain.toLowerCase() === input.zoneName.toLowerCase();
  const params = isZoneApex
    ? ''
    : `?${new URLSearchParams({ subdomain: input.domain }).toString()}`;
  const result = await cloudflareRequest<unknown>(
    input.accessToken,
    `/zones/${encodeURIComponent(input.zoneId)}/email/routing/dns${params}`,
  );
  if (Array.isArray(result)) {
    if (!isZoneApex || !validProviderDnsRecords(result)) invalidProviderResources('Cloudflare');
    return { records: providerDnsRecords(result), missing: [] };
  }
  if (!providerObject(result)) invalidProviderResources('Cloudflare');
  if (result.record !== undefined && !Array.isArray(result.record)) {
    invalidProviderResources('Cloudflare');
  }
  if (result.errors !== undefined && !Array.isArray(result.errors)) {
    invalidProviderResources('Cloudflare');
  }
  const records = result.record ?? [];
  if (!validProviderDnsRecords(records)) invalidProviderResources('Cloudflare');
  const errors = result.errors ?? [];
  if (errors.length > 1_000 || errors.some((error) => !providerObject(error))) {
    invalidProviderResources('Cloudflare');
  }
  const missingRecords = errors.flatMap((error) =>
    providerObject(error) && error.missing !== undefined ? [error.missing] : [],
  );
  if (!validProviderDnsRecords(missingRecords)) invalidProviderResources('Cloudflare');
  return {
    records: providerDnsRecords(records),
    missing: providerDnsRecords(missingRecords),
  };
}

export async function enableCloudflareEmailRouting(input: {
  accessToken: string;
  zoneId: string;
  zoneName: string;
  domain: string;
}): Promise<CloudflareRoutingSettings> {
  const isZoneApex = input.domain.toLowerCase() === input.zoneName.toLowerCase();
  const settings = await cloudflareRequest<unknown>(
    input.accessToken,
    `/zones/${encodeURIComponent(input.zoneId)}/email/routing/dns`,
    isZoneApex
      ? { method: 'POST' }
      : { method: 'POST', body: JSON.stringify({ name: input.domain }) },
  );
  if (!validCloudflareRoutingSettings(settings)) invalidProviderResources('Cloudflare');
  return settings;
}

export async function listCloudflareRoutingRules(input: {
  accessToken: string;
  zoneId: string;
}): Promise<CloudflareRoutingRule[]> {
  const rules = (
    await listCloudflareResources<CloudflareRoutingRule>({
      accessToken: input.accessToken,
      path: `/zones/${encodeURIComponent(input.zoneId)}/email/routing/rules`,
      perPage: 50,
    })
  ).resources;
  if (rules.some((rule) => !validCloudflareRoutingRule(rule))) {
    invalidProviderResources('Cloudflare');
  }
  return rules;
}

export async function createCloudflareRoutingRule(input: {
  accessToken: string;
  zoneId: string;
  address: string;
  workerName: string;
}): Promise<CloudflareRoutingRule> {
  const rule = await cloudflareRequest<unknown>(
    input.accessToken,
    `/zones/${encodeURIComponent(input.zoneId)}/email/routing/rules`,
    {
      method: 'POST',
      body: JSON.stringify({
        name: `Arcops inbox · ${input.address}`,
        enabled: true,
        matchers: [{ type: 'literal', field: 'to', value: input.address }],
        actions: [{ type: 'worker', value: [input.workerName] }],
      }),
    },
  );
  if (!validCloudflareRoutingRule(rule, true)) invalidProviderResources('Cloudflare');
  return rule;
}

export async function updateCloudflareRoutingRule(input: {
  accessToken: string;
  zoneId: string;
  ruleId: string;
  address: string;
  workerName: string;
}): Promise<CloudflareRoutingRule> {
  const rule = await cloudflareRequest<unknown>(
    input.accessToken,
    `/zones/${encodeURIComponent(input.zoneId)}/email/routing/rules/${encodeURIComponent(input.ruleId)}`,
    {
      method: 'PUT',
      body: JSON.stringify({
        name: `Arcops inbox · ${input.address}`,
        enabled: true,
        matchers: [{ type: 'literal', field: 'to', value: input.address }],
        actions: [{ type: 'worker', value: [input.workerName] }],
      }),
    },
  );
  if (!validCloudflareRoutingRule(rule, true)) invalidProviderResources('Cloudflare');
  return rule;
}

/**
 * Disable an Arcops-managed literal rule in place (enabled=false) while
 * preserving its name, matchers, and actions. Disabling is not deletion:
 * the rule stays in Cloudflare so the address can be re-enabled later and the
 * pre-change shape is retained for readback/rollback.
 */
export async function disableCloudflareRoutingRule(input: {
  accessToken: string;
  zoneId: string;
  rule: CloudflareRoutingRule;
}): Promise<CloudflareRoutingRule> {
  if (!input.rule.id) {
    throw new EmailIntegrationError(
      'cloudflare_address_rule_id_missing',
      'Cloudflare returned the address rule without an identifier, so Arcops cannot disable it safely.',
      502,
    );
  }
  const body: Record<string, unknown> = { enabled: false };
  if (input.rule.name) body.name = input.rule.name;
  if (input.rule.matchers) body.matchers = input.rule.matchers;
  if (input.rule.actions) body.actions = input.rule.actions;
  const rule = await cloudflareRequest<unknown>(
    input.accessToken,
    `/zones/${encodeURIComponent(input.zoneId)}/email/routing/rules/${encodeURIComponent(input.rule.id)}`,
    { method: 'PUT', body: JSON.stringify(body) },
  );
  if (!validCloudflareRoutingRule(rule, true)) invalidProviderResources('Cloudflare');
  return rule;
}

export async function restoreCloudflareRoutingRule(input: {
  accessToken: string;
  zoneId: string;
  ruleId: string;
  name: string;
  enabled: boolean;
  matcher: { type: string; field: string; value: string };
  action: { type: string; value: string };
}): Promise<CloudflareRoutingRule> {
  const rule = await cloudflareRequest<unknown>(
    input.accessToken,
    `/zones/${encodeURIComponent(input.zoneId)}/email/routing/rules/${encodeURIComponent(input.ruleId)}`,
    {
      method: 'PUT',
      body: JSON.stringify({
        name: input.name,
        enabled: input.enabled,
        matchers: [input.matcher],
        actions: [{ type: input.action.type, value: [input.action.value] }],
      }),
    },
  );
  if (!validCloudflareRoutingRule(rule, true)) invalidProviderResources('Cloudflare');
  return rule;
}

export function cloudflareWorkerName(connectionUid: string): string {
  return `arcops-inbox-${connectionUid.replace(/^epc_/, '').slice(0, 24)}`;
}

async function cloudflareResourceExists(accessToken: string, path: string): Promise<boolean> {
  try {
    await cloudflareRequest(accessToken, path);
    return true;
  } catch (error) {
    if (error instanceof EmailIntegrationError && error.code === 'cloudflare_http_404')
      return false;
    throw error;
  }
}

async function readCloudflareWorkerSource(response: Response): Promise<string> {
  let body: string;
  try {
    body = await readBoundedResponseText(response, MAX_WORKER_SOURCE_BYTES);
  } catch (error) {
    if (error instanceof ProviderResponseTooLargeError) {
      throw new EmailIntegrationError(
        'cloudflare_worker_source_invalid',
        'Cloudflare Worker source is too large.',
        502,
      );
    }
    throw error;
  }
  const contentType = response.headers.get('content-type') ?? '';
  if (!contentType.toLowerCase().startsWith('multipart/form-data')) return body;
  try {
    const form = await new Response(body, { headers: { 'content-type': contentType } }).formData();
    const module = form.get('worker.mjs');
    if (typeof module === 'string') return module;
    if (module instanceof Blob) return module.text();
  } catch {
    // The provider response is untrusted. Fall through to one stable error.
  }
  throw new EmailIntegrationError(
    'cloudflare_worker_source_invalid',
    'Cloudflare returned Worker content without the expected entry module.',
    502,
  );
}

export async function getCloudflareWorkerState(input: {
  accessToken: string;
  accountId: string;
  workerName: string;
  webhookUrl: string;
}): Promise<{ exists: boolean; webhookUrlMatches: boolean; sourceMatches: boolean }> {
  try {
    const settingsPath = `/accounts/${encodeURIComponent(input.accountId)}/workers/scripts/${encodeURIComponent(input.workerName)}`;
    const [settings, sourceResponse] = await Promise.all([
      cloudflareRequest<unknown>(input.accessToken, `${settingsPath}/settings`),
      providerReadFetch(
        `${CLOUDFLARE_API}${settingsPath}/content/v2`,
        {
          headers: headers(input.accessToken),
        },
        { timeoutMs: TIMEOUT_MS },
      ),
    ]);
    if (!sourceResponse.ok) {
      throw classifyCloudflareProviderError({
        status: sourceResponse.status,
        message: `Cloudflare returned HTTP ${sourceResponse.status} while reading Worker source.`,
        context: 'receive',
      });
    }
    const source = await readCloudflareWorkerSource(sourceResponse);
    if (!providerObject(settings)) invalidProviderResources('Cloudflare');
    const bindings = settings.bindings ?? [];
    if (!Array.isArray(bindings) || bindings.length > 1_000) {
      invalidProviderResources('Cloudflare');
    }
    const binding = bindings.find(
      (item) => providerObject(item) && item.name === 'ARCOPS_INBOX_URL',
    );
    if (
      binding !== undefined &&
      (!providerObject(binding) ||
        !providerString(binding.type, 100) ||
        !providerString(binding.text, 4_096))
    )
      invalidProviderResources('Cloudflare');
    return {
      exists: true,
      webhookUrlMatches: binding?.type === 'plain_text' && binding?.text === input.webhookUrl,
      sourceMatches: source.trim() === CLOUDFLARE_WORKER_SOURCE.trim(),
    };
  } catch (error) {
    if (error instanceof EmailIntegrationError && error.code === 'cloudflare_http_404') {
      return { exists: false, webhookUrlMatches: false, sourceMatches: false };
    }
    throw error;
  }
}

export async function cloudflareWorkerSecretExists(input: {
  accessToken: string;
  accountId: string;
  workerName: string;
}): Promise<boolean> {
  return cloudflareResourceExists(
    input.accessToken,
    `/accounts/${encodeURIComponent(input.accountId)}/workers/scripts/${encodeURIComponent(input.workerName)}/secrets/ARCOPS_INBOX_SECRET`,
  );
}

const CLOUDFLARE_WORKER_SOURCE = `export default {
  async email(message, env) {
    const rawAuth = message.headers?.get("authentication-results");
    const edgeAuth = rawAuth ? rawAuth.split(/,\\s*(?=[a-z0-9._-]+\\s*;)/i)[0].trim().slice(0, 2048) : "";
    const headers = {
      "Authorization": "Bearer " + env.ARCOPS_INBOX_SECRET,
      "x-envelope-to": message.to
    };
    if (edgeAuth) headers["x-arcops-auth-results"] = edgeAuth;
    const response = await fetch(env.ARCOPS_INBOX_URL, {
      method: "POST",
      headers,
      body: message.raw
    });
    if (!response.ok) throw new Error("arcops_ingest_" + response.status);
  }
};`;

export async function deployCloudflareInboxWorker(input: {
  accessToken: string;
  accountId: string;
  workerName: string;
  webhookUrl: string;
}): Promise<void> {
  const form = new FormData();
  form.append(
    'metadata',
    new Blob(
      [
        JSON.stringify({
          main_module: 'worker.mjs',
          compatibility_date: '2026-08-01',
          bindings: [{ type: 'plain_text', name: 'ARCOPS_INBOX_URL', text: input.webhookUrl }],
        }),
      ],
      { type: 'application/json' },
    ),
    'metadata.json',
  );
  form.append(
    'worker.mjs',
    new Blob([CLOUDFLARE_WORKER_SOURCE], { type: 'application/javascript+module' }),
    'worker.mjs',
  );
  await cloudflareRequest(
    input.accessToken,
    `/accounts/${encodeURIComponent(input.accountId)}/workers/scripts/${encodeURIComponent(input.workerName)}`,
    { method: 'PUT', body: form },
  );
}

export async function setCloudflareInboxWorkerSecret(input: {
  accessToken: string;
  accountId: string;
  workerName: string;
  webhookSecret: string;
}): Promise<void> {
  await cloudflareRequest(
    input.accessToken,
    `/accounts/${encodeURIComponent(input.accountId)}/workers/scripts/${encodeURIComponent(input.workerName)}/secrets`,
    {
      method: 'PUT',
      body: JSON.stringify({
        name: 'ARCOPS_INBOX_SECRET',
        text: input.webhookSecret,
        type: 'secret_text',
      }),
    },
  );
}

export function newConnectionWebhookSecret(): string {
  return crypto.randomBytes(32).toString('base64url');
}

export async function listCloudflareSendingSubdomains(input: {
  accessToken: string;
  zoneId: string;
}): Promise<CloudflareSendingSubdomain[]> {
  const subdomains = await cloudflareRequest<CloudflareSendingSubdomain[]>(
    input.accessToken,
    `/zones/${encodeURIComponent(input.zoneId)}/email/sending/subdomains`,
    {},
    'send',
  );
  if (
    !Array.isArray(subdomains) ||
    subdomains.some((subdomain) => !validCloudflareSendingSubdomain(subdomain))
  ) {
    invalidProviderResources('Cloudflare');
  }
  return subdomains;
}

export async function ensureCloudflareSendingSubdomain(input: {
  accessToken: string;
  zoneId: string;
  domain: string;
  existing: CloudflareSendingSubdomain | null;
}): Promise<CloudflareSendingSubdomain> {
  if (input.existing?.enabled) return input.existing;
  const subdomain = await cloudflareRequest<unknown>(
    input.accessToken,
    `/zones/${encodeURIComponent(input.zoneId)}/email/sending/subdomains`,
    { method: 'POST', body: JSON.stringify({ name: input.domain }) },
    'send',
  );
  if (!validCloudflareSendingSubdomain(subdomain)) invalidProviderResources('Cloudflare');
  return subdomain;
}

export async function getCloudflareSendingDns(input: {
  accessToken: string;
  zoneId: string;
  subdomainId: string;
}): Promise<ProviderDnsRecord[]> {
  const records = await cloudflareRequest<unknown>(
    input.accessToken,
    `/zones/${encodeURIComponent(input.zoneId)}/email/sending/subdomains/${encodeURIComponent(input.subdomainId)}/dns`,
  );
  if (!validProviderDnsRecords(records)) invalidProviderResources('Cloudflare');
  return providerDnsRecords(records);
}
