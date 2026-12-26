// IndexNow capability: key-file domain verification, site credentials, and
// the durable submission pipeline. It was extracted from bing.ts — it is an
// independent provider sharing only the submission-queue mechanics
// (fixedError / normalizeHost / drainProviderResponse / SUBMISSION_LEASE_MS).

import crypto from 'node:crypto';
import type { LookupAddress, LookupOptions } from 'node:dns';
import dns from 'node:dns/promises';
import type http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import { and, eq, inArray, isNull, lt, or, sql } from 'drizzle-orm';

import { indexNowSiteCredentials, indexNowSubmissions, sites } from '@/db/schema';
import { currentCiphertextKeyId, decrypt, encrypt } from '@/lib/crypto';
import { systemDb } from '@/lib/db/tenant';
import { isNonPublicIpLiteral } from '@/lib/events/url-guard';
import { insertTransactionalCredentialAudit } from '@/lib/transactional-audit';
import {
  BingIntegrationError,
  drainProviderResponse,
  FETCH_TIMEOUT_MS,
  fixedError,
  normalizeHost,
  SUBMISSION_LEASE_MS,
  type SubmissionAttemptResult,
} from './bing';

const INDEXNOW_ENDPOINT = 'https://api.indexnow.org/indexnow';

const INDEXNOW_MAX_URLS = 10_000;

export function indexNowEnabled(): boolean {
  return process.env.INDEXNOW_ENABLED === '1';
}

export function validateIndexNowUrls(urls: string[], siteDomain: string): boolean {
  const host = normalizeHost(siteDomain);
  if (!host || urls.length < 1 || urls.length > INDEXNOW_MAX_URLS) return false;
  return urls.every((value) => {
    try {
      const url = new URL(value);
      return (
        url.protocol === 'https:' &&
        url.hostname.toLowerCase() === host &&
        !url.username &&
        !url.password &&
        !url.port
      );
    } catch {
      return false;
    }
  });
}

export type ResolvedPublicAddress = { address: string; family: number };

export type PublicHostLookup = (host: string) => Promise<ResolvedPublicAddress[]>;

export async function resolvePublicHost(
  host: string,
  lookup: PublicHostLookup = async (value) => dns.lookup(value, { all: true, verbatim: true }),
): Promise<ResolvedPublicAddress> {
  const lower = host.toLowerCase();
  if (
    lower === 'localhost' ||
    lower.endsWith('.localhost') ||
    lower.endsWith('.local') ||
    lower.endsWith('.internal')
  )
    throw fixedError('indexnow_key_invalid');
  // IndexNow verification is domain-ownership verification. Reject every IP
  // literal (including public ones) so callers cannot bypass the DNS + pinned
  // TLS/SNI path or smuggle an alternate host representation.
  if (net.isIP(lower)) throw fixedError('indexnow_key_invalid');
  let addresses: ResolvedPublicAddress[];
  try {
    addresses = await lookup(lower);
  } catch {
    throw fixedError('indexnow_key_invalid');
  }
  if (addresses.length === 0 || addresses.some((entry) => isNonPublicIpLiteral(entry.address)))
    throw fixedError('indexnow_key_invalid');
  // Prefer IPv4 when both A and AAAA exist so containers without IPv6 egress connect cleanly.
  const selected =
    addresses.find((entry) => entry.family === 4 && !isNonPublicIpLiteral(entry.address)) ??
    addresses.find((entry) => !isNonPublicIpLiteral(entry.address));
  if (!selected) throw fixedError('indexnow_key_invalid');
  return selected;
}

type PinnedLookupCallback = (
  err: NodeJS.ErrnoException | null,
  address: string | LookupAddress[],
  family?: number,
) => void;

export type PinnedLookupFunction = {
  (hostname: string, options: LookupOptions, callback: PinnedLookupCallback): void;
  (hostname: string, callback: PinnedLookupCallback): void;
};

/** Build a custom `net.connect` / `https.request` lookup pinned to a validated address. */
export function createPinnedLookup(address: ResolvedPublicAddress): PinnedLookupFunction {
  return ((
    _hostname: string,
    optionsOrCallback: LookupOptions | PinnedLookupCallback,
    maybeCallback?: PinnedLookupCallback,
  ) => {
    const callback = typeof optionsOrCallback === 'function' ? optionsOrCallback : maybeCallback;
    const options = typeof optionsOrCallback === 'function' ? undefined : optionsOrCallback;
    if (!callback) return;
    if (options && typeof options === 'object' && options.all) {
      callback(null, [{ address: address.address, family: address.family }]);
      return;
    }
    callback(null, address.address, address.family);
  }) as PinnedLookupFunction;
}

export async function fetchPinnedKeyFile(
  location: URL,
  address: ResolvedPublicAddress,
  requestImpl: (
    options: https.RequestOptions,
    callback?: (res: http.IncomingMessage) => void,
  ) => http.ClientRequest = https.request,
): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const request = requestImpl(
      {
        protocol: 'https:',
        hostname: location.hostname,
        port: 443,
        path: `${location.pathname}${location.search}`,
        method: 'GET',
        headers: { Accept: 'text/plain' },
        servername: location.hostname,
        rejectUnauthorized: true,
        timeout: FETCH_TIMEOUT_MS,
        // Reuse the address validated immediately above at connect time. Node's
        // default resolver is never consulted again, closing DNS-rebinding.
        lookup: createPinnedLookup(address),
      },
      (response) => {
        const chunks: Buffer[] = [];
        let total = 0;
        response.on('data', (chunk: Buffer | string) => {
          const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          total += buffer.length;
          if (total > 16 * 1024) {
            request.destroy(new Error('response_too_large'));
            return;
          }
          chunks.push(buffer);
        });
        response.on('end', () =>
          resolve({
            status: response.statusCode ?? 0,
            body: Buffer.concat(chunks).toString('utf8'),
          }),
        );
        response.on('error', reject);
      },
    );
    const deadline = setTimeout(
      () => request.destroy(new Error('request_deadline')),
      FETCH_TIMEOUT_MS,
    );
    request.on('timeout', () => request.destroy(new Error('request_timeout')));
    request.on('error', (error) => {
      clearTimeout(deadline);
      reject(error);
    });
    request.on('close', () => clearTimeout(deadline));
    request.end();
  });
}

function validateIndexNowKey(key: string): boolean {
  return /^[A-Fa-f0-9]{8,128}$/.test(key);
}

function keyLocationFor(siteDomain: string, key: string, requested: string | undefined): string {
  const host = normalizeHost(siteDomain);
  if (!host) throw fixedError('indexnow_key_invalid');
  const expected = new URL(`https://${host}/${key}.txt`).toString();
  if (requested && requested !== expected) throw fixedError('indexnow_key_invalid');
  return expected;
}

export async function verifyIndexNowKey(input: {
  siteDomain: string;
  key: string;
  keyLocation?: string;
  lookup?: PublicHostLookup;
  fetchKeyFile?: (
    location: URL,
    address: ResolvedPublicAddress,
  ) => Promise<{ status: number; body: string }>;
}): Promise<string> {
  if (!validateIndexNowKey(input.key)) throw fixedError('indexnow_key_invalid');
  const host = normalizeHost(input.siteDomain);
  if (!host) throw fixedError('indexnow_key_invalid');
  const address = await resolvePublicHost(host, input.lookup);
  const location = keyLocationFor(host, input.key, input.keyLocation);
  try {
    const response = await (input.fetchKeyFile
      ? input.fetchKeyFile(new URL(location), address)
      : fetchPinnedKeyFile(new URL(location), address));
    if (response.status !== 200 || response.body.trim() !== input.key)
      throw fixedError('indexnow_key_invalid');
  } catch (error) {
    if (error instanceof BingIntegrationError) throw error;
    throw fixedError('indexnow_key_invalid');
  }
  return location;
}

export async function saveIndexNowCredential(input: {
  siteId: number;
  orgId: string;
  key: string;
  keyLocation?: string;
  actor: { userId?: number | null; email: string };
  createdByUserId?: string | null;
}): Promise<void> {
  const [site] = await systemDb
    .select({ id: sites.id, domain: sites.domain })
    .from(sites)
    .where(and(eq(sites.id, input.siteId), eq(sites.orgId, input.orgId)));
  if (!site) throw fixedError('site_binding_invalid');
  const verificationUrl = await verifyIndexNowKey({
    siteDomain: site.domain,
    key: input.key,
    keyLocation: input.keyLocation,
  });
  const encryptedKey = encrypt(input.key);
  if (!encryptedKey) throw fixedError('credential_invalid');
  await systemDb.transaction(async (tx) => {
    await tx.execute(
      sql`SELECT pg_advisory_xact_lock(hashtext(${`indexnow-credential:${input.orgId}:${input.siteId}`}))`,
    );
    const [existing] = await tx
      .select({
        id: indexNowSiteCredentials.id,
        credentialVersion: indexNowSiteCredentials.credentialVersion,
        credentialUid: indexNowSiteCredentials.credentialUid,
      })
      .from(indexNowSiteCredentials)
      .where(
        and(
          eq(indexNowSiteCredentials.orgId, input.orgId),
          eq(indexNowSiteCredentials.siteId, input.siteId),
        ),
      )
      .for('update')
      .limit(1);
    const nextCredentialVersion = (existing?.credentialVersion ?? 0) + 1;
    const nextAuthorizationVersion = existing
      ? sql`${indexNowSiteCredentials.authorizationVersion} + 1`
      : 1;
    if (existing) {
      await tx
        .update(indexNowSubmissions)
        .set({ status: 'retired', completedAt: new Date(), claimedAt: null })
        .where(
          and(
            eq(indexNowSubmissions.orgId, input.orgId),
            eq(indexNowSubmissions.siteId, input.siteId),
            eq(indexNowSubmissions.credentialId, existing.id),
            inArray(indexNowSubmissions.status, ['pending', 'dispatching']),
          ),
        );
    }
    const row = existing
      ? (
          await tx
            .update(indexNowSiteCredentials)
            .set({
              encryptedKey,
              verificationUrl,
              ciphertextKeyId: currentCiphertextKeyId(),
              credentialVersion: nextCredentialVersion,
              authorizationVersion: nextAuthorizationVersion,
              status: 'active',
              lastVerifiedAt: new Date(),
              lastHealthStatus: 'ok',
              lastHealthError: null,
              updatedAt: new Date(),
            })
            .where(eq(indexNowSiteCredentials.id, existing.id))
            .returning({ credentialUid: indexNowSiteCredentials.credentialUid })
        )[0]
      : (
          await tx
            .insert(indexNowSiteCredentials)
            .values({
              credentialUid: `indexnow_${crypto.randomUUID().replaceAll('-', '')}`,
              orgId: input.orgId,
              siteId: input.siteId,
              encryptedKey,
              verificationUrl,
              ciphertextKeyId: currentCiphertextKeyId(),
              credentialVersion: 1,
              authorizationVersion: 1,
              status: 'active',
              lastVerifiedAt: new Date(),
              lastHealthStatus: 'ok',
              createdByUserId: input.createdByUserId ?? null,
            })
            .returning({ credentialUid: indexNowSiteCredentials.credentialUid })
        )[0];
    if (!row) throw fixedError('indexnow_key_invalid');
    await insertTransactionalCredentialAudit(tx, {
      auditScope: 'tenant',
      orgId: input.orgId,
      actor: input.actor,
      action: 'indexnow.credential_saved',
      targetType: 'indexnow_site_credential',
      targetId: row.credentialUid,
      siteId: input.siteId,
    });
  });
}

export async function disableIndexNowCredential(input: {
  siteId: number;
  orgId: string;
  actor: { userId?: number | null; email: string };
}): Promise<boolean> {
  return systemDb.transaction(async (tx) => {
    await tx.execute(
      sql`SELECT pg_advisory_xact_lock(hashtext(${`indexnow-credential:${input.orgId}:${input.siteId}`}))`,
    );
    const [credential] = await tx
      .select()
      .from(indexNowSiteCredentials)
      .where(
        and(
          eq(indexNowSiteCredentials.orgId, input.orgId),
          eq(indexNowSiteCredentials.siteId, input.siteId),
        ),
      )
      .for('update')
      .limit(1);
    if (!credential) return false;
    await tx
      .update(indexNowSubmissions)
      .set({ status: 'retired', completedAt: new Date(), claimedAt: null })
      .where(
        and(
          eq(indexNowSubmissions.orgId, input.orgId),
          eq(indexNowSubmissions.siteId, input.siteId),
          eq(indexNowSubmissions.credentialId, credential.id),
          inArray(indexNowSubmissions.status, ['pending', 'dispatching']),
        ),
      );
    await tx
      .update(indexNowSiteCredentials)
      .set({
        status: 'disabled',
        authorizationVersion: sql`${indexNowSiteCredentials.authorizationVersion} + 1`,
        credentialVersion: sql`${indexNowSiteCredentials.credentialVersion} + 1`,
        updatedAt: new Date(),
      })
      .where(eq(indexNowSiteCredentials.id, credential.id));
    await insertTransactionalCredentialAudit(tx, {
      auditScope: 'tenant',
      orgId: input.orgId,
      actor: input.actor,
      action: 'indexnow.credential_disabled',
      targetType: 'indexnow_site_credential',
      targetId: credential.credentialUid,
      siteId: input.siteId,
    });
    return true;
  });
}

export async function getIndexNowDoctor(siteId: number) {
  const [row] = await systemDb
    .select({
      credential: indexNowSiteCredentials,
      site: { id: sites.id, orgId: sites.orgId, domain: sites.domain },
    })
    .from(sites)
    .leftJoin(
      indexNowSiteCredentials,
      and(
        eq(indexNowSiteCredentials.siteId, sites.id),
        eq(indexNowSiteCredentials.orgId, sites.orgId),
      ),
    )
    .where(eq(sites.id, siteId));
  if (!row?.site) return null;
  const credential = row.credential;
  return {
    provider: 'indexnow',
    site_id: row.site.id,
    status: credential?.status === 'active' ? 'ready' : 'blocked',
    health: {
      status: credential?.lastHealthStatus ?? 'unknown',
      checked_at: credential?.lastVerifiedAt ?? null,
      error: credential?.lastHealthError ?? null,
    },
    provider_freshness: 'unknown' as const,
    remediation: credential?.status === 'active' ? ('auto' as const) : ('admin' as const),
    enabled: indexNowEnabled(),
  };
}

type IndexNowSubmissionClaim = {
  id: number;
  orgId: string;
  siteId: number;
  urls: string[];
  host: string;
  encryptedKey: string;
  ciphertextKeyId: string | null;
  verificationUrl: string;
};

async function claimIndexNowSubmission(
  id: number,
): Promise<IndexNowSubmissionClaim | SubmissionAttemptResult> {
  return systemDb.transaction(async (tx) => {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${`indexnow-submit:${id}`}))`);
    const [current] = await tx
      .select({
        credential: indexNowSiteCredentials,
        site: { id: sites.id, orgId: sites.orgId, domain: sites.domain },
        submission: indexNowSubmissions,
      })
      .from(indexNowSubmissions)
      .innerJoin(
        sites,
        and(eq(sites.id, indexNowSubmissions.siteId), eq(sites.orgId, indexNowSubmissions.orgId)),
      )
      .innerJoin(
        indexNowSiteCredentials,
        and(
          eq(indexNowSiteCredentials.id, indexNowSubmissions.credentialId),
          eq(indexNowSiteCredentials.orgId, indexNowSubmissions.orgId),
          eq(indexNowSiteCredentials.siteId, indexNowSubmissions.siteId),
        ),
      )
      .where(eq(indexNowSubmissions.id, id))
      .for('update')
      .limit(1);
    if (!current) return { kind: 'missing' };
    const { credential, site, submission } = current;
    const leaseExpired =
      submission.status === 'dispatching' &&
      (!submission.claimedAt || Date.now() - submission.claimedAt.getTime() >= SUBMISSION_LEASE_MS);
    if (
      submission.status === 'accepted' ||
      submission.status === 'failed' ||
      submission.status === 'rejected' ||
      submission.status === 'retired'
    ) {
      return { kind: 'missing' };
    }
    if (submission.status === 'dispatching' && !leaseExpired) return { kind: 'busy' };
    if (
      credential.status !== 'active' ||
      !credential.encryptedKey ||
      !credential.verificationUrl ||
      credential.authorizationVersion !== submission.authorizationVersion ||
      credential.credentialVersion !== submission.credentialVersion
    ) {
      await tx
        .update(indexNowSubmissions)
        .set({ status: 'retired', completedAt: new Date(), claimedAt: null })
        .where(eq(indexNowSubmissions.id, id));
      return { kind: 'retired' };
    }
    const host = normalizeHost(site.domain);
    if (!host) {
      await tx
        .update(indexNowSubmissions)
        .set({ status: 'failed', completedAt: new Date(), claimedAt: null })
        .where(eq(indexNowSubmissions.id, id));
      return { kind: 'failed', error: fixedError('indexnow_host_mismatch') };
    }
    const now = new Date();
    const [claimed] = await tx
      .update(indexNowSubmissions)
      .set({
        status: 'dispatching',
        claimedAt: now,
        attemptCount: sql`${indexNowSubmissions.attemptCount} + 1`,
      })
      .where(
        and(
          eq(indexNowSubmissions.id, id),
          or(
            eq(indexNowSubmissions.status, 'pending'),
            eq(indexNowSubmissions.status, 'dispatching'),
          ),
        ),
      )
      .returning({ id: indexNowSubmissions.id });
    if (!claimed) return { kind: 'busy' };
    return {
      id,
      orgId: site.orgId,
      siteId: site.id,
      urls: submission.urlsJson,
      host,
      encryptedKey: credential.encryptedKey,
      ciphertextKeyId: credential.ciphertextKeyId,
      verificationUrl: credential.verificationUrl,
    } satisfies IndexNowSubmissionClaim;
  });
}

async function finalizeIndexNowSubmission(
  id: number,
  status: 'accepted' | 'failed',
  responseStatus: number | null = null,
): Promise<boolean> {
  const [row] = await systemDb
    .update(indexNowSubmissions)
    .set({
      status,
      responseStatus,
      completedAt: new Date(),
      claimedAt: null,
    })
    .where(and(eq(indexNowSubmissions.id, id), eq(indexNowSubmissions.status, 'dispatching')))
    .returning({ id: indexNowSubmissions.id });
  return Boolean(row);
}

async function runIndexNowSubmission(id: number): Promise<SubmissionAttemptResult> {
  const claim = await claimIndexNowSubmission(id);
  if (!('id' in claim)) return claim;
  try {
    const key = decrypt(claim.encryptedKey, claim.ciphertextKeyId);
    if (!key) throw fixedError('credential_invalid');
    const response = await fetch(INDEXNOW_ENDPOINT, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json; charset=utf-8', Accept: 'application/json' },
      body: JSON.stringify({
        host: claim.host,
        key,
        keyLocation: claim.verificationUrl,
        urlList: claim.urls,
      }),
      redirect: 'error',
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
    const status = response.status;
    await drainProviderResponse(response);
    if (![200, 202].includes(status)) throw fixedError('provider_request_failed');
    if (!(await finalizeIndexNowSubmission(id, 'accepted', status))) return { kind: 'retired' };
    return { kind: 'accepted', status };
  } catch (error) {
    const integrationError =
      error instanceof BingIntegrationError ? error : fixedError('provider_request_failed');
    await finalizeIndexNowSubmission(id, 'failed', integrationError.httpStatus);
    return { kind: 'failed', error: integrationError };
  }
}

export async function runPendingIndexNowSubmissions(
  limit = 10,
): Promise<{ attempted: number; accepted: number; failed: number; retired: number }> {
  const staleAt = new Date(Date.now() - SUBMISSION_LEASE_MS);
  const rows = await systemDb
    .select({ id: indexNowSubmissions.id })
    .from(indexNowSubmissions)
    .where(
      or(
        eq(indexNowSubmissions.status, 'pending'),
        and(
          eq(indexNowSubmissions.status, 'dispatching'),
          or(isNull(indexNowSubmissions.claimedAt), lt(indexNowSubmissions.claimedAt, staleAt)),
        ),
      ),
    )
    .limit(Math.max(1, Math.min(limit, 100)));
  const result = { attempted: 0, accepted: 0, failed: 0, retired: 0 };
  for (const row of rows) {
    result.attempted += 1;
    const outcome = await runIndexNowSubmission(row.id);
    if (outcome.kind === 'accepted') result.accepted += 1;
    else if (outcome.kind === 'failed') result.failed += 1;
    else if (outcome.kind === 'retired') result.retired += 1;
  }
  return result;
}

export async function submitIndexNow(input: {
  siteId: number;
  urls: string[];
  expectedCredentialVersion?: number;
}): Promise<{ accepted: true; status: number; urlCount: number }> {
  if (!indexNowEnabled()) throw fixedError('indexnow_disabled');
  if (!Array.isArray(input.urls) || input.urls.length < 1 || input.urls.length > INDEXNOW_MAX_URLS)
    throw fixedError('indexnow_host_mismatch');
  const [row] = await systemDb
    .select({
      credential: indexNowSiteCredentials,
      site: { id: sites.id, orgId: sites.orgId, domain: sites.domain },
    })
    .from(sites)
    .innerJoin(
      indexNowSiteCredentials,
      and(
        eq(indexNowSiteCredentials.siteId, sites.id),
        eq(indexNowSiteCredentials.orgId, sites.orgId),
        eq(indexNowSiteCredentials.status, 'active'),
      ),
    )
    .where(eq(sites.id, input.siteId));
  if (!row?.credential || !row.site) throw fixedError('provider_binding_retired');
  if (
    input.expectedCredentialVersion != null &&
    row.credential.credentialVersion !== input.expectedCredentialVersion
  )
    throw fixedError('provider_binding_retired');
  const key = decrypt(row.credential.encryptedKey, row.credential.ciphertextKeyId);
  if (!key || !row.credential.verificationUrl) throw fixedError('credential_invalid');
  const host = normalizeHost(row.site.domain);
  if (!host) throw fixedError('indexnow_host_mismatch');
  if (!validateIndexNowUrls(input.urls, host)) throw fixedError('indexnow_host_mismatch');
  const [submission] = await systemDb
    .insert(indexNowSubmissions)
    .values({
      orgId: row.site.orgId,
      siteId: row.site.id,
      credentialId: row.credential.id,
      authorizationVersion: row.credential.authorizationVersion,
      credentialVersion: row.credential.credentialVersion,
      urlsJson: input.urls,
      urlCount: input.urls.length,
      status: 'pending',
    })
    .returning({ id: indexNowSubmissions.id });
  if (!submission) throw fixedError('provider_request_failed');
  const result = await runIndexNowSubmission(submission.id);
  if (result.kind === 'accepted')
    return { accepted: true, status: result.status ?? 200, urlCount: input.urls.length };
  if (result.kind === 'retired') throw fixedError('provider_binding_retired');
  if (result.kind === 'failed') throw result.error;
  throw fixedError('provider_request_failed');
}
