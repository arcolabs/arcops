import { normalizeEmailAddress } from './contracts';

export type InboundAddressMatch = {
  address: string;
  matchedBy: 'exact' | 'plus_fallback';
};

/**
 * Cloudflare subaddressing fallback: strip the first `+` and everything after
 * it in the local part (`support+order-123@example.com` -> `support@example.com`).
 * Exact matches always win over this fallback (see matchInboundRecipient).
 */
export function plusBaseAddress(address: string): string {
  const normalized = normalizeEmailAddress(address);
  const at = normalized.indexOf('@');
  if (at <= 0) return normalized;
  const local = normalized.slice(0, at);
  const domain = normalized.slice(at);
  const plus = local.indexOf('+');
  if (plus <= 0) return normalized;
  return `${local.slice(0, plus)}${domain}`;
}

/**
 * Resolution order per the product contract:
 * 1. exact full-address match (so an explicitly configured address that itself
 *    contains `+` always wins);
 * 2. otherwise strip the first `+` suffix and match the base address.
 */
export function matchInboundRecipient(
  recipient: string,
  candidates: Array<{ address: string }>,
): InboundAddressMatch | null {
  const normalized = normalizeEmailAddress(recipient);
  const exact = candidates.find(
    (candidate) => normalizeEmailAddress(candidate.address) === normalized,
  );
  if (exact) return { address: exact.address, matchedBy: 'exact' };
  const base = plusBaseAddress(normalized);
  if (base !== normalized) {
    const fallback = candidates.find(
      (candidate) => normalizeEmailAddress(candidate.address) === base,
    );
    if (fallback) return { address: fallback.address, matchedBy: 'plus_fallback' };
  }
  return null;
}

/**
 * A channel domain is legal for a site when it is the site domain itself, a
 * subdomain of it, or the site domain is a subdomain of it. Anything else is a
 * foreign domain that must never be bound to this site through the API.
 */
export function isDomainLegalForSite(siteDomain: string, channelDomain: string): boolean {
  const site = normalizeEmailAddress(siteDomain).toLowerCase();
  const domain = normalizeEmailAddress(channelDomain).toLowerCase();
  if (!site || !domain) return false;
  if (domain === site) return true;
  if (domain.endsWith(`.${site}`)) return true;
  if (site.endsWith(`.${domain}`)) return true;
  return false;
}

/**
 * Authoritative domain for a channel: keep an existing legal domain (e.g. a
 * receiving subdomain set up before this hardening) and fall back to the site
 * domain for fresh channels. Never accepts a client-supplied foreign domain.
 */
export function authoritativeChannelDomain(input: {
  siteDomain: string;
  existingDomain?: string | null;
}): string {
  if (input.existingDomain && isDomainLegalForSite(input.siteDomain, input.existingDomain)) {
    return input.existingDomain.toLowerCase();
  }
  return input.siteDomain.toLowerCase();
}

/**
 * Aggregate channel status from per-address effective statuses. At least one
 * active address keeps the whole channel usable; a single failing address must
 * not hide healthy siblings (adding/failing one address never changes another).
 */
export function aggregateReceiveChannelStatus(
  addresses: Array<{ status: string }>,
): 'draft' | 'pending_provider' | 'active' | 'error' | 'disabled' {
  if (addresses.length === 0) return 'draft';
  if (addresses.every((address) => address.status === 'disabled')) return 'disabled';
  if (addresses.some((address) => address.status === 'active')) return 'active';
  if (addresses.some((address) => address.status === 'error')) return 'error';
  if (addresses.some((address) => address.status === 'pending_provider')) {
    return 'pending_provider';
  }
  return 'draft';
}
