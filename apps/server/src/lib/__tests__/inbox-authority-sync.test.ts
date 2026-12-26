import { describe, expect, it } from 'bun:test';
import { readFileSync } from 'node:fs';
import path from 'node:path';

import {
  classifyInboundEmail,
  detectAuthorityInboundSignal,
  extractAuthorityCandidateDomains,
  extractCandidateListingUrl,
  extractSafeUrls,
  extractUsdAmountCents,
  extractVerifyUrl,
  isStripeReceiptEmail,
  isTrustedFromDomainVerified,
  resolveUniqueAuthorityPlacementTarget,
  type ClassifyInboundEmailInput,
} from '@/lib/inbox-email-shield';
import { isAutoResponderInbound } from '@/lib/inbox-local-triage';

function makeInput(overrides: Partial<ClassifyInboundEmailInput> = {}): ClassifyInboundEmailInput {
  return {
    fromEmail: 'noreply@saashub.com',
    fromName: 'SaaSHub',
    siteDomain: 'partner.example.com',
    subject: 'Verify your email address',
    bodyText:
      'Please click https://www.saashub.com/verify/exampleapp?token=abc to confirm your listing.',
    bodyHtml: null,
    headers: undefined,
    isKnownCustomer: false,
    isExistingActiveThread: false,
    isProtectedSender: false,
    isMatchedAuthorityPlacement: false,
    duplicateBurstCount: 0,
    ...overrides,
  };
}

describe('extractAuthorityCandidateDomains', () => {
  it('extracts normalized sender and Reply-To domains including registrable root', () => {
    const domains = extractAuthorityCandidateDomains('notifications@mail.saashub.com', {
      'reply-to': '"Editorial Team" <team@softwaresuggest.com>',
    });
    expect(domains).toContain('mail.saashub.com');
    expect(domains).toContain('saashub.com');
    expect(domains).toContain('softwaresuggest.com');
  });

  it('excludes public webmail domains and stripe.com', () => {
    expect(
      extractAuthorityCandidateDomains('founder@gmail.com', {
        'reply-to': 'receipts+acct@stripe.com',
      }),
    ).toEqual([]);
  });
});

describe('Stripe receipt detection & USD extraction', () => {
  it('detects Stripe receipt emails from stripe.com or explicit Stripe receipt text', () => {
    expect(
      isStripeReceiptEmail(
        'invoice+statements@stripe.com',
        'Your receipt from SourceForge #1234',
        'Amount paid: $19.00',
      ),
    ).toBe(true);
    expect(
      isStripeReceiptEmail(
        'billing@sourceforge.net',
        'Payment confirmation via Stripe',
        'Your Stripe invoice paid receipt is attached. Total: $19.00',
      ),
    ).toBe(true);
    expect(
      isStripeReceiptEmail('team@saashub.com', 'Your product is live', 'Visit your listing now.'),
    ).toBe(false);
  });

  it('safely extracts USD amounts in cents and avoids ambiguous values or prefix truncation', () => {
    expect(extractUsdAmountCents('Amount paid: $19.00\nThank you.')).toBe(1900);
    expect(extractUsdAmountCents('Total charged $49.99 USD')).toBe(4999);
    expect(extractUsdAmountCents('You paid 29 USD for priority review')).toBe(2900);
    expect(extractUsdAmountCents('Total: $1,200.50')).toBe(120050);
    expect(extractUsdAmountCents('Total: $1200.50')).toBe(120050);
    expect(extractUsdAmountCents('One-time fee of $1200.50 for listing.')).toBe(120050);
    expect(extractUsdAmountCents('Charged $1,200.50 on your card.')).toBe(120050);
    expect(extractUsdAmountCents('One-time fee of $12345.67')).toBe(1234567);
    expect(extractUsdAmountCents('One-time fee of $19')).toBe(1900);
    expect(extractUsdAmountCents('One-time fee of $19, thank you.')).toBe(1900);
    expect(extractUsdAmountCents('Invalid decimals $12.345')).toBeNull();
    expect(extractUsdAmountCents('Compare $19 Lite vs $49 Standard vs $99 Pro')).toBeNull();
    expect(extractUsdAmountCents('Amount paid: $0.00')).toBeNull();
    expect(extractUsdAmountCents('No price listed')).toBeNull();
  });
});

describe('URL extraction helpers', () => {
  it('extracts safe http/https URLs and strips trailing punctuation', () => {
    const urls = extractSafeUrls(
      'Check https://www.saashub.com/exampleapp-alternatives). Ignore javascript:alert(1) and http://localhost:3000/test and https://user:pass@evil.test/x',
      '<a href="https://www.saashub.com/verify/exampleapp?a=1&amp;b=2">Verify</a>',
    );
    expect(urls).toEqual([
      'https://www.saashub.com/verify/exampleapp?a=1&b=2',
      'https://www.saashub.com/exampleapp-alternatives',
    ]);
  });

  it('picks verify URL and excludes unsubscribe/policy URLs', () => {
    const urls = [
      'https://www.saashub.com/unsubscribe?token=xyz',
      'https://www.saashub.com/privacy',
      'https://www.saashub.com/verify/exampleapp?token=ok',
    ];
    expect(extractVerifyUrl(urls, 'saashub.com')).toBe(
      'https://www.saashub.com/verify/exampleapp?token=ok',
    );
  });

  it('picks candidate listing URL on sourceDomain while skipping bare root and utility paths', () => {
    const urls = [
      'https://www.saashub.com/',
      'https://www.saashub.com/terms',
      'https://www.saashub.com/login',
      'https://otherdomain.example/listing',
      'https://www.saashub.com/verify/exampleapp',
      'https://www.saashub.com/exampleapp-alternatives',
    ];
    expect(extractCandidateListingUrl(urls, 'saashub.com')).toBe(
      'https://www.saashub.com/exampleapp-alternatives',
    );
  });
});

describe('detectAuthorityInboundSignal', () => {
  it('classifies verification emails and extracts verify URL', () => {
    const signal = detectAuthorityInboundSignal({
      fromEmail: 'noreply@saashub.com',
      subject: 'Verify your email to claim ExampleApp',
      bodyText:
        'Click here to verify: https://www.saashub.com/verify/exampleapp-alternatives?t=123',
      sourceDomain: 'saashub.com',
    });
    expect(signal).toEqual({
      event: 'verification',
      verifyUrl: 'https://www.saashub.com/verify/exampleapp-alternatives?t=123',
      listingUrl: null,
      amountCents: null,
    });
  });

  it('classifies approval/live emails and extracts candidate listing URL', () => {
    const signal = detectAuthorityInboundSignal({
      fromEmail: 'hello@theresanaiforthat.com',
      subject: 'Your AI is live!',
      bodyText:
        'Great news, your listing is published at https://theresanaiforthat.com/ai/exampleapp/',
      sourceDomain: 'theresanaiforthat.com',
    });
    expect(signal).toEqual({
      event: 'approval',
      verifyUrl: null,
      listingUrl: 'https://theresanaiforthat.com/ai/exampleapp/',
      amountCents: null,
    });
  });

  it('prioritizes rejection over approval phrases like "not approved"', () => {
    const signal = detectAuthorityInboundSignal({
      fromEmail: 'editorial@exampledir.com',
      subject: 'Submission update',
      bodyText: 'Sorry, your submission was not approved at this time.',
      sourceDomain: 'exampledir.com',
    });
    expect(signal.event).toBe('rejection');
    expect(signal.listingUrl).toBeNull();
  });

  it('classifies Stripe receipt emails with USD amount', () => {
    const signal = detectAuthorityInboundSignal({
      fromEmail: 'receipts@stripe.com',
      subject: 'Your receipt from SourceForge',
      bodyText: 'Receipt for SourceForge Basic Business Listing. Amount paid: $19.00',
      sourceDomain: 'sourceforge.net',
    });
    expect(signal).toEqual({
      event: 'stripe_receipt',
      verifyUrl: null,
      listingUrl: null,
      amountCents: 1900,
    });
  });
});

describe('email shield bypass for matched authority placements', () => {
  it('bypasses marketing headers, directory spam regex, duplicate bursts, and noreply auto-reply ONLY when From domain is authenticated', () => {
    const verdict = classifyInboundEmail(
      makeInput({
        fromEmail: 'noreply@saashub.com',
        subject: 'Verify your business directory listing',
        bodyText:
          'Submit your website to our directory for do-follow backlinks. Click to verify: https://www.saashub.com/verify/exampleapp',
        headers: {
          'list-unsubscribe': '<https://www.saashub.com/unsub>',
          'list-id': '<updates.saashub.com>',
          'auto-submitted': 'auto-generated',
          precedence: 'bulk',
        },
        trustedAuthResults: 'mx.cloudflare.net; dmarc=pass header.from=saashub.com',
        duplicateBurstCount: 4,
        isMatchedAuthorityPlacement: true,
      }),
    );
    expect(verdict.classification).toBe('support');
    expect(verdict.threadStatus).toBe('open');
    expect(verdict.suppressNotify).toBe(false);
    expect(verdict.signals).toContain('matched_authority_placement');
  });

  it('refuses shield bypass when From domain lacks trusted authenticated alignment (spoofed From, missing auth, or DMARC fail)', () => {
    const unauthVerdict = classifyInboundEmail(
      makeInput({
        fromEmail: 'noreply@saashub.com',
        subject: 'Verify your business directory listing',
        bodyText: 'Submit your website to our directory for do-follow backlinks.',
        headers: {
          'list-unsubscribe': '<https://www.saashub.com/unsub>',
          'authentication-results': 'forged.mx; dmarc=pass header.from=saashub.com',
        },
        trustedAuthResults: null,
        duplicateBurstCount: 4,
        isMatchedAuthorityPlacement: true,
      }),
    );
    expect(unauthVerdict.classification).toBe('marketing');
    expect(unauthVerdict.threadStatus).toBe('closed');
    expect(unauthVerdict.signals).toContain('authority_placement_unverified_auth');
    expect(unauthVerdict.signals).not.toContain('matched_authority_placement');

    const dmarcFailVerdict = classifyInboundEmail(
      makeInput({
        fromEmail: 'noreply@saashub.com',
        subject: 'Directory listing update',
        bodyText: 'Submit your website to our directory for guaranteed first page on Google.',
        trustedAuthResults: 'mx.cloudflare.net; dmarc=fail header.from=saashub.com',
        isMatchedAuthorityPlacement: true,
      }),
    );
    expect(dmarcFailVerdict.classification).toBe('spam');
    expect(dmarcFailVerdict.signals).not.toContain('matched_authority_placement');

    expect(
      isTrustedFromDomainVerified({
        fromEmail: 'noreply@saashub.com',
        trustedAuthResults: 'mx.cloudflare.net; dmarc=pass header.from=saashub.com',
      }),
    ).toBe(true);
    expect(
      isTrustedFromDomainVerified({
        fromEmail: 'noreply@saashub.com',
        trustedAuthResults: 'mx.cloudflare.net; dmarc=pass header.from=attacker.example',
      }),
    ).toBe(false);
    expect(
      isTrustedFromDomainVerified({
        fromEmail: 'noreply@saashub.com',
        trustedAuthResults: null,
      }),
    ).toBe(false);
  });

  it('resolveUniqueAuthorityPlacementTarget refuses to guess when multiple active placements share a verified sender domain', () => {
    const p1 = {
      id: 1,
      placementKey: 'article:dev.to/launch-1',
      sourceDomain: 'dev.to',
      title: 'Launch Post Alpha',
      listingUrl: 'https://dev.to/kai/launch-post-alpha',
    };
    const p2 = {
      id: 2,
      placementKey: 'article:dev.to/launch-2',
      sourceDomain: 'dev.to',
      title: 'Launch Post Beta',
      listingUrl: 'https://dev.to/kai/launch-post-beta',
    };

    // Single candidate resolves directly.
    expect(
      resolveUniqueAuthorityPlacementTarget([p1], {
        subject: 'Receipt',
        bodyText: 'Amount paid: $19.00',
      }),
    ).toEqual({ target: p1, ambiguous: [] });

    // Multiple candidates with generic receipt body -> ambiguous (never guesses p1 or costCents==null).
    expect(
      resolveUniqueAuthorityPlacementTarget([p1, p2], {
        subject: 'Payment confirmation via Stripe',
        bodyText: 'Thank you for your payment of $19.00.',
      }),
    ).toEqual({ target: null, ambiguous: [p1, p2] });

    // Multiple candidates narrowed by exact listing URL -> uniquely determined.
    expect(
      resolveUniqueAuthorityPlacementTarget([p1, p2], {
        subject: 'Payment receipt',
        bodyText: 'Featured slot for https://dev.to/kai/launch-post-beta — $19.00',
      }),
    ).toEqual({ target: p2, ambiguous: [] });

    // Multiple candidates narrowed by exact title -> uniquely determined.
    expect(
      resolveUniqueAuthorityPlacementTarget([p1, p2], {
        subject: 'Receipt for Launch Post Alpha',
        bodyText: 'Amount paid: $19.00',
      }),
    ).toEqual({ target: p1, ambiguous: [] });

    // Both titles mentioned -> still ambiguous.
    expect(
      resolveUniqueAuthorityPlacementTarget([p1, p2], {
        subject: 'Bundle receipt',
        bodyText: 'Covers Launch Post Alpha and Launch Post Beta — $38.00',
      }),
    ).toEqual({ target: null, ambiguous: [p1, p2] });
  });

  it('inbox.ts never copies verifyUrl tokens into placement notes and gates auto-sync to unique verified sender_domain matches', () => {
    const inboxSrc = readFileSync(path.join(import.meta.dir, '../inbox.ts'), 'utf8');
    expect(inboxSrc).not.toContain('Verify URL: ${signal.verifyUrl}');
    expect(inboxSrc).not.toContain('verifiedAuthorityMatches.find((p) => p.costCents == null)');
    expect(inboxSrc).toContain('Verification email received in thread #${result.threadId}');
    expect(inboxSrc).toContain("matchedPlacements.filter((p) => p.matchedBy === 'sender_domain')");
    expect(inboxSrc).toContain('resolveUniqueAuthorityPlacementTarget(');
    expect(inboxSrc).toContain('authority_review_candidates');
  });

  it('still suppresses unmatched directory spam and marketing emails', () => {
    const verdict = classifyInboundEmail(
      makeInput({
        fromEmail: 'sales@randomseo.biz',
        subject: 'Boost your rankings',
        bodyText: 'Submit your website to our directory for guaranteed first page on Google.',
        isMatchedAuthorityPlacement: false,
      }),
    );
    expect(verdict.classification).toBe('spam');
    expect(verdict.threadStatus).toBe('spam');
    expect(verdict.suppressNotify).toBe(true);
  });

  it('still catches real bounces and phishing even when matched to a placement', () => {
    expect(
      isAutoResponderInbound({
        fromEmail: 'mailer-daemon@saashub.com',
        subject: 'Undeliverable: verify',
        allowAutomatedNotification: true,
      }),
    ).toBe(true);

    expect(
      isAutoResponderInbound({
        fromEmail: 'noreply@saashub.com',
        subject: 'Verify your email address',
        headers: { 'auto-submitted': 'auto-generated', precedence: 'bulk' },
        allowAutomatedNotification: true,
      }),
    ).toBe(false);

    const phishing = classifyInboundEmail(
      makeInput({
        fromEmail: 'security@fake-dir.com',
        fromName: 'Stripe Security',
        subject: 'Action required: your Stripe account is suspended',
        bodyText: 'Verify your account immediately at https://stripe-billing-check.evil/login',
        isMatchedAuthorityPlacement: true,
      }),
    );
    expect(phishing.classification).toBe('phishing');
    expect(phishing.threadStatus).toBe('spam');
  });
});
