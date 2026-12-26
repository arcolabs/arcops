// Local-triage routing, policy checks, and deterministic auto-responder loop
// guards. Lives in its own zero-db-singleton module (mirroring inbox-cursor.ts)
// so tenant.ts -> mika-tasks.ts and route/store-action callers can reuse it
// without creating circular dependencies or breaking test mocks of @/lib/inbox.

import crypto from 'node:crypto';
import { and, eq, inArray, or, sql } from 'drizzle-orm';

import { organization, productUsers, siteAgentPolicies, sites, stripeCustomers } from '@/db/schema';
import type { DBOrTx } from '@/db/types';

export type InboundHeaders = Record<string, string | string[] | undefined>;

export const DEFAULT_LOCAL_TRIAGE_DOMAINS: readonly string[] = [];

const NO_REPLY_SENDER_RE = /^(?:no-reply|noreply)@/i;
const BOUNCE_AUTO_REPLY_SENDER_RE = /^(?:mailer-daemon|postmaster|bounce|auto-reply|autoreply)@/i;
const AUTO_RESPONDER_SENDER_RE =
  /^(?:no-reply|noreply|mailer-daemon|postmaster|bounce|auto-reply|autoreply)@/i;
const AUTO_RESPONDER_SUBJECT_RE =
  /^(?:Auto(?:matic)?(?:[\s-]+)?Reply|Out of Office|Undeliverable|Delivery Status Notification|Mail delivery failed)\b/i;
const AUTO_RESPONDER_PRECEDENCE_RE = /^(?:bulk|junk|list|auto[_-]reply)$/i;

/** Parse an RFC 5322 From header. Accepts `"Name" <addr>` and bare `addr`. */
export function parseEmailHeader(raw: string): { email: string; name: string | null } {
  const match = raw.match(/^\s*(?:"?([^"<]*)"?\s*)?<([^>]+)>\s*$/);
  if (match) {
    const name = match[1]?.trim() || null;
    return { email: match[2].trim().toLowerCase(), name };
  }
  return { email: raw.trim().toLowerCase(), name: null };
}

function normalizeTriageDomain(raw: string | null | undefined): string | null {
  if (typeof raw !== 'string') return null;
  const cleaned = raw
    .trim()
    .toLowerCase()
    .replace(/^[a-z][a-z0-9+.-]*:\/\//, '')
    .replace(/[/?#].*$/, '')
    .replace(/:\d+$/, '')
    .replace(/\.+$/, '')
    .replace(/^www\./, '');
  return cleaned || null;
}

export function parseLocalTriageDomainsEnv(
  envValue: string | undefined = process.env.NOUS_LOCAL_TRIAGE_DOMAINS,
): string[] {
  if (!envValue || typeof envValue !== 'string') return [];
  const out: string[] = [];
  for (const part of envValue.split(/[,;\s]+/)) {
    const normalized = normalizeTriageDomain(part);
    if (normalized && !out.includes(normalized)) out.push(normalized);
  }
  return out;
}

/**
 * Returns true when `domain` is self-managed (handled by local bridge instead
 * of cloud triage) via `NOUS_LOCAL_TRIAGE_DOMAINS` (or `DEFAULT_LOCAL_TRIAGE_DOMAINS`).
 */
export function isSelfManagedLocalTriageDomain(
  domain: string | null | undefined,
  envValue: string | undefined = process.env.NOUS_LOCAL_TRIAGE_DOMAINS,
): boolean {
  const normalized = normalizeTriageDomain(domain);
  if (!normalized) return false;
  const domains = new Set<string>([
    ...DEFAULT_LOCAL_TRIAGE_DOMAINS,
    ...parseLocalTriageDomainsEnv(envValue),
  ]);
  for (const candidate of domains) {
    if (normalized === candidate || normalized.endsWith(`.${candidate}`)) {
      return true;
    }
  }
  return false;
}

function asPlainRecord(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

/**
 * Checks site_agent_policies and organization.metadata._arcops_settings for an
 * explicit opt-out from cloud Mika triage.
 */
export function isCloudTriageDisabledByPolicy(input: {
  enabledWorkflowsJson?: unknown;
  rateLimitsJson?: unknown;
  orgMetadata?: string | Record<string, unknown> | null;
}): boolean {
  const workflows = asPlainRecord(input.enabledWorkflowsJson);
  if (
    workflows &&
    (workflows.inbox_triage === false ||
      workflows.cloud_triage === false ||
      workflows.inboxTriage === false ||
      workflows.cloudTriage === false)
  ) {
    return true;
  }

  const rateLimits = asPlainRecord(input.rateLimitsJson);
  if (
    rateLimits &&
    (rateLimits.cloudTriage === false ||
      rateLimits.disableCloudTriage === true ||
      rateLimits.cloud_triage === false ||
      rateLimits.disable_cloud_triage === true)
  ) {
    return true;
  }

  let parsedOrgMeta: Record<string, unknown> | null = null;
  if (typeof input.orgMetadata === 'string' && input.orgMetadata.trim()) {
    try {
      parsedOrgMeta = asPlainRecord(JSON.parse(input.orgMetadata));
    } catch {
      parsedOrgMeta = null;
    }
  } else {
    parsedOrgMeta = asPlainRecord(input.orgMetadata);
  }
  if (parsedOrgMeta) {
    const settings = asPlainRecord(parsedOrgMeta._arcops_settings);
    if (
      settings &&
      (settings.cloudTriage === false ||
        settings.disableCloudTriage === true ||
        settings.cloud_triage === false ||
        settings.disable_cloud_triage === true)
    ) {
      return true;
    }
    if (parsedOrgMeta.cloudTriage === false || parsedOrgMeta.disableCloudTriage === true) {
      return true;
    }
  }

  return false;
}

export function readInboundHeaderValues(
  headers: InboundHeaders | undefined,
  headerName: string,
): string[] {
  if (!headers || typeof headers !== 'object') return [];
  const target = headerName.toLowerCase();
  const values: string[] = [];
  for (const [key, raw] of Object.entries(headers)) {
    if (key.toLowerCase() !== target) continue;
    if (typeof raw === 'string') {
      const trimmed = raw.trim();
      if (trimmed) values.push(trimmed);
    } else if (Array.isArray(raw)) {
      for (const item of raw) {
        if (typeof item === 'string') {
          const trimmed = item.trim();
          if (trimmed) values.push(trimmed);
        }
      }
    }
  }
  return values;
}

export const INBOUND_SHIELD_HEADER_NAMES = [
  'auto-submitted',
  'x-auto-response-suppress',
  'precedence',
  'list-unsubscribe',
  'list-unsubscribe-post',
  'list-id',
  'feedback-id',
  'authentication-results',
  'return-path',
  'reply-to',
  'x-campaign-id',
  'x-mailgun-tag',
  'x-mc-user',
  'x-sg-eid',
  'x-ses-outgoing',
  'x-pm-message-id',
  'x-hubspot-mid',
] as const;
const MAX_INBOUND_HEADER_LENGTH = 1_000;

function normalizeHeaderEntryValue(raw: unknown): string | string[] | undefined {
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    return trimmed ? trimmed.slice(0, MAX_INBOUND_HEADER_LENGTH) : undefined;
  }
  if (Array.isArray(raw)) {
    const list = raw
      .filter((item): item is string => typeof item === 'string')
      .map((item) => item.trim().slice(0, MAX_INBOUND_HEADER_LENGTH))
      .filter((item) => item.length > 0);
    return list.length > 0 ? list : undefined;
  }
  if (raw && typeof raw === 'object') {
    const record = raw as Record<string, unknown>;
    if (typeof record.text === 'string') {
      const trimmed = record.text.trim();
      return trimmed ? trimmed.slice(0, MAX_INBOUND_HEADER_LENGTH) : undefined;
    }
    if (typeof record.value === 'string') {
      const trimmed = record.value.trim();
      return trimmed ? trimmed.slice(0, MAX_INBOUND_HEADER_LENGTH) : undefined;
    }
    if (Array.isArray(record.value)) {
      const addresses = record.value
        .map((entry) =>
          entry &&
          typeof entry === 'object' &&
          typeof (entry as { address?: unknown }).address === 'string'
            ? (entry as { address: string }).address.trim()
            : '',
        )
        .filter((addr) => addr.length > 0);
      if (addresses.length > 0) {
        return addresses.join(', ').slice(0, MAX_INBOUND_HEADER_LENGTH);
      }
    }
  }
  return undefined;
}

function appendInboundHeaderValue(out: InboundHeaders, lower: string, value: string | string[]) {
  const incoming = Array.isArray(value) ? value : [value];
  const existing = out[lower];
  const merged = Array.isArray(existing)
    ? [...existing]
    : typeof existing === 'string'
      ? [existing]
      : [];
  for (const item of incoming) {
    const cleaned = item.trim().slice(0, MAX_INBOUND_HEADER_LENGTH);
    if (cleaned && !merged.includes(cleaned)) {
      merged.push(cleaned);
    }
  }
  if (merged.length === 1) out[lower] = merged[0]!;
  else if (merged.length > 1) out[lower] = merged;
}

function collectLeafStrings(raw: unknown, depth = 0): string[] {
  if (depth > 4 || raw == null) return [];
  if (typeof raw === 'string') {
    const trimmed = raw.trim().slice(0, MAX_INBOUND_HEADER_LENGTH);
    return trimmed ? [trimmed] : [];
  }
  if (Array.isArray(raw)) {
    return raw.flatMap((item) => collectLeafStrings(item, depth + 1));
  }
  if (typeof raw === 'object') {
    return Object.values(raw as Record<string, unknown>).flatMap((val) =>
      collectLeafStrings(val, depth + 1),
    );
  }
  return [];
}

function unfoldMailparserListHeader(raw: unknown, out: InboundHeaders) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return;
  const record = raw as Record<string, unknown>;
  const listKeyMap: Record<string, string> = {
    id: 'list-id',
    unsubscribe: 'list-unsubscribe',
    'unsubscribe-post': 'list-unsubscribe-post',
  };
  for (const [subKey, targetHeader] of Object.entries(listKeyMap)) {
    const subVal = record[subKey];
    if (subVal === undefined) continue;
    const normalized = normalizeHeaderEntryValue(subVal);
    if (normalized !== undefined) {
      appendInboundHeaderValue(out, targetHeader, normalized);
      continue;
    }
    const leaves = collectLeafStrings(subVal);
    if (leaves.length > 0) {
      appendInboundHeaderValue(out, targetHeader, leaves);
    }
  }
}

function collectInboundShieldEntries(entries: Iterable<[unknown, unknown]>, out: InboundHeaders) {
  for (const [key, raw] of entries) {
    if (typeof key !== 'string') continue;
    const lower = key.toLowerCase();
    // mailparser >= 3 collapses List-* headers into a single `list` structured object.
    if (lower === 'list') {
      unfoldMailparserListHeader(raw, out);
      continue;
    }
    if (
      !INBOUND_SHIELD_HEADER_NAMES.includes(lower as (typeof INBOUND_SHIELD_HEADER_NAMES)[number])
    ) {
      continue;
    }
    const normalized = normalizeHeaderEntryValue(raw);
    if (normalized !== undefined) appendInboundHeaderValue(out, lower, normalized);
  }
}

/**
 * Extracts auto-responder loop-guard and inbound shield headers from a
 * `mailparser` `Map` + `headerLines`, or a plain header object (`ResendReceivedEmail.headers`).
 */
export function extractInboundShieldHeaders(
  headers: unknown,
  headerLines?: ReadonlyArray<{ key?: unknown; line?: unknown }>,
): InboundHeaders | undefined {
  const out: InboundHeaders = {};

  if (Array.isArray(headerLines)) {
    for (const entry of headerLines) {
      if (!entry || typeof entry !== 'object') continue;
      const lower = typeof entry.key === 'string' ? entry.key.toLowerCase() : '';
      if (
        !INBOUND_SHIELD_HEADER_NAMES.includes(lower as (typeof INBOUND_SHIELD_HEADER_NAMES)[number])
      ) {
        continue;
      }
      if (typeof entry.line !== 'string') continue;
      const colonIdx = entry.line.indexOf(':');
      const rawVal = colonIdx >= 0 ? entry.line.slice(colonIdx + 1) : entry.line;
      const trimmed = rawVal.trim().slice(0, MAX_INBOUND_HEADER_LENGTH);
      if (trimmed) appendInboundHeaderValue(out, lower, trimmed);
    }
  }

  if (headers && typeof headers === 'object') {
    const mapLike = headers as {
      get?: (name: string) => unknown;
      entries?: () => IterableIterator<[unknown, unknown]>;
    };

    if (typeof mapLike.entries === 'function') {
      collectInboundShieldEntries(mapLike.entries(), out);
    } else if (typeof mapLike.get === 'function') {
      for (const name of INBOUND_SHIELD_HEADER_NAMES) {
        const normalized = normalizeHeaderEntryValue(mapLike.get(name));
        if (normalized !== undefined) appendInboundHeaderValue(out, name, normalized);
      }
      unfoldMailparserListHeader(mapLike.get('list'), out);
    } else {
      collectInboundShieldEntries(Object.entries(headers as Record<string, unknown>), out);
    }
  }

  return Object.keys(out).length > 0 ? out : undefined;
}

/** Back-compat alias for `extractInboundShieldHeaders`. */
export function extractAutoResponderHeaders(headers: unknown): InboundHeaders | undefined {
  return extractInboundShieldHeaders(headers);
}

/**
 * Deterministic auto-responder / bounce loop guard. Matches machine senders,
 * standard auto-responder subjects, RFC 3834 Auto-Submitted (other than `no`),
 * X-Auto-Response-Suppress, and bulk/auto_reply Precedence headers.
 */
export function isAutoResponderInbound(input: {
  fromEmail: string;
  subject?: string | null;
  headers?: InboundHeaders;
  ignoreNoReplyPrefix?: boolean;
  allowAutomatedNotification?: boolean;
}): boolean {
  const from = parseEmailHeader(input.fromEmail).email.trim();
  if (input.allowAutomatedNotification) {
    // Keep bounce/auto-reply/OOO loop protection while letting legitimate
    // noreply@/Auto-Submitted: auto-generated/Precedence: bulk notifications
    // from tracked directories or transactional verification emails through.
    if (!NO_REPLY_SENDER_RE.test(from) && BOUNCE_AUTO_REPLY_SENDER_RE.test(from)) {
      return true;
    }
    const subject = (input.subject ?? '').trim();
    if (subject && AUTO_RESPONDER_SUBJECT_RE.test(subject)) {
      return true;
    }
    const autoSubmitted = readInboundHeaderValues(input.headers, 'auto-submitted');
    for (const value of autoSubmitted) {
      const primary = value.split(';')[0]?.trim().toLowerCase() ?? '';
      if (primary === 'auto-replied') return true;
    }
    const precedence = readInboundHeaderValues(input.headers, 'precedence');
    if (precedence.some((value) => /^auto[_-]reply$/i.test(value.trim()))) {
      return true;
    }
    return false;
  }
  if (input.ignoreNoReplyPrefix) {
    if (!NO_REPLY_SENDER_RE.test(from) && BOUNCE_AUTO_REPLY_SENDER_RE.test(from)) return true;
  } else if (AUTO_RESPONDER_SENDER_RE.test(from)) {
    return true;
  }

  const subject = (input.subject ?? '').trim();
  if (subject && AUTO_RESPONDER_SUBJECT_RE.test(subject)) return true;

  const autoSubmitted = readInboundHeaderValues(input.headers, 'auto-submitted');
  for (const value of autoSubmitted) {
    const primary = value.split(';')[0]?.trim().toLowerCase() ?? '';
    if (primary && primary !== 'no') return true;
  }

  const autoResponseSuppress = readInboundHeaderValues(input.headers, 'x-auto-response-suppress');
  if (autoResponseSuppress.some((value) => value.length > 0)) return true;

  const precedence = readInboundHeaderValues(input.headers, 'precedence');
  if (precedence.some((value) => AUTO_RESPONDER_PRECEDENCE_RE.test(value))) return true;

  return false;
}

export async function isKnownSiteCustomerEmail(
  dbHandle: DBOrTx,
  siteId: number,
  emails: string | readonly string[],
): Promise<boolean> {
  const rawList = typeof emails === 'string' ? [emails] : emails;
  const normalized = [
    ...new Set(
      rawList
        .map((raw) => parseEmailHeader(raw).email.trim().toLowerCase())
        .filter((email) => email.length > 0 && email.includes('@')),
    ),
  ];
  if (normalized.length === 0) return false;

  const emailHashes = normalized.map((email) =>
    crypto.createHash('sha256').update(email).digest('hex'),
  );
  const lowerEmailsSql = sql.join(
    normalized.map((email) => sql`${email}`),
    sql`, `,
  );

  const customerRows = await dbHandle
    .select({ id: stripeCustomers.id })
    .from(stripeCustomers)
    .where(
      and(
        eq(stripeCustomers.siteId, siteId),
        or(
          inArray(stripeCustomers.emailHash, emailHashes),
          sql`lower(${stripeCustomers.email}) IN (${lowerEmailsSql})`,
        ),
      ),
    )
    .limit(1);
  if (Array.isArray(customerRows) && customerRows.length > 0) return true;

  const userRows = await dbHandle
    .select({ id: productUsers.id })
    .from(productUsers)
    .where(
      and(
        eq(productUsers.siteId, siteId),
        or(
          inArray(productUsers.emailHash, emailHashes),
          sql`lower(${productUsers.email}) IN (${lowerEmailsSql})`,
        ),
      ),
    )
    .limit(1);
  return Array.isArray(userRows) && userRows.length > 0;
}

export async function loadSiteTriagePolicyState(
  dbHandle: DBOrTx,
  siteId: number,
  orgId: string | null,
) {
  const [policyRows, orgMetaRows] = await Promise.all([
    dbHandle
      .select({
        enabledWorkflowsJson: siteAgentPolicies.enabledWorkflowsJson,
        rateLimitsJson: siteAgentPolicies.rateLimitsJson,
      })
      .from(siteAgentPolicies)
      .where(eq(siteAgentPolicies.siteId, siteId))
      .limit(1),
    orgId
      ? dbHandle
          .select({ metadata: organization.metadata })
          .from(organization)
          .where(eq(organization.id, orgId))
          .limit(1)
      : Promise.resolve([]),
  ]);
  return {
    enabledWorkflowsJson: policyRows[0]?.enabledWorkflowsJson,
    rateLimitsJson: policyRows[0]?.rateLimitsJson,
    orgMetadata: orgMetaRows[0]?.metadata ?? null,
  };
}

/**
 * Checks whether cloud Mika triage is disabled for `siteId` via self-managed
 * domain matching or site/org policy, using the caller's db or transaction.
 */
export async function isCloudTriageDisabledOnDb(
  dbHandle: DBOrTx,
  siteId: number,
  opts?: {
    domain?: string | null;
    orgId?: string | null;
  },
): Promise<boolean> {
  if (opts?.domain !== undefined) {
    if (isSelfManagedLocalTriageDomain(opts.domain)) return true;
    if (opts.orgId !== undefined) {
      return isCloudTriageDisabledByPolicy(
        await loadSiteTriagePolicyState(dbHandle, siteId, opts.orgId),
      );
    }
  }

  const [siteRow] = await dbHandle
    .select({ id: sites.id, orgId: sites.orgId, domain: sites.domain })
    .from(sites)
    .where(eq(sites.id, siteId))
    .limit(1);
  if (!siteRow) return false;
  if (isSelfManagedLocalTriageDomain(siteRow.domain)) return true;

  return isCloudTriageDisabledByPolicy(
    await loadSiteTriagePolicyState(dbHandle, siteId, siteRow.orgId),
  );
}
