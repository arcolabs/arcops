import crypto from 'node:crypto';
import { isTransactionalVerificationEmail } from './inbox-auth-patterns';
import {
  isAutoResponderInbound,
  parseEmailHeader,
  readInboundHeaderValues,
  type InboundHeaders,
} from './inbox-local-triage';

export type InboxClassification = 'support' | 'marketing' | 'phishing' | 'spam' | 'auto_reply';

export type InboundEmailShieldVerdict = {
  classification: InboxClassification;
  reason: string | null;
  threadStatus: 'open' | 'closed' | 'spam';
  suppressNotify: boolean;
  suppressAutoDraft: boolean;
  contentFingerprint: string | null;
  signals: string[];
};

export type InboundFingerprintAttachment = {
  filename?: string | null;
  content_type?: string | null;
  size?: number | null;
  sha256?: string | null;
  attachment_error?: string | null;
  _content?: Buffer | Uint8Array;
};

export type ClassifyInboundEmailInput = {
  fromEmail: string;
  fromName?: string | null;
  siteDomain?: string | null;
  subject?: string | null;
  bodyText?: string | null;
  bodyHtml?: string | null;
  attachments?: readonly InboundFingerprintAttachment[];
  headers?: InboundHeaders;
  /** Authentication-Results string supplied by a verified inbound gateway channel (not raw MIME). */
  trustedAuthResults?: string | null;
  isKnownCustomer: boolean;
  isExistingActiveThread: boolean;
  isProtectedSender: boolean;
  isMatchedAuthorityPlacement?: boolean;
  duplicateBurstCount: number;
};

const PROTECTED_INFRASTRUCTURE_DOMAINS = [
  'stripe.com',
  'cloudflare.com',
  'resend.com',
  'paypal.com',
  'wise.com',
  'airwallex.com',
  'waffo.com',
  'oxapay.com',
  'boomfi.xyz',
] as const;

const STRONG_MARKETING_HEADER_NAMES = [
  'list-unsubscribe',
  'list-unsubscribe-post',
  'list-id',
] as const;

const ESP_AUXILIARY_HEADER_NAMES = [
  'feedback-id',
  'x-campaign-id',
  'x-mailgun-tag',
  'x-mc-user',
  'x-sg-eid',
  'x-hubspot-mid',
] as const;

const BRAND_IMPERSONATION_RULES: ReadonlyArray<{
  id: string;
  pattern: RegExp;
  hostPattern: RegExp;
  officialDomains: readonly string[];
}> = [
  {
    id: 'aws',
    pattern: /\b(?:amazon\s+web\s+services|aws)\b/i,
    hostPattern: /(?:^|[.-])(?:aws|amazon|amzn)(?:[.-]|$)/i,
    officialDomains: ['amazon.com', 'amazonaws.com'],
  },
  {
    id: 'stripe',
    pattern: /\bstripe\b/i,
    hostPattern: /(?:^|[.-])stripe(?:[.-]|$)/i,
    officialDomains: ['stripe.com'],
  },
  {
    id: 'paypal',
    pattern: /\bpaypal\b/i,
    hostPattern: /(?:^|[.-])paypal(?:[.-]|$)/i,
    officialDomains: ['paypal.com'],
  },
  {
    id: 'apple_id',
    pattern: /\bapple\s*id\b/i,
    hostPattern: /(?:^|[.-])apple(?:id)?(?:[.-]|$)/i,
    officialDomains: ['apple.com'],
  },
  {
    id: 'microsoft_365',
    pattern: /\bmicrosoft\s*365\b/i,
    hostPattern: /(?:^|[.-])(?:microsoft|office365|ms365)(?:[.-]|$)/i,
    officialDomains: ['microsoft.com'],
  },
  {
    id: 'cloudflare',
    pattern: /\bcloudflare\b/i,
    hostPattern: /(?:^|[.-])cloudflare(?:[.-]|$)/i,
    officialDomains: ['cloudflare.com'],
  },
  {
    id: 'google_billing',
    pattern: /\bgoogle\s+billing\b/i,
    hostPattern: /(?:^|[.-])google(?:billing)?(?:[.-]|$)/i,
    officialDomains: ['google.com'],
  },
];

const PHISHING_LURE_HOST_RE =
  /(?:^|[.-])(?:billing|payment|invoice|account|verify|verification|secure|security|signin|login|suspend|suspended|overdue|update|recover|unlock|alert)[.-](?:billing|payment|invoice|account|verify|verification|secure|security|signin|login|suspend|suspended|overdue|update|recover|unlock|alert|portal|center|support|service|notice|check)(?:[.-]|$)/i;

export type DuplicateBurstStats = {
  totalMatches: number;
  sameSiteExactSenderMatches: number;
  sameSiteDomainMatches: number;
  crossSiteMatches: number;
  sameExactSenderMatches: number;
  sameDomainMatches: number;
};

export function resolveDuplicateBurstCount(stats: DuplicateBurstStats): number {
  const triggered =
    stats.sameSiteExactSenderMatches >= 2 ||
    stats.sameSiteDomainMatches >= 2 ||
    (stats.crossSiteMatches >= 2 &&
      (stats.sameExactSenderMatches >= 2 || stats.sameDomainMatches >= 2)) ||
    stats.totalMatches >= 3;
  return triggered ? stats.totalMatches : 0;
}

const URGENT_BILLING_SUSPENSION_RE =
  /\b(?:overdue|suspended|action\s+required|payment\s+failed|verify\s+your\s+account)\b/i;

const OFFICIAL_SUBJECT_NOTICE_RULES: ReadonlyArray<{
  id: string;
  subjectPattern: RegExp;
}> = [
  {
    id: 'aws',
    subjectPattern:
      /^(?:action\s+required|urgent|notice|alert|billing)?[:\s-]*(?:your\s+)?(?:amazon\s+web\s+services|aws)\s+(?:billing\s+)?account\b/i,
  },
  {
    id: 'stripe',
    subjectPattern:
      /^(?:action\s+required|urgent|notice|alert|billing)?[:\s-]*(?:your\s+)?stripe\s+(?:billing\s+)?account\b/i,
  },
  {
    id: 'paypal',
    subjectPattern:
      /^(?:action\s+required|urgent|notice|alert|billing)?[:\s-]*(?:your\s+)?paypal\s+(?:billing\s+)?account\b/i,
  },
  {
    id: 'apple_id',
    subjectPattern:
      /^(?:action\s+required|urgent|notice|alert|billing)?[:\s-]*(?:your\s+)?apple\s*id\s+(?:billing\s+)?account\b/i,
  },
  {
    id: 'microsoft_365',
    subjectPattern:
      /^(?:action\s+required|urgent|notice|alert|billing)?[:\s-]*(?:your\s+)?microsoft\s*365\s+(?:billing\s+)?account\b/i,
  },
  {
    id: 'cloudflare',
    subjectPattern:
      /^(?:action\s+required|urgent|notice|alert|billing)?[:\s-]*(?:your\s+)?cloudflare\s+(?:billing\s+)?account\b/i,
  },
  {
    id: 'google_billing',
    subjectPattern:
      /^(?:action\s+required|urgent|notice|alert|billing)?[:\s-]*(?:your\s+)?google\s+billing\s+account\b/i,
  },
];

const BODY_URL_RE = /https?:\/\/([^\s/"'<>?#,;)]+)/gi;

const TRACKING_URL_SCAN_RE = /https?:\/\/[^\s"'<>)]+/gi;

function hasMarketingTrackingUrl(text: string): boolean {
  TRACKING_URL_SCAN_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = TRACKING_URL_SCAN_RE.exec(text)) !== null) {
    try {
      const parsed = new URL(match[0]);
      const host = parsed.hostname.toLowerCase();
      const path = parsed.pathname.toLowerCase();
      if (
        domainMatches(host, 'list-manage.com') ||
        domainMatches(host, 'hubspotlinks.com') ||
        domainMatches(host, 'hubspotemail.net') ||
        host.includes('hs-click') ||
        path.startsWith('/hs-click') ||
        (domainMatches(host, 'sendgrid.net') && path.startsWith('/ls/click')) ||
        host === 'click.convertkit.com' ||
        /^click\.convertkit-mail\d*\.com$/.test(host) ||
        (domainMatches(host, 'mandrillapp.com') && path.startsWith('/track/')) ||
        domainMatches(host, 'trk.klaviyomail.com') ||
        domainMatches(host, 'clicks.aweber.com')
      ) {
        return true;
      }
    } catch {
      // Ignore malformed URL tokens.
    }
  }
  return false;
}

const UNSUBSCRIBE_LINK_RE =
  /(?:https?:\/\/[^\s"'<>]*unsubscribe|<a\b[^>]*href=["'][^"']*unsubscribe|unsubscribe[^.\n]{0,80}https?:\/\/|click\s+here\s+to\s+unsubscribe)/i;

const MARKETING_DIGEST_CUE_RE =
  /\b(?:newsletter|weekly\s+digest|daily\s+digest|monthly\s+digest|unsubscribe\s+from\s+this\s+list|mailing\s+list|promotional|special\s+offer)\b/i;

const DOMAIN_SALE_SPAM_RE =
  /\b(?:domain\s+(?:name\s+)?(?:is\s+)?for\s+sale|buy\s+this\s+domain|purchase\s+this\s+domain|acquire\s+this\s+domain|domain\s+brokerage)\b/i;

const DIRECTORY_SEO_SPAM_RE =
  /\b(?:business\s+directory\s+listing|submit\s+your\s+(?:website|site|business)\s+to\s+our\s+directory|guaranteed\s+first\s+page\s+(?:on\s+)?google|guest\s+post(?:ing)?\s+opportunity|do-?follow\s+backlinks?|buy\s+(?:verified|targeted)\s+(?:b2b\s+)?leads)\b/i;

const INDUSTRIAL_COMMODITY_TOPIC_RE =
  /\b(?:(?:industrial|commercial)\s+water\s+treatment|wastewater\s+treatment|water\s+treatment\s+(?:system|systems|plant|plants|solution|solutions|equipment|chemical|chemicals|supplier|suppliers|company|companies|service|services)|effluent\s+treatment|reverse\s+osmosis\s+(?:plant|system))\b/i;

const UNSOLICITED_SALES_PITCH_RE =
  /\b(?:factory\s+direct\s+(?:price|pricing|supply|wholesale)|wholesale\s+price(?:s|list)?|minimum\s+order\s+quantity|moq|we\s+(?:can\s+)?supply\s+you|contact\s+us\s+for\s+(?:a\s+)?(?:free\s+)?(?:quote|catalog(?:ue)?|price\s*list)|send\s+us\s+your\s+inquiry\s+for\s+(?:pricing|a\s+quote))\b/i;

const SUBJECT_PREFIX_RE = /^(?:re|fwd|fw)\s*:\s*/i;

function normalizeDomain(raw: string | null | undefined): string | null {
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

function extractEmailDomain(rawAddress: string | null | undefined): string | null {
  if (!rawAddress) return null;
  const { email } = parseEmailHeader(rawAddress);
  const at = email.lastIndexOf('@');
  if (at === -1) return null;
  return normalizeDomain(email.slice(at + 1));
}

function domainMatches(domain: string | null, candidate: string): boolean {
  if (!domain) return false;
  const normalizedCandidate = normalizeDomain(candidate);
  if (!normalizedCandidate) return false;
  return domain === normalizedCandidate || domain.endsWith(`.${normalizedCandidate}`);
}

function registrableDomain(domain: string | null): string | null {
  if (!domain) return null;
  const parts = domain.split('.').filter(Boolean);
  if (parts.length <= 2) return domain;
  return parts.slice(-2).join('.');
}

function stripHtmlTags(html: string | null | undefined): string {
  if (!html) return '';
  return html
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>');
}

function stripSubjectPrefixes(subject: string | null | undefined): string {
  if (!subject) return '';
  let value = subject.trim();
  while (SUBJECT_PREFIX_RE.test(value)) {
    value = value.replace(SUBJECT_PREFIX_RE, '');
  }
  return value.trim();
}

export function computeInboundContentFingerprint(
  subject: string,
  bodyText: string | null,
  bodyHtml: string | null,
  attachments?: readonly InboundFingerprintAttachment[],
): string | null {
  const cleanSubject = stripSubjectPrefixes(subject).toLowerCase().replace(/\s+/g, ' ').trim();
  const rawBody = bodyText && bodyText.trim() ? bodyText : stripHtmlTags(bodyHtml);
  const cleanBody = rawBody.toLowerCase().replace(/\s+/g, ' ').trim();
  const combined = [cleanSubject, cleanBody].filter(Boolean).join(' ').replace(/\s+/g, ' ').trim();
  if (combined.replace(/\s+/g, '').length < 20) {
    return null;
  }
  for (const att of attachments ?? []) {
    if (
      att.attachment_error ||
      att.size == null ||
      (!att.sha256 && (!att._content || (att.size > 0 && att._content.length === 0)))
    ) {
      return null;
    }
  }
  const attachmentTokens = (attachments ?? [])
    .map((att) => {
      const hash =
        att.sha256 ||
        (att._content ? crypto.createHash('sha256').update(att._content).digest('hex') : '');
      const name = (att.filename ?? '').trim().toLowerCase();
      const size = typeof att.size === 'number' ? String(att.size) : '';
      const mime = (att.content_type ?? '').trim().toLowerCase();
      return `${hash}|${name}|${size}|${mime}`;
    })
    .sort();
  const hashInput =
    attachmentTokens.length > 0
      ? `${combined}\nattachments:${attachmentTokens.join(';')}`
      : combined;
  return crypto.createHash('sha256').update(hashInput).digest('hex').slice(0, 32);
}

export function isProtectedInfrastructureSender(
  fromEmail: string,
  siteDomain?: string | null,
): boolean {
  const senderDomain = extractEmailDomain(fromEmail);
  if (!senderDomain) return false;

  for (const protectedDomain of PROTECTED_INFRASTRUCTURE_DOMAINS) {
    if (domainMatches(senderDomain, protectedDomain)) return true;
  }

  const normalizedSiteDomain = normalizeDomain(siteDomain);
  if (normalizedSiteDomain && domainMatches(senderDomain, normalizedSiteDomain)) {
    return true;
  }

  return false;
}

function parseAuthResultsSignals(
  headers: InboundHeaders | undefined,
  trustedAuthResults: string | null | undefined,
  fromDomain: string | null,
): {
  hasTrustedAuth: boolean;
  dmarcFail: boolean;
  dmarcPassAligned: boolean;
  spfFailOrSoftfail: boolean;
  spfPassAligned: boolean;
  rawAuthFailObserved: boolean;
} {
  const rawValues = readInboundHeaderValues(headers, 'authentication-results');
  const rawCombined = rawValues.join(' ; ');
  const rawAuthFailed = rawCombined
    ? /\b(?:dmarc\s*=\s*fail|spf\s*=\s*(?:fail|softfail))\b/i.test(rawCombined)
    : false;
  const rawTrusted = typeof trustedAuthResults === 'string' ? trustedAuthResults.trim() : '';
  // Positive and authoritative checks inspect only the outermost trusted edge hop.
  const trusted = rawTrusted
    ? (rawTrusted.split(/,\s*(?=[a-z0-9._-]+\s*;)/i)[0]?.trim() ?? '')
    : '';

  if (!trusted) {
    // Without a gateway-supplied Authentication-Results header (e.g. Resend webhook),
    // treat raw MIME Authentication-Results as untrusted diagnostic context only.
    return {
      hasTrustedAuth: false,
      dmarcFail: false,
      dmarcPassAligned: false,
      spfFailOrSoftfail: false,
      spfPassAligned: false,
      rawAuthFailObserved: rawAuthFailed,
    };
  }

  const dmarcFail = /\bdmarc\s*=\s*fail\b/i.test(trusted);
  const spfFailOrSoftfail = /\bspf\s*=\s*(?:fail|softfail)\b/i.test(trusted);

  // Positive whitelist assertions require an authenticated-gateway-supplied
  // Authentication-Results value (never untrusted raw MIME headers) with an
  // explicit aligned domain (`header.from=` for DMARC or `smtp.mailfrom=` for SPF).
  if (!fromDomain) {
    return {
      hasTrustedAuth: true,
      dmarcFail,
      dmarcPassAligned: false,
      spfFailOrSoftfail,
      spfPassAligned: false,
      rawAuthFailObserved: rawAuthFailed,
    };
  }

  const clauses = trusted
    .split(';')
    .map((part) => part.trim())
    .filter(Boolean);

  const clauseDomainAligned = (clause: string, propRe: RegExp): boolean => {
    const match = clause.match(propRe);
    const authDomain = match?.[1] ? normalizeDomain(match[1].replace(/^.*@/, '')) : null;
    return Boolean(
      authDomain &&
      (domainMatches(authDomain, fromDomain) || domainMatches(fromDomain, authDomain)),
    );
  };

  const dmarcPassAligned =
    !dmarcFail &&
    clauses.some(
      (clause) =>
        /\bdmarc\s*=\s*pass\b/i.test(clause) &&
        clauseDomainAligned(clause, /\bheader\.from\s*=\s*([^\s;)]+)/i),
    );

  const spfPassAligned =
    !spfFailOrSoftfail &&
    clauses.some(
      (clause) =>
        /\bspf\s*=\s*pass\b/i.test(clause) &&
        clauseDomainAligned(clause, /\bsmtp\.mailfrom\s*=\s*([^\s;)]+)/i),
    );

  return {
    hasTrustedAuth: true,
    dmarcFail,
    dmarcPassAligned,
    spfFailOrSoftfail,
    spfPassAligned,
    rawAuthFailObserved: rawAuthFailed,
  };
}

function hasBrandSpoofingLink(
  text: string,
  brand: { hostPattern: RegExp; officialDomains: readonly string[] },
  siteDomain: string | null | undefined,
): boolean {
  const normalizedSite = normalizeDomain(siteDomain);
  BODY_URL_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = BODY_URL_RE.exec(text)) !== null) {
    const host = normalizeDomain(match[1]);
    if (!host) continue;
    const isBrandOfficial = brand.officialDomains.some((official) => domainMatches(host, official));
    const isOwnSite = Boolean(normalizedSite && domainMatches(host, normalizedSite));
    if (isBrandOfficial || isOwnSite) continue;
    if (brand.hostPattern.test(host) || PHISHING_LURE_HOST_RE.test(host)) {
      return true;
    }
  }
  return false;
}

function hasReturnPathDrift(
  fromDomain: string | null,
  headers: InboundHeaders | undefined,
): boolean {
  if (!fromDomain) return false;
  const returnPathValues = readInboundHeaderValues(headers, 'return-path');
  for (const raw of returnPathValues) {
    const returnDomain = extractEmailDomain(raw);
    if (!returnDomain) continue;
    if (registrableDomain(returnDomain) !== registrableDomain(fromDomain)) {
      return true;
    }
  }
  return false;
}

export function isTrustedFromDomainVerified(input: {
  fromEmail: string;
  headers?: InboundHeaders;
  trustedAuthResults?: string | null;
}): boolean {
  const fromDomain = extractEmailDomain(input.fromEmail);
  if (!fromDomain) return false;
  const authSignals = parseAuthResultsSignals(input.headers, input.trustedAuthResults, fromDomain);
  if (!authSignals.hasTrustedAuth) return false;
  const returnPathDrift = hasReturnPathDrift(fromDomain, input.headers);
  return (
    authSignals.dmarcPassAligned ||
    (!authSignals.dmarcFail && authSignals.spfPassAligned && !returnPathDrift)
  );
}

export function classifyInboundEmail(input: ClassifyInboundEmailInput): InboundEmailShieldVerdict {
  const subject = input.subject ?? '';
  const bodyText = input.bodyText ?? null;
  const bodyHtml = input.bodyHtml ?? null;
  const fromName = input.fromName ?? '';
  const fromDomain = extractEmailDomain(input.fromEmail);
  const contentFingerprint = computeInboundContentFingerprint(
    subject,
    bodyText,
    bodyHtml,
    input.attachments,
  );
  const authSignals = parseAuthResultsSignals(input.headers, input.trustedAuthResults, fromDomain);
  const signals: string[] = [];

  if (authSignals.dmarcFail) signals.push('dmarc_fail');
  if (authSignals.spfFailOrSoftfail) signals.push('spf_fail_or_softfail');
  if (authSignals.rawAuthFailObserved) {
    signals.push(
      authSignals.hasTrustedAuth ? 'historical_auth_fail_observed' : 'raw_auth_fail_observed',
    );
  }

  const returnPathDrift = hasReturnPathDrift(fromDomain, input.headers);
  if (returnPathDrift) signals.push('return_path_drift');

  const fromDomainVerified =
    authSignals.hasTrustedAuth &&
    (authSignals.dmarcPassAligned ||
      (!authSignals.dmarcFail && authSignals.spfPassAligned && !returnPathDrift));
  const protectedSenderVerified = input.isProtectedSender && fromDomainVerified;
  const matchedAuthorityPlacementVerified =
    Boolean(input.isMatchedAuthorityPlacement) && fromDomainVerified;
  const protectedSenderAuthFailed =
    input.isProtectedSender &&
    authSignals.hasTrustedAuth &&
    (authSignals.dmarcFail || (authSignals.spfFailOrSoftfail && returnPathDrift));
  if (protectedSenderAuthFailed) {
    signals.push('protected_sender_auth_failed');
  } else if (input.isProtectedSender && !protectedSenderVerified) {
    signals.push('protected_sender_unverified_auth');
  }
  if (input.isMatchedAuthorityPlacement && !matchedAuthorityPlacementVerified) {
    signals.push('authority_placement_unverified_auth');
  }

  const plainBody = bodyText && bodyText.trim() ? bodyText : stripHtmlTags(bodyHtml);
  const hasAuthFailure =
    authSignals.dmarcFail || (authSignals.spfFailOrSoftfail && returnPathDrift);
  const transactionalVerificationExempt =
    !matchedAuthorityPlacementVerified &&
    !input.isProtectedSender &&
    !input.isMatchedAuthorityPlacement &&
    !hasAuthFailure &&
    isTransactionalVerificationEmail({
      subject,
      plainBody,
      bodyHtml,
    });

  // Layer 0: Whitelist / False-Positive Red Line.
  // Enable the protected-sender whitelist only when Authentication-Results
  // explicitly verify From-aligned DMARC (or aligned SPF).
  if (input.isKnownCustomer || input.isExistingActiveThread || protectedSenderVerified) {
    if (input.isKnownCustomer) signals.push('known_customer');
    if (input.isExistingActiveThread) signals.push('existing_active_thread');
    if (protectedSenderVerified) signals.push('protected_sender');
    if (transactionalVerificationExempt) signals.push('transactional_verification_exempt');
    if ((authSignals.dmarcFail || authSignals.rawAuthFailObserved) && !protectedSenderVerified) {
      signals.push('dmarc_fail_warning');
    }
    return {
      classification: 'support',
      reason: transactionalVerificationExempt ? 'transactional_verification_exempt' : null,
      threadStatus: 'open',
      suppressNotify: false,
      suppressAutoDraft: transactionalVerificationExempt,
      contentFingerprint,
      signals,
    };
  }

  const topBody = plainBody.slice(0, 600);
  const combinedHtmlAndText = [bodyText ?? '', bodyHtml ?? ''].filter(Boolean).join('\n');
  const subjectAndBody = `${subject}\n${plainBody}`;
  const replyToDomainDrift = readInboundHeaderValues(input.headers, 'reply-to').some((raw) => {
    const replyDomain = extractEmailDomain(raw);
    return Boolean(
      replyDomain && fromDomain && registrableDomain(replyDomain) !== registrableDomain(fromDomain),
    );
  });
  if (replyToDomainDrift) {
    signals.push('reply_to_domain_drift');
  }
  const hasIndependentAuthOrHeaderAnomaly = authSignals.dmarcFail || authSignals.spfFailOrSoftfail;

  // Layer 1A: Phishing / Brand Impersonation.
  if (
    protectedSenderAuthFailed ||
    (authSignals.hasTrustedAuth &&
      authSignals.dmarcFail &&
      (authSignals.spfFailOrSoftfail || returnPathDrift))
  ) {
    signals.push('auth_alignment_phishing');
    return {
      classification: 'phishing',
      reason: 'dmarc_fail_with_spf_or_return_path_drift',
      threadStatus: 'spam',
      suppressNotify: true,
      suppressAutoDraft: true,
      contentFingerprint,
      signals,
    };
  }

  for (const brand of BRAND_IMPERSONATION_RULES) {
    const isOfficialSender = brand.officialDomains.some((official) =>
      domainMatches(fromDomain, official),
    );
    if (isOfficialSender) continue;

    const brandInFromName = brand.pattern.test(fromName);
    const subjectRule = OFFICIAL_SUBJECT_NOTICE_RULES.find((rule) => rule.id === brand.id);
    const officialSubjectFraming = Boolean(subjectRule && subjectRule.subjectPattern.test(subject));
    const brandInSubjectOrTop = brand.pattern.test(subject) || brand.pattern.test(topBody);
    const hasUrgentCue = URGENT_BILLING_SUSPENSION_RE.test(subjectAndBody);
    const brandSpoofingLink = hasBrandSpoofingLink(combinedHtmlAndText, brand, input.siteDomain);

    // Only classify as brand-impersonation phishing when the sender claims to be
    // the brand in display name OR when brand + urgent cues are backed by independent
    // auth/header anomalies or brand-spoofing links.
    if (
      hasUrgentCue &&
      (brandInFromName ||
        ((brandInSubjectOrTop || officialSubjectFraming) &&
          (hasIndependentAuthOrHeaderAnomaly || brandSpoofingLink)))
    ) {
      signals.push(`brand_impersonation:${brand.id}`);
      return {
        classification: 'phishing',
        reason: `brand_impersonation_${brand.id}`,
        threadStatus: 'spam',
        suppressNotify: true,
        suppressAutoDraft: true,
        contentFingerprint,
        signals,
      };
    }
  }

  // Layer 1B: Marketing / Newsletter.
  // Emails from authenticated domains matched to an active Authority placement
  // bypass marketing header/footer suppression so verification, approval, and
  // rejection emails never get auto-closed before ops sees them. Concise
  // transactional verification/OTP emails without auth failure also bypass
  // Layer 1B marketing headers/footers (with suppressAutoDraft forced below).
  if (matchedAuthorityPlacementVerified) {
    signals.push('matched_authority_placement');
  } else if (transactionalVerificationExempt) {
    signals.push('transactional_verification_exempt');
  } else {
    for (const headerName of STRONG_MARKETING_HEADER_NAMES) {
      if (readInboundHeaderValues(input.headers, headerName).length > 0) {
        signals.push(`header:${headerName}`);
        return {
          classification: 'marketing',
          reason: `marketing_header_${headerName}`,
          threadStatus: 'closed',
          suppressNotify: true,
          suppressAutoDraft: true,
          contentFingerprint,
          signals,
        };
      }
    }

    const trackingUrlPresent = hasMarketingTrackingUrl(combinedHtmlAndText);
    if (trackingUrlPresent) {
      signals.push('marketing_tracking_link');
    }
    const hasUnsubscribeLink = UNSUBSCRIBE_LINK_RE.test(combinedHtmlAndText);
    const hasDigestCue =
      MARKETING_DIGEST_CUE_RE.test(subjectAndBody) ||
      MARKETING_DIGEST_CUE_RE.test(combinedHtmlAndText);

    let matchedEspHeader: string | null = null;
    for (const headerName of ESP_AUXILIARY_HEADER_NAMES) {
      if (readInboundHeaderValues(input.headers, headerName).length > 0) {
        signals.push(`esp_header:${headerName}`);
        matchedEspHeader ??= headerName;
      }
    }

    const hasIndependentMarketingCue = hasUnsubscribeLink || hasDigestCue;

    if (matchedEspHeader && hasIndependentMarketingCue) {
      return {
        classification: 'marketing',
        reason: `marketing_header_${matchedEspHeader}`,
        threadStatus: 'closed',
        suppressNotify: true,
        suppressAutoDraft: true,
        contentFingerprint,
        signals,
      };
    }

    if (trackingUrlPresent && hasIndependentMarketingCue) {
      return {
        classification: 'marketing',
        reason: 'marketing_tracking_footer',
        threadStatus: 'closed',
        suppressNotify: true,
        suppressAutoDraft: true,
        contentFingerprint,
        signals,
      };
    }

    if (hasUnsubscribeLink && hasDigestCue) {
      signals.push('unsubscribe_digest_footer');
      return {
        classification: 'marketing',
        reason: 'marketing_unsubscribe_digest',
        threadStatus: 'closed',
        suppressNotify: true,
        suppressAutoDraft: true,
        contentFingerprint,
        signals,
      };
    }
  }

  // Layer 1C: Obvious Bulk / Domain-Sale Spam.
  if (DOMAIN_SALE_SPAM_RE.test(subjectAndBody)) {
    signals.push('domain_for_sale');
    return {
      classification: 'spam',
      reason: 'domain_for_sale_pitch',
      threadStatus: 'spam',
      suppressNotify: true,
      suppressAutoDraft: true,
      contentFingerprint,
      signals,
    };
  }

  if (!matchedAuthorityPlacementVerified && DIRECTORY_SEO_SPAM_RE.test(subjectAndBody)) {
    signals.push('bulk_industrial_or_directory_spam');
    return {
      classification: 'spam',
      reason: 'bulk_industrial_or_directory_spam',
      threadStatus: 'spam',
      suppressNotify: true,
      suppressAutoDraft: true,
      contentFingerprint,
      signals,
    };
  }

  if (INDUSTRIAL_COMMODITY_TOPIC_RE.test(subjectAndBody)) {
    signals.push('industrial_commodity_topic');
    if (UNSOLICITED_SALES_PITCH_RE.test(subjectAndBody) || input.duplicateBurstCount >= 1) {
      signals.push('bulk_industrial_or_directory_spam');
      return {
        classification: 'spam',
        reason: 'bulk_industrial_or_directory_spam',
        threadStatus: 'spam',
        suppressNotify: true,
        suppressAutoDraft: true,
        contentFingerprint,
        signals,
      };
    }
  }

  // Layer 2: 24h Burst & Cross-Site Duplicate Fingerprint.
  // Skip burst spam for authenticated matched directory placements and
  // transactional verification/OTP emails because templated verification mail
  // legitimately arrives multiple times or across sites.
  if (
    !matchedAuthorityPlacementVerified &&
    !transactionalVerificationExempt &&
    input.duplicateBurstCount >= 1
  ) {
    signals.push('duplicate_burst_fingerprint');
    return {
      classification: 'spam',
      reason: 'duplicate_burst_fingerprint',
      threadStatus: 'spam',
      suppressNotify: true,
      suppressAutoDraft: true,
      contentFingerprint,
      signals,
    };
  }

  // Auto-responder safety net when invoked directly.
  if (
    isAutoResponderInbound({
      fromEmail: input.fromEmail,
      subject,
      headers: input.headers,
      allowAutomatedNotification:
        matchedAuthorityPlacementVerified || transactionalVerificationExempt,
    })
  ) {
    signals.push('auto_responder');
    return {
      classification: 'auto_reply',
      reason: 'auto_responder',
      threadStatus: 'closed',
      suppressNotify: true,
      suppressAutoDraft: true,
      contentFingerprint,
      signals,
    };
  }

  if (transactionalVerificationExempt) {
    return {
      classification: 'support',
      reason: 'transactional_verification_exempt',
      threadStatus: 'open',
      suppressNotify: false,
      suppressAutoDraft: true,
      contentFingerprint,
      signals,
    };
  }

  return {
    classification: 'support',
    reason: null,
    threadStatus: 'open',
    suppressNotify: false,
    suppressAutoDraft: false,
    contentFingerprint,
    signals,
  };
}

// ─── Closed-Loop Inbox -> Authority Matching Helpers ──────────────────

const COMMON_PUBLIC_MAIL_DOMAINS = new Set([
  'gmail.com',
  'googlemail.com',
  'yahoo.com',
  'outlook.com',
  'hotmail.com',
  'live.com',
  'icloud.com',
  'me.com',
  'qq.com',
  '163.com',
  '126.com',
  'proton.me',
  'protonmail.com',
]);

const NON_LISTING_PATH_RE =
  /^\/(?:$|unsubscribe|privacy|terms|legal|login|signin|sign-in|signup|sign-up|register|settings|account|billing|invoice|receipt|help|support|contact|about|faq|verify|confirm|activate|validate|magic|auth|assets|static|images|img|css|js|favicon|robots\.txt|sitemap)/i;

const VERIFY_URL_HINT_RE =
  /(?:verif|confirm|activate|validate|claim|magic|email[-_]?token|token=|code=)/i;

const VERIFY_URL_EXCLUDE_RE =
  /(?:unsubscribe|privacy|terms|opt[-_]?out|preferences|facebook\.com|twitter\.com|x\.com|linkedin\.com|instagram\.com|youtube\.com)/i;

const AUTHORITY_REJECTION_RE =
  /\b(?:not\s+approved|unapproved|rejected|declined|could\s+not\s+be\s+approved|unable\s+to\s+approve|submission\s+(?:was\s+)?denied|listing\s+(?:was\s+)?denied)\b/i;

const AUTHORITY_VERIFICATION_RE =
  /\b(?:verify\s+your\s+email|confirm\s+your\s+listing|confirm\s+your\s+email|verify\s+your\s+submission|verify\s+your\s+listing|verify\s+ownership|email\s+verification|please\s+verify|click\s+(?:the\s+link\s+(?:below\s+)?)?to\s+verify|verify\s+now)\b/i;

const AUTHORITY_APPROVAL_RE =
  /\b(?:is\s+live|your\s+[^.!?\n]{1,60}\s+is\s+live|now\s+live|has\s+been\s+approved|is\s+approved|listing\s+approved|approved|has\s+been\s+published|is\s+published|published)\b/i;

const STRIPE_RECEIPT_RE =
  /\b(?:receipt\s+from|your\s+receipt|invoice\s+paid|payment\s+receipt|amount\s+paid|charged\s+to|stripe\s+receipt|thank\s+you\s+for\s+your\s+payment)\b/i;

const HTML_HREF_RE = /href\s*=\s*(?:"([^"]+)"|'([^']+)'|([^\s"'<>]+))/gi;
const PLAIN_URL_RE = /https?:\/\/[^\s"'<>)]+/gi;

export type AuthorityInboundEvent =
  | 'verification'
  | 'approval'
  | 'rejection'
  | 'stripe_receipt'
  | 'none';

export type AuthorityInboundSignal = {
  event: AuthorityInboundEvent;
  verifyUrl: string | null;
  listingUrl: string | null;
  amountCents: number | null;
};

/**
 * Extracts normalized sender and Reply-To domains eligible for matching
 * against `site_authority_placements.source_domain`. Excludes public webmail
 * providers and Stripe itself (handled separately via receipt detection).
 */
export function extractAuthorityCandidateDomains(
  fromEmail: string,
  headers?: InboundHeaders,
): string[] {
  const rawDomains: Array<string | null> = [extractEmailDomain(fromEmail)];
  for (const replyTo of readInboundHeaderValues(headers, 'reply-to')) {
    for (const part of replyTo.split(',')) {
      rawDomains.push(extractEmailDomain(part));
    }
  }
  const result = new Set<string>();
  for (const dom of rawDomains) {
    if (!dom) continue;
    if (COMMON_PUBLIC_MAIL_DOMAINS.has(dom) || domainMatches(dom, 'stripe.com')) continue;
    result.add(dom);
    const root = registrableDomain(dom);
    if (root && !COMMON_PUBLIC_MAIL_DOMAINS.has(root) && !domainMatches(root, 'stripe.com')) {
      result.add(root);
    }
  }
  return [...result];
}

export function isStripeReceiptEmail(
  fromEmail: string,
  subject: string | null | undefined,
  bodyText: string | null | undefined,
): boolean {
  const fromDomain = extractEmailDomain(fromEmail);
  const combined = `${subject ?? ''}\n${bodyText ?? ''}`;
  if (domainMatches(fromDomain, 'stripe.com')) {
    return STRIPE_RECEIPT_RE.test(combined);
  }
  return (
    /\bstripe\b/i.test(combined) &&
    /\b(?:receipt|invoice\s+paid|amount\s+paid|payment\s+confirmation)\b/i.test(combined)
  );
}

function parseUsdTokenToCents(rawAmount: string): number | null {
  const cleaned = rawAmount.replace(/,/g, '').trim();
  if (!/^\d{1,6}(?:\.\d{1,2})?$/.test(cleaned)) return null;
  const value = Number(cleaned);
  if (!Number.isFinite(value) || value <= 0 || value > 100_000) return null;
  return Math.round(value * 100);
}

/**
 * Safely extracts a USD amount in integer cents from a receipt email body.
 * Prefers explicit total/amount-paid labels before falling back to a single
 * unambiguous `$amount` mention.
 */
export function extractUsdAmountCents(text: string): number | null {
  if (!text) return null;
  const labeledPatterns = [
    /\b(?:amount\s+paid|total\s+paid|total\s+charged|payment\s+of|you\s+paid|total)\s*[:\-]?\s*(?:usd\s*)?\$\s*((?:\d{1,3}(?:,\d{3})+|\d{1,6})(?:\.\d{1,2})?)(?!(?:\d|\.\d|,\d))(?:\s*usd\b)?/i,
    /\b(?:amount\s+paid|total\s+paid|total\s+charged|payment\s+of|you\s+paid|total)\s*[:\-]?\s*((?:\d{1,3}(?:,\d{3})+|\d{1,6})(?:\.\d{1,2})?)(?!(?:\d|\.\d|,\d))\s*usd\b/i,
  ];
  for (const pattern of labeledPatterns) {
    const match = text.match(pattern);
    if (match?.[1]) {
      const cents = parseUsdTokenToCents(match[1]);
      if (cents !== null) return cents;
    }
  }
  const usdMatches = [
    ...text.matchAll(/\$\s*((?:\d{1,3}(?:,\d{3})+|\d{1,6})(?:\.\d{1,2})?)(?!(?:\d|\.\d|,\d))/g),
  ];
  const uniqueCents = new Set<number>();
  for (const match of usdMatches) {
    if (!match[1]) continue;
    const cents = parseUsdTokenToCents(match[1]);
    if (cents !== null) uniqueCents.add(cents);
  }
  if (uniqueCents.size === 1) {
    return [...uniqueCents][0] ?? null;
  }
  return null;
}

function sanitizeExtractedHttpUrl(raw: string): string | null {
  const trimmed = raw
    .trim()
    .replace(/&amp;/gi, '&')
    .replace(/[.,;:!?)\]>'"]+$/, '');
  if (!trimmed || !/^https?:\/\//i.test(trimmed) || trimmed.length > 1000) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    if (parsed.username || parsed.password) return null;
    const host = parsed.hostname.toLowerCase();
    if (
      !host ||
      host === 'localhost' ||
      host.endsWith('.local') ||
      /^\d+\.\d+\.\d+\.\d+$/.test(host)
    ) {
      return null;
    }
    return parsed.toString();
  } catch {
    return null;
  }
}

export function extractSafeUrls(
  bodyText: string | null | undefined,
  bodyHtml?: string | null,
): string[] {
  const seen = new Set<string>();
  const add = (candidate: string | undefined) => {
    if (!candidate) return;
    const safe = sanitizeExtractedHttpUrl(candidate);
    if (safe) seen.add(safe);
  };
  if (bodyHtml) {
    HTML_HREF_RE.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = HTML_HREF_RE.exec(bodyHtml)) !== null) {
      add(match[1] ?? match[2] ?? match[3]);
    }
  }
  if (bodyText) {
    PLAIN_URL_RE.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = PLAIN_URL_RE.exec(bodyText)) !== null) {
      add(match[0]);
    }
  }
  return [...seen];
}

export function extractVerifyUrl(urls: readonly string[], sourceDomain: string): string | null {
  const normalizedSource = normalizeDomain(sourceDomain);
  let fallback: string | null = null;
  for (const raw of urls) {
    if (VERIFY_URL_EXCLUDE_RE.test(raw)) continue;
    let parsed: URL;
    try {
      parsed = new URL(raw);
    } catch {
      continue;
    }
    const host = normalizeDomain(parsed.hostname);
    const pathAndQuery = `${parsed.pathname}${parsed.search}`;
    if (!VERIFY_URL_HINT_RE.test(pathAndQuery)) continue;
    if (normalizedSource && domainMatches(host, normalizedSource)) {
      return parsed.toString();
    }
    if (!fallback && /(?:verify[-_]?email|confirm[-_]?email|verify\?)/i.test(pathAndQuery)) {
      fallback = parsed.toString();
    }
  }
  return fallback;
}

export function extractCandidateListingUrl(
  urls: readonly string[],
  sourceDomain: string,
): string | null {
  const normalizedSource = normalizeDomain(sourceDomain);
  if (!normalizedSource) return null;
  for (const raw of urls) {
    let parsed: URL;
    try {
      parsed = new URL(raw);
    } catch {
      continue;
    }
    const host = normalizeDomain(parsed.hostname);
    if (!domainMatches(host, normalizedSource)) continue;
    if (NON_LISTING_PATH_RE.test(parsed.pathname)) continue;
    if (VERIFY_URL_HINT_RE.test(`${parsed.pathname}${parsed.search}`)) continue;
    return parsed.toString();
  }
  return null;
}

export function resolveUniqueAuthorityPlacementTarget<
  T extends {
    id: number;
    placementKey: string;
    sourceDomain: string;
    title: string;
    listingUrl: string | null;
  },
>(
  candidates: readonly T[],
  input: {
    subject?: string | null;
    bodyText?: string | null;
    bodyHtml?: string | null;
  },
): { target: T | null; ambiguous: readonly T[] } {
  if (candidates.length === 0) {
    return { target: null, ambiguous: [] };
  }
  if (candidates.length === 1) {
    return { target: candidates[0]!, ambiguous: [] };
  }

  const combined = `${input.subject ?? ''}\n${input.bodyText ?? ''}\n${input.bodyHtml ?? ''}`
    .toLowerCase()
    .replace(/&amp;/gi, '&');

  const urlMatches = candidates.filter((p) => {
    const rawUrl = p.listingUrl?.trim().toLowerCase();
    if (!rawUrl) return false;
    const trimmedSlash = rawUrl.replace(/\/+$/, '');
    return (
      combined.includes(rawUrl) || (trimmedSlash.length > 0 && combined.includes(trimmedSlash))
    );
  });
  if (urlMatches.length === 1) {
    return { target: urlMatches[0]!, ambiguous: [] };
  }

  const keyOrTitleMatches = candidates.filter((p) => {
    const key = p.placementKey.trim().toLowerCase();
    if (key && combined.includes(key)) return true;
    const title = p.title.trim().toLowerCase();
    if (title.length >= 3) {
      const escaped = title.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      if (new RegExp(`\\b${escaped}\\b`, 'i').test(combined)) return true;
    }
    return false;
  });
  if (keyOrTitleMatches.length === 1) {
    return { target: keyOrTitleMatches[0]!, ambiguous: [] };
  }

  // Never guess when multiple active placements share a verified sender domain.
  return { target: null, ambiguous: candidates };
}

export function detectAuthorityInboundSignal(input: {
  fromEmail: string;
  subject?: string | null;
  bodyText?: string | null;
  bodyHtml?: string | null;
  sourceDomain: string;
  isStripeReceipt?: boolean;
}): AuthorityInboundSignal {
  const plainBody =
    input.bodyText && input.bodyText.trim() ? input.bodyText : stripHtmlTags(input.bodyHtml);
  const combined = `${input.subject ?? ''}\n${plainBody}`;
  const urls = extractSafeUrls(input.bodyText, input.bodyHtml);
  const verifyUrl = extractVerifyUrl(urls, input.sourceDomain);
  const listingUrl = extractCandidateListingUrl(urls, input.sourceDomain);

  if (input.isStripeReceipt ?? isStripeReceiptEmail(input.fromEmail, input.subject, plainBody)) {
    const amountCents = extractUsdAmountCents(combined);
    return {
      event: 'stripe_receipt',
      verifyUrl: null,
      listingUrl: null,
      amountCents,
    };
  }

  // Rejection takes precedence so "not approved" never triggers approval logic.
  if (AUTHORITY_REJECTION_RE.test(combined)) {
    return {
      event: 'rejection',
      verifyUrl: null,
      listingUrl: null,
      amountCents: null,
    };
  }

  if (
    AUTHORITY_VERIFICATION_RE.test(combined) ||
    (/\bverify\b/i.test(combined) && Boolean(verifyUrl))
  ) {
    return {
      event: 'verification',
      verifyUrl,
      listingUrl: null,
      amountCents: null,
    };
  }

  if (AUTHORITY_APPROVAL_RE.test(combined)) {
    return {
      event: 'approval',
      verifyUrl: null,
      listingUrl,
      amountCents: null,
    };
  }

  return {
    event: 'none',
    verifyUrl: null,
    listingUrl: null,
    amountCents: null,
  };
}
