import { describe, expect, it } from 'bun:test';
import { simpleParser } from 'mailparser';

import {
  classifyInboundEmail,
  computeInboundContentFingerprint,
  isProtectedInfrastructureSender,
  resolveDuplicateBurstCount,
  type ClassifyInboundEmailInput,
} from '@/lib/inbox-email-shield';
import { extractAutoResponderHeaders, extractInboundShieldHeaders } from '@/lib/inbox-local-triage';

function makeInput(overrides: Partial<ClassifyInboundEmailInput> = {}): ClassifyInboundEmailInput {
  return {
    fromEmail: 'stranger@example.com',
    fromName: null,
    siteDomain: 'exampleapp.me',
    subject: 'Support question',
    bodyText: 'Hello team, I need help with an API request on my account.',
    bodyHtml: null,
    headers: undefined,
    isKnownCustomer: false,
    isExistingActiveThread: false,
    isProtectedSender: false,
    duplicateBurstCount: 0,
    ...overrides,
  };
}

describe('extractInboundShieldHeaders', () => {
  it('extracts all 17 shield headers from Map-like and plain objects while preserving extractAutoResponderHeaders alias', () => {
    const map = new Map<string, unknown>([
      ['Auto-Submitted', 'no'],
      ['X-Auto-Response-Suppress', 'OOF'],
      ['Precedence', 'list'],
      ['List-Unsubscribe', '<https://example.com/unsub>'],
      ['List-Unsubscribe-Post', 'List-Unsubscribe=One-Click'],
      ['List-ID', '<digest.example.com>'],
      ['Feedback-ID', '123:campaign:esp'],
      ['Authentication-Results', 'mx.google.com; dkim=pass; spf=pass; dmarc=pass'],
      ['Return-Path', { text: '<bounce@example.com>', value: [{ address: 'bounce@example.com' }] }],
      ['Reply-To', { value: [{ address: 'reply@example.com' }] }],
      ['X-Campaign-ID', 'camp-99'],
      ['X-Mailgun-Tag', 'newsletter'],
      ['X-MC-User', 'mc-123'],
      ['X-SG-EID', 'sg-xyz'],
      ['X-SES-Outgoing', '2026.12.09-1.2.3.4'],
      ['X-PM-Message-Id', 'pm-abc'],
      ['X-HubSpot-MID', 'hs-456'],
      ['X-Custom-Ignore', 'nope'],
    ]);

    const extracted = extractInboundShieldHeaders(map);
    expect(extracted).toEqual({
      'auto-submitted': 'no',
      'x-auto-response-suppress': 'OOF',
      precedence: 'list',
      'list-unsubscribe': '<https://example.com/unsub>',
      'list-unsubscribe-post': 'List-Unsubscribe=One-Click',
      'list-id': '<digest.example.com>',
      'feedback-id': '123:campaign:esp',
      'authentication-results': 'mx.google.com; dkim=pass; spf=pass; dmarc=pass',
      'return-path': '<bounce@example.com>',
      'reply-to': 'reply@example.com',
      'x-campaign-id': 'camp-99',
      'x-mailgun-tag': 'newsletter',
      'x-mc-user': 'mc-123',
      'x-sg-eid': 'sg-xyz',
      'x-ses-outgoing': '2026.12.09-1.2.3.4',
      'x-pm-message-id': 'pm-abc',
      'x-hubspot-mid': 'hs-456',
    });
    expect(extractAutoResponderHeaders(map)).toEqual(extracted);
  });

  it('extracts collapsed List-ID and List-Unsubscribe headers from real mailparser simpleParser output', async () => {
    const rawDigestMime = [
      'From: "Wired Digest" <digest@wired.business>',
      'To: support@exampleapp.me',
      'Subject: Product launch notes',
      'Message-ID: <list-id-only@wired.business>',
      'List-ID: <weekly.wired.business>',
      'Content-Type: text/plain; charset=utf-8',
      '',
      'Here are our latest notes for the week.',
    ].join('\r\n');
    const parsedDigest = await simpleParser(rawDigestMime);
    const extracted = extractInboundShieldHeaders(parsedDigest.headers, parsedDigest.headerLines);
    expect(extracted?.['list-id']).toContain('weekly.wired.business');
    expect(
      classifyInboundEmail(
        makeInput({
          fromEmail: 'digest@wired.business',
          subject: parsedDigest.subject ?? '',
          bodyText: parsedDigest.text ?? '',
          headers: extracted,
        }),
      ),
    ).toMatchObject({ classification: 'marketing', threadStatus: 'closed' });

    const rawUnsubMime = [
      'From: "Growth" <news@saas.example>',
      'To: support@exampleapp.me',
      'Subject: Update',
      'List-Unsubscribe: <https://saas.example/unsub>',
      'List-Unsubscribe-Post: List-Unsubscribe=One-Click',
      'Content-Type: text/plain; charset=utf-8',
      '',
      'Short note without body unsubscribe text.',
    ].join('\r\n');
    const parsedUnsub = await simpleParser(rawUnsubMime);
    const extractedUnsub = extractInboundShieldHeaders(
      parsedUnsub.headers,
      parsedUnsub.headerLines,
    );
    expect(extractedUnsub?.['list-unsubscribe']).toContain('https://saas.example/unsub');
    expect(extractedUnsub?.['list-unsubscribe-post']).toBe('List-Unsubscribe=One-Click');
    expect(
      classifyInboundEmail(
        makeInput({
          fromEmail: 'news@saas.example',
          subject: parsedUnsub.subject ?? '',
          bodyText: parsedUnsub.text ?? '',
          headers: extractedUnsub,
        }),
      ),
    ).toMatchObject({ classification: 'marketing', threadStatus: 'closed' });
  });
});

describe('computeInboundContentFingerprint', () => {
  it('strips Re:/Fwd: prefixes, normalizes whitespace, and returns a 32-char sha256 hex prefix', () => {
    const fp1 = computeInboundContentFingerprint(
      'Re: Fwd: Water Treatment Solutions',
      'We supply industrial water treatment systems across the US.',
      null,
    );
    const fp2 = computeInboundContentFingerprint(
      'Water   Treatment   Solutions',
      null,
      '<p>We supply   industrial water<br/>treatment systems across the US.</p>',
    );
    expect(fp1).toMatch(/^[0-9a-f]{32}$/);
    expect(fp1).toBe(fp2);
  });

  it('returns null when normalized content has fewer than 20 meaningful chars and differentiates distinct attachments', () => {
    expect(computeInboundContentFingerprint('Re: Hi', 'Thanks!', null)).toBeNull();
    expect(computeInboundContentFingerprint('   ', '   <p>ok</p>   ', null)).toBeNull();

    const scan1 = computeInboundContentFingerprint('', 'See attached scanned document.', null, [
      {
        filename: 'doc-101.pdf',
        content_type: 'application/pdf',
        size: 1200,
        _content: Buffer.from('PDF_CONTENT_A'),
      },
    ]);
    const scan2 = computeInboundContentFingerprint('', 'See attached scanned document.', null, [
      {
        filename: 'doc-102.pdf',
        content_type: 'application/pdf',
        size: 1200,
        _content: Buffer.from('PDF_CONTENT_B'),
      },
    ]);
    expect(scan1).not.toBeNull();
    expect(scan2).not.toBeNull();
    expect(scan1).not.toBe(scan2);

    // Resend errored/oversized placeholder attachments carry empty buffers and no sha256;
    // return null so distinct failed attachments never collide on empty attachment hashes.
    expect(
      computeInboundContentFingerprint('', 'See attached scanned document.', null, [
        {
          filename: 'scan.pdf',
          content_type: 'application/pdf',
          size: null,
          sha256: null,
          attachment_error: 'attachment_too_large',
          _content: Buffer.alloc(0),
        },
      ]),
    ).toBeNull();
    expect(
      computeInboundContentFingerprint('', 'See attached scanned document.', null, [
        {
          filename: 'scan.pdf',
          content_type: 'application/pdf',
          size: 4096,
          sha256: null,
          _content: Buffer.alloc(0),
        },
      ]),
    ).toBeNull();
  });
});

describe('isProtectedInfrastructureSender', () => {
  it('matches infrastructure providers, subdomains, and siteDomain', () => {
    for (const addr of [
      'notifications@stripe.com',
      'noreply@mail.cloudflare.com',
      'alerts@resend.com',
      'service@paypal.com',
      'support@wise.com',
      'billing@airwallex.com',
      'ops@waffo.com',
      'notify@oxapay.com',
      'alerts@boomfi.xyz',
      'team@exampleapp.me',
      'mail@sub.exampleapp.me',
    ]) {
      expect(isProtectedInfrastructureSender(addr, 'https://www.exampleapp.me/')).toBe(true);
    }

    for (const addr of [
      'info@rp.minometric.com',
      'billing@fake-stripe.com',
      'alice@not-exampleapp.me',
    ]) {
      expect(isProtectedInfrastructureSender(addr, 'exampleapp.me')).toBe(false);
    }
  });
});

describe('classifyInboundEmail', () => {
  it('enforces Layer 0 whitelist red line for known customers, active threads, and protected senders', () => {
    const knownCustomerWithMarketingHeaders = classifyInboundEmail(
      makeInput({
        fromEmail: 'vip@enterprise.test',
        subject: 'Domain for sale? No, checking invoice',
        bodyText: 'Please verify your account invoice and list-manage.com link.',
        headers: {
          'list-unsubscribe': '<https://enterprise.test/unsub>',
          'authentication-results': 'mx.arcops.cc; dmarc=fail; spf=fail',
        },
        isKnownCustomer: true,
      }),
    );
    expect(knownCustomerWithMarketingHeaders).toMatchObject({
      classification: 'support',
      threadStatus: 'open',
      suppressNotify: false,
      suppressAutoDraft: false,
    });
    expect(knownCustomerWithMarketingHeaders.signals).toContain('dmarc_fail_warning');

    const activeThreadVerdict = classifyInboundEmail(
      makeInput({
        fromEmail: 'customer@gmail.com',
        isExistingActiveThread: true,
        duplicateBurstCount: 5,
      }),
    );
    expect(activeThreadVerdict).toMatchObject({
      classification: 'support',
      threadStatus: 'open',
      suppressNotify: false,
      suppressAutoDraft: false,
    });

    const stripeAlert = classifyInboundEmail(
      makeInput({
        fromEmail: 'notifications@stripe.com',
        fromName: 'Stripe',
        subject: 'Action required: Stripe payout notice',
        bodyText: 'Your payout schedule has been updated for your Stripe account.',
        headers: {
          'list-unsubscribe': '<https://stripe.com/unsubscribe>',
        },
        trustedAuthResults:
          'mx.cloudflare.net; dmarc=pass header.from=stripe.com; spf=pass smtp.mailfrom=stripe.com',
        isProtectedSender: true,
        duplicateBurstCount: 3,
      }),
    );
    expect(stripeAlert).toMatchObject({
      classification: 'support',
      threadStatus: 'open',
      suppressNotify: false,
      suppressAutoDraft: false,
    });
    expect(stripeAlert.signals).not.toContain('dmarc_fail_warning');

    // Forged raw MIME Authentication-Results without trustedAuthResults must NOT grant protected_sender.
    const forgedRawMimeClaim = classifyInboundEmail(
      makeInput({
        fromEmail: 'noreply@stripe.com',
        fromName: 'Stripe',
        subject: 'Notice',
        bodyText: 'Verify your account at https://evil-stripe.xyz/auth',
        headers: {
          'authentication-results':
            'mx.evil.test; dmarc=pass header.from=stripe.com; spf=pass smtp.mailfrom=stripe.com',
          'list-unsubscribe': '<https://evil-stripe.xyz/unsub>',
        },
        isProtectedSender: true,
      }),
    );
    expect(forgedRawMimeClaim.signals).not.toContain('protected_sender');
    expect(forgedRawMimeClaim.classification).not.toBe('support');

    // trustedAuthResults with DMARC pass but missing header.from= must NOT grant protected_sender.
    const missingHeaderFromClaim = classifyInboundEmail(
      makeInput({
        fromEmail: 'noreply@stripe.com',
        fromName: 'Stripe',
        subject: 'Notice',
        bodyText: 'Weekly digest from https://evil-stripe.xyz',
        headers: { 'list-unsubscribe': '<https://evil-stripe.xyz/unsub>' },
        trustedAuthResults: 'mx.cloudflare.net; dmarc=pass',
        isProtectedSender: true,
      }),
    );
    expect(missingHeaderFromClaim.signals).not.toContain('protected_sender');
    expect(missingHeaderFromClaim.classification).not.toBe('support');

    // Unverified protected-sender claim (missing Authentication-Results) must NOT bypass Layer 1/2.
    const unverifiedProtectedClaim = classifyInboundEmail(
      makeInput({
        fromEmail: 'notifications@stripe.com',
        fromName: 'Stripe',
        subject: 'Action required: verify your account',
        bodyText: 'Please verify your account at https://evil-stripe-login.xyz/auth immediately.',
        headers: { 'list-unsubscribe': '<https://evil-stripe-login.xyz/unsub>' },
        isProtectedSender: true,
        duplicateBurstCount: 2,
      }),
    );
    expect(unverifiedProtectedClaim.classification).not.toBe('support');
    expect(unverifiedProtectedClaim.suppressNotify).toBe(true);

    // Unaligned SPF pass (smtp.mailfrom for a different domain, no DMARC pass) must NOT grant protected_sender.
    const unalignedSpfClaim = classifyInboundEmail(
      makeInput({
        fromEmail: 'noreply@stripe.com',
        fromName: 'Stripe',
        subject: 'Notice',
        bodyText: 'Review your recent invoice at https://evil-stripe.xyz/inv',
        headers: {
          'authentication-results': 'mx.arcops.cc; spf=pass smtp.mailfrom=evil-sender.xyz',
          'list-unsubscribe': '<https://evil-sender.xyz/unsub>',
        },
        isProtectedSender: true,
      }),
    );
    expect(unalignedSpfClaim.signals).not.toContain('protected_sender');
    expect(unalignedSpfClaim.classification).not.toBe('support');
  });

  it('catches Layer 1A phishing including real AWS phishing samples and auth alignment failures', () => {
    const minometricAwsPhish = classifyInboundEmail(
      makeInput({
        fromEmail: 'info@rp.minometric.com',
        fromName: 'Amazon Web Services',
        subject: 'Action Required: Your AWS billing account is overdue',
        bodyText:
          'Dear customer, your Amazon Web Services balance is overdue and your account will be suspended. Verify your account immediately.',
      }),
    );
    expect(minometricAwsPhish).toMatchObject({
      classification: 'phishing',
      threadStatus: 'spam',
      suppressNotify: true,
      suppressAutoDraft: true,
    });

    const briefingintelAwsPhish = classifyInboundEmail(
      makeInput({
        fromEmail: 'info@rp.briefingintel.com',
        fromName: 'Billing Notice',
        subject: 'AWS Account Suspended - Payment Failed',
        bodyText:
          'Your Amazon Web Services account has been suspended due to an overdue invoice. Update your payment method at https://aws-billing-verify.briefingintel.com/pay',
      }),
    );
    expect(briefingintelAwsPhish).toMatchObject({
      classification: 'phishing',
      threadStatus: 'spam',
      suppressNotify: true,
      suppressAutoDraft: true,
    });

    const authFailurePhish = classifyInboundEmail(
      makeInput({
        fromEmail: 'security@legit-partner.com',
        subject: 'Important security update',
        bodyText: 'Please review the attached document regarding your account.',
        trustedAuthResults: 'mx.arcops.cc; dmarc=fail; spf=softfail',
        headers: {
          'authentication-results': 'mx.arcops.cc; dmarc=fail; spf=softfail',
          'return-path': '<bounce@spoof-sender.ru>',
        },
      }),
    );
    expect(authFailurePhish).toMatchObject({
      classification: 'phishing',
      reason: 'dmarc_fail_with_spf_or_return_path_drift',
      threadStatus: 'spam',
      suppressNotify: true,
      suppressAutoDraft: true,
    });

    const spoofedProtectedSender = classifyInboundEmail(
      makeInput({
        fromEmail: 'billing@stripe.com',
        fromName: 'Stripe Billing',
        subject: 'Action required: verify your account',
        bodyText: 'Your Stripe account is suspended. Update payment method now.',
        trustedAuthResults: 'mx.arcops.cc; dmarc=fail; spf=fail',
        headers: {
          'authentication-results': 'mx.arcops.cc; dmarc=fail; spf=fail',
          'return-path': '<bounce@spoof-relay.xyz>',
        },
        isProtectedSender: true,
      }),
    );
    expect(spoofedProtectedSender).toMatchObject({
      classification: 'phishing',
      threadStatus: 'spam',
      suppressNotify: true,
      suppressAutoDraft: true,
    });
  });

  it('catches Layer 1B marketing newsletters including sam@wired.business', () => {
    const wiredNewsletter = classifyInboundEmail(
      makeInput({
        fromEmail: 'sam@wired.business',
        fromName: 'Sam from Wired Business',
        subject: 'Weekly AI & SaaS Growth Digest',
        bodyText:
          'Here are this week top founder stories. View this email in your browser or unsubscribe at https://wired.business/unsubscribe',
        headers: {
          'list-unsubscribe': '<https://wired.business/unsubscribe>',
          'list-id': '<weekly.wired.business>',
        },
      }),
    );
    expect(wiredNewsletter).toMatchObject({
      classification: 'marketing',
      threadStatus: 'closed',
      suppressNotify: true,
      suppressAutoDraft: true,
    });

    const hubspotFooterMarketing = classifyInboundEmail(
      makeInput({
        fromEmail: 'growth@saasvendor.io',
        subject: 'New features for your marketing team',
        bodyHtml:
          '<p>Check out our weekly newsletter! <a href="https://email.hubspotlinks.com/hs-click/123">Read more</a></p>',
      }),
    );
    expect(hubspotFooterMarketing).toMatchObject({
      classification: 'marketing',
      threadStatus: 'closed',
      suppressNotify: true,
      suppressAutoDraft: true,
    });
  });

  it('catches Layer 1C domain-sale & industrial spam and Layer 2 duplicate bursts', () => {
    const domainSale = classifyInboundEmail(
      makeInput({
        fromEmail: 'domainrun@qq.com',
        subject: 'SexApi.com Domain for sale',
        bodyText: 'Hello, SexApi.com domain is for sale. Reply if you want to buy this domain.',
      }),
    );
    expect(domainSale).toMatchObject({
      classification: 'spam',
      threadStatus: 'spam',
      suppressNotify: true,
      suppressAutoDraft: true,
    });

    const waterTreatmentKeywords = classifyInboundEmail(
      makeInput({
        fromEmail: 'admin@thechoicescollective.com',
        subject: 'Water treatment systems quote',
        bodyText:
          'We supply commercial wastewater treatment systems. Factory direct wholesale prices, MOQ 1 unit.',
        duplicateBurstCount: 0,
      }),
    );
    expect(waterTreatmentKeywords).toMatchObject({
      classification: 'spam',
      threadStatus: 'spam',
      suppressNotify: true,
      suppressAutoDraft: true,
    });

    const genericBurstOnly = classifyInboundEmail(
      makeInput({
        fromEmail: 'admin@thechoicescollective.com',
        subject: 'Partnership opportunity for your company',
        bodyText:
          'Hello, we wanted to reach out regarding a B2B commercial service offering across your region.',
        duplicateBurstCount: 2,
      }),
    );
    expect(genericBurstOnly).toMatchObject({
      classification: 'spam',
      reason: 'duplicate_burst_fingerprint',
      threadStatus: 'spam',
      suppressNotify: true,
      suppressAutoDraft: true,
    });
  });

  it('produces zero false positives on real customer support emails and Stripe/Cloudflare alerts', () => {
    const samples: Array<{ label: string; input: ClassifyInboundEmailInput }> = [
      {
        label: 'ETH top-up not credited',
        input: makeInput({
          fromEmail: 'dev@onchain-user.io',
          fromName: 'Alex',
          subject: 'ETH top-up not credited',
          bodyText:
            'Hi support, I sent 0.05 ETH to my deposit address 20 minutes ago (tx 0xabc123) and my balance has not updated yet.',
        }),
      },
      {
        label: 'Underpaid USDT top-up',
        input: makeInput({
          fromEmail: 'trader@gmail.com',
          subject: 'Underpaid USDT top-up',
          bodyText:
            'I accidentally sent 19.5 USDT instead of 20 USDT on TRC20. Can you help credit my account or refund?',
        }),
      },
      {
        label: 'Card payment fails with internal error',
        input: makeInput({
          fromEmail: 'buyer@studio.co',
          fromName: 'Jordan',
          subject: 'Card payment fails with "internal error"',
          bodyText:
            'When I try to pay via Stripe checkout, my card payment failed with "internal error". How can I fix this?',
        }),
      },
      {
        label: 'First-time user mentioning Stripe + suspended account',
        input: makeInput({
          fromEmail: 'newuser@gmail.com',
          fromName: 'Casey',
          subject: 'Account help',
          bodyText: 'My account was suspended after I paid through Stripe. Can you help?',
        }),
      },
      {
        label: 'First-time user saying My Stripe payment failed',
        input: makeInput({
          fromEmail: 'newuser2@gmail.com',
          fromName: 'Taylor',
          subject: 'Checkout issue',
          bodyText: 'My Stripe payment failed. Can you help?',
        }),
      },
      {
        label: 'First-time user mentioning Stripe + failed payment with imgur screenshot URL',
        input: makeInput({
          fromEmail: 'buyer2@studio.co',
          fromName: 'Morgan',
          subject: 'Stripe payment issue',
          bodyText:
            'My Stripe payment failed and my account shows suspended, see screenshot: https://imgur.com/a/abc123',
        }),
      },
      {
        label: 'First-time user mentioning AWS billing invoice with loom video URL',
        input: makeInput({
          fromEmail: 'devops@acme.io',
          fromName: 'Chris',
          subject: 'Urgent AWS billing invoice question',
          bodyText:
            'Action required from our side for the overdue AWS billing invoice question, recording: https://loom.com/share/xyz',
        }),
      },
      {
        label: 'Chinese pricing inquiry',
        input: makeInput({
          fromEmail: 'user@163.com',
          subject: '你好，咱们的模型定价策略是什么',
          bodyText:
            '你好，我想了解一下咱们的模型定价策略是什么，按量计费还是订阅制？另外怎么取消邮件订阅？',
        }),
      },
      {
        label: 'Stripe alert',
        input: makeInput({
          fromEmail: 'support@stripe.com',
          fromName: 'Stripe',
          subject: 'Dispute notification for charge ch_123',
          bodyText: 'A customer opened a dispute on a recent Stripe charge.',
          trustedAuthResults: 'mx.cloudflare.net; dmarc=pass header.from=stripe.com',
          isProtectedSender: isProtectedInfrastructureSender('support@stripe.com', 'exampleapp.me'),
        }),
      },
      {
        label:
          'Forwarded Stripe alert where trusted edge DMARC passes despite historical MIME fail',
        input: makeInput({
          fromEmail: 'alerts@stripe.com',
          fromName: 'Stripe',
          subject: 'Webhook delivery issue',
          bodyText: 'Notice about webhook retries.',
          headers: { 'authentication-results': 'old-forwarder.example; dmarc=fail' },
          trustedAuthResults: 'mx.cloudflare.net; dmarc=pass header.from=stripe.com',
          isProtectedSender: isProtectedInfrastructureSender('alerts@stripe.com', 'exampleapp.me'),
        }),
      },
      {
        label: 'First-time prospect support email sent via Mailgun/SendGrid with ESP headers only',
        input: makeInput({
          fromEmail: 'prospect@agency.co',
          fromName: 'Sam',
          subject: 'Questions before subscribing',
          bodyText: 'Hi team, do you support concurrent Midjourney jobs on the Pro plan?',
          headers: {
            'x-mailgun-tag': 'support-outbound',
            'x-sg-eid': 'sg-12345',
            'feedback-id': 'transactional:support',
          },
        }),
      },
      {
        label:
          'Resend Stripe alert without trustedAuthResults containing historical hop dmarc=fail',
        input: makeInput({
          fromEmail: 'alerts@stripe.com',
          fromName: 'Stripe',
          subject: 'Webhook delivery notice',
          bodyText: 'Notice about webhook retries.',
          headers: {
            'authentication-results': [
              'mx.resend.dev; dmarc=pass header.from=stripe.com',
              'old-hop.example; dmarc=fail',
            ],
          },
          isProtectedSender: isProtectedInfrastructureSender('alerts@stripe.com', 'exampleapp.me'),
        }),
      },
      {
        label: 'Customer asking about importing Mailchimp contacts with mailchimp.com help URL',
        input: makeInput({
          fromEmail: 'founder@newco.io',
          fromName: 'Pat',
          subject: 'Migration question',
          bodyText:
            'Can I import my Mailchimp contacts into your platform? See https://mailchimp.com/help/export-contacts/',
        }),
      },
      {
        label: 'Isolated tracking URL without unsubscribe or newsletter cues stays open support',
        input: makeInput({
          fromEmail: 'buyer3@agency.io',
          subject: 'Order reference link',
          bodyText: 'Here is the link we got: https://email.hubspotlinks.com/hs-click/abc',
        }),
      },
      {
        label:
          'Forwarded urgent Stripe alert via Resend with historical fail + forwarder return-path',
        input: makeInput({
          fromEmail: 'alerts@stripe.com',
          fromName: 'Stripe',
          subject: 'Action required: verify your webhook endpoint',
          bodyText: 'Action required: your Stripe account payment failed alert needs attention.',
          headers: {
            'authentication-results': [
              'mx.resend.dev; dmarc=pass header.from=stripe.com',
              'old-hop.example; dmarc=fail',
            ],
            'return-path': '<bounce@forwarder.example>',
          },
          isProtectedSender: isProtectedInfrastructureSender('alerts@stripe.com', 'exampleapp.me'),
        }),
      },
      {
        label: 'Presales inquiry mentioning wastewater treatment reports',
        input: makeInput({
          fromEmail: 'engineer@waterlab.org',
          fromName: 'Maya',
          subject: 'PDF OCR question',
          bodyText: 'Can your API extract text from wastewater treatment reports?',
        }),
      },
      {
        label: 'Unregistered buyer self-reporting Stripe account suspended with alternate Reply-To',
        input: makeInput({
          fromEmail: 'founder@newshop.io',
          fromName: 'Morgan',
          subject: 'Stripe account suspended',
          bodyText:
            'My Stripe account was suspended today — will that affect my pending order here?',
          headers: {
            'reply-to': 'ops@other-domain.co',
          },
        }),
      },
      {
        label:
          'SendGrid transactional alert with X-SG-EID and View this email in your browser footer',
        input: makeInput({
          fromEmail: 'status@api-vendor.io',
          fromName: 'API Vendor Status',
          subject: 'Service incident update',
          bodyText:
            'We are investigating elevated API latency. View this email in your browser if formatting looks off.',
          headers: {
            'x-sg-eid': 'sg-incident-999',
          },
        }),
      },
      {
        label: 'Customer introducing manufacturing business and asking about API PDF extraction',
        input: makeInput({
          fromEmail: 'engineer@waterlab.org',
          fromName: 'Maya',
          subject: 'API question for inspection reports',
          bodyText:
            'We manufacture wastewater treatment systems. Can your API extract data from our inspection reports?',
        }),
      },
      {
        label: 'Presales inquiry mentioning wastewater treatment records for commercial facilities',
        input: makeInput({
          fromEmail: 'engineer@waterlab.org',
          fromName: 'Maya',
          subject: 'PDF OCR quote question',
          bodyText: 'Can your API extract wastewater treatment records for commercial facilities?',
        }),
      },
      {
        label:
          'SendGrid transactional alert with X-SG-EID and Manage your email preferences footer',
        input: makeInput({
          fromEmail: 'status@api-vendor.io',
          fromName: 'API Vendor Status',
          subject: 'Service incident update',
          bodyText:
            'We are investigating elevated API latency. View incident details at https://u123.ct.sendgrid.net/ls/click?upn=status-incident\n\nManage your email preferences',
          headers: {
            'x-sg-eid': 'sg-incident-999',
          },
        }),
      },
      {
        label: 'Forwarded buyer Stripe payment failure email with relay Return-Path',
        input: makeInput({
          fromEmail: 'buyer4@company.com',
          fromName: 'Sam',
          subject: 'Stripe checkout problem',
          bodyText: 'My Stripe payment failed, can you check my invoice?',
          headers: {
            'return-path': '<bounce@forwarder.example>',
          },
        }),
      },
      {
        label: 'SendGrid transactional service incident alert with X-SG-EID and tracking link',
        input: makeInput({
          fromEmail: 'status@api-vendor.io',
          fromName: 'API Vendor Status',
          subject: 'Service incident update',
          bodyText:
            'We are investigating elevated API latency. View incident details at https://u123.ct.sendgrid.net/ls/click?upn=status-incident',
          headers: {
            'x-sg-eid': 'sg-incident-999',
          },
        }),
      },
      {
        label: 'Cloudflare alert',
        input: makeInput({
          fromEmail: 'noreply@notify.cloudflare.com',
          fromName: 'Cloudflare',
          subject: 'SSL certificate renewed for exampleapp.me',
          bodyText: 'Your Cloudflare Universal SSL certificate for exampleapp.me has been renewed.',
          trustedAuthResults: 'mx.cloudflare.net; dmarc=pass header.from=notify.cloudflare.com',
          isProtectedSender: isProtectedInfrastructureSender(
            'noreply@notify.cloudflare.com',
            'exampleapp.me',
          ),
        }),
      },
    ];

    for (const sample of samples) {
      const verdict = classifyInboundEmail(sample.input);
      expect(verdict.classification, sample.label).toBe('support');
      expect(verdict.threadStatus, sample.label).toBe('open');
      expect(verdict.suppressNotify, sample.label).toBe(false);
      expect(verdict.suppressAutoDraft, sample.label).toBe(false);
    }

    const spoofingLinkPhish = classifyInboundEmail(
      makeInput({
        fromEmail: 'billing@untrusted-relay.example',
        fromName: 'Billing Team',
        subject: 'Stripe billing issue notice',
        bodyText:
          'Stripe payment failed — your balance is overdue. Confirm at https://stripe-billing-verify.evil.example/pay',
      }),
    );
    expect(spoofingLinkPhish).toMatchObject({
      classification: 'phishing',
      reason: 'brand_impersonation_stripe',
      threadStatus: 'spam',
    });
  });

  it('uses only the outermost Authentication-Results hop for protected_sender and avoids 2-site cross-product burst false positives', () => {
    const forgedHop2 = classifyInboundEmail(
      makeInput({
        fromEmail: 'noreply@notify.cloudflare.com',
        fromName: 'Cloudflare',
        subject: 'Notice',
        bodyText: 'Notice with forged second hop.',
        trustedAuthResults:
          'mx.cloudflare.net; dmarc=none header.from=notify.cloudflare.com, mx.evil.test; dmarc=pass header.from=notify.cloudflare.com',
        isProtectedSender: true,
      }),
    );
    expect(forgedHop2.signals).not.toContain('protected_sender');
    expect(forgedHop2.signals).toContain('protected_sender_unverified_auth');
    expect(forgedHop2.classification).toBe('auto_reply');

    const forwardedStripe = classifyInboundEmail(
      makeInput({
        fromEmail: 'alerts@stripe.com',
        fromName: 'Stripe',
        subject: 'Webhook delivery issue',
        bodyText: 'Notice about webhook retries.',
        headers: { 'authentication-results': 'old-forwarder.example; dmarc=fail' },
        trustedAuthResults: 'mx.cloudflare.net; dmarc=pass header.from=stripe.com',
        isProtectedSender: true,
      }),
    );
    expect(forwardedStripe.signals).toContain('protected_sender');
    expect(forwardedStripe.signals).toContain('historical_auth_fail_observed');

    const resendHistoricalFail = classifyInboundEmail(
      makeInput({
        fromEmail: 'alerts@stripe.com',
        fromName: 'Stripe',
        subject: 'Webhook delivery notice',
        bodyText: 'Notice about webhook retries.',
        headers: {
          'authentication-results': [
            'mx.resend.dev; dmarc=pass header.from=stripe.com',
            'old-hop.example; dmarc=fail',
          ],
        },
        isProtectedSender: true,
      }),
    );
    expect(resendHistoricalFail.classification).toBe('support');
    expect(resendHistoricalFail.signals).toContain('raw_auth_fail_observed');
    expect(resendHistoricalFail.signals).not.toContain('protected_sender_auth_failed');

    const espCorroboratedPromo = classifyInboundEmail(
      makeInput({
        fromEmail: 'promo@vendor.io',
        subject: 'Spring sale',
        bodyText: 'Upgrade today! Unsubscribe here: https://vendor.io/unsubscribe',
        headers: { 'x-mailgun-tag': 'spring-promo' },
      }),
    );
    expect(espCorroboratedPromo).toMatchObject({
      classification: 'marketing',
      reason: 'marketing_header_x-mailgun-tag',
      threadStatus: 'closed',
    });

    expect(
      resolveDuplicateBurstCount({
        totalMatches: 1,
        sameSiteExactSenderMatches: 0,
        sameSiteDomainMatches: 0,
        crossSiteMatches: 1,
        sameExactSenderMatches: 1,
        sameDomainMatches: 1,
      }),
    ).toBe(0);

    expect(
      resolveDuplicateBurstCount({
        totalMatches: 1,
        sameSiteExactSenderMatches: 1,
        sameSiteDomainMatches: 1,
        crossSiteMatches: 0,
        sameExactSenderMatches: 1,
        sameDomainMatches: 1,
      }),
    ).toBe(0);

    expect(
      resolveDuplicateBurstCount({
        totalMatches: 2,
        sameSiteExactSenderMatches: 2,
        sameSiteDomainMatches: 2,
        crossSiteMatches: 0,
        sameExactSenderMatches: 2,
        sameDomainMatches: 2,
      }),
    ).toBe(2);

    expect(
      resolveDuplicateBurstCount({
        totalMatches: 2,
        sameSiteExactSenderMatches: 0,
        sameSiteDomainMatches: 0,
        crossSiteMatches: 2,
        sameExactSenderMatches: 2,
        sameDomainMatches: 2,
      }),
    ).toBe(2);
  });
});

describe('transactional verification / OTP exemption', () => {
  it('exempts Substack OTP, account creation, unregistered directory verification, and CJK OTP while suppressing auto-draft', () => {
    const substackOtp = classifyInboundEmail(
      makeInput({
        fromEmail: 'no-reply@substack.com',
        siteDomain: 'loop.example.com',
        subject: '974156 is your Substack verification code',
        bodyText: 'Enter this verification code to sign in to Substack: 974156',
        headers: {
          'list-unsubscribe': '<https://email.mg1.substack.com/unsubscribe>',
          'auto-submitted': 'auto-generated',
          precedence: 'bulk',
        },
      }),
    );
    expect(substackOtp).toMatchObject({
      classification: 'support',
      reason: 'transactional_verification_exempt',
      threadStatus: 'open',
      suppressNotify: false,
      suppressAutoDraft: true,
    });
    expect(substackOtp.signals).toContain('transactional_verification_exempt');

    const substackSignup = classifyInboundEmail(
      makeInput({
        fromEmail: 'no-reply@substack.com',
        siteDomain: 'loop.example.com',
        subject: 'Create your account on Substack',
        bodyText:
          'Click the button below to create your account on Substack: https://email.mg1.substack.com/c/eJx123456',
        headers: {
          'list-unsubscribe': '<https://email.mg1.substack.com/unsubscribe>',
        },
      }),
    );
    expect(substackSignup).toMatchObject({
      classification: 'support',
      reason: 'transactional_verification_exempt',
      threadStatus: 'open',
      suppressNotify: false,
      suppressAutoDraft: true,
    });

    const directoryVerifyResend = classifyInboundEmail(
      makeInput({
        fromEmail: 'system@saashub.com',
        siteDomain: 'loop.example.com',
        subject: 'loop.example.com verification @ SaaSHub',
        bodyText: 'Please confirm your email address: https://www.saashub.com/verify/abc123',
        headers: {
          'list-unsubscribe': '<https://saashub.com/unsubscribe>',
        },
        duplicateBurstCount: 2,
      }),
    );
    expect(directoryVerifyResend).toMatchObject({
      classification: 'support',
      reason: 'transactional_verification_exempt',
      threadStatus: 'open',
      suppressNotify: false,
      suppressAutoDraft: true,
    });

    const cjkOtp = classifyInboundEmail(
      makeInput({
        fromEmail: 'noreply@portal.example.cn',
        siteDomain: 'exampleorg.dev',
        subject: '登录验证码',
        bodyText: '您的验证码：482910，请在 5 分钟内输入完成验证。',
        headers: {
          'list-unsubscribe': '<https://portal.example.cn/unsub>',
        },
      }),
    );
    expect(cjkOtp).toMatchObject({
      classification: 'support',
      reason: 'transactional_verification_exempt',
      threadStatus: 'open',
      suppressNotify: false,
      suppressAutoDraft: true,
    });

    const resentOtpExistingThread = classifyInboundEmail(
      makeInput({
        fromEmail: 'no-reply@substack.com',
        siteDomain: 'loop.example.com',
        subject: '登录验证码',
        bodyText: '您的验证码：654321，请在 5 分钟内输入完成验证。',
        isExistingActiveThread: true,
        headers: {
          'list-unsubscribe': '<https://email.mg1.substack.com/unsubscribe>',
          'auto-submitted': 'auto-generated',
          precedence: 'bulk',
        },
      }),
    );
    expect(resentOtpExistingThread).toMatchObject({
      classification: 'support',
      reason: 'transactional_verification_exempt',
      threadStatus: 'open',
      suppressNotify: false,
      suppressAutoDraft: true,
    });
    expect(resentOtpExistingThread.signals).toContain('existing_active_thread');
    expect(resentOtpExistingThread.signals).toContain('transactional_verification_exempt');
  });

  it('keeps phishing, brand impersonation, auth failures, bounces, and OOO loops blocked', () => {
    const phishing = classifyInboundEmail(
      makeInput({
        fromEmail: 'security@fake-billing.test',
        fromName: 'Stripe Security',
        subject: 'Action required: your Stripe account is suspended',
        bodyText: 'Verify your account immediately at https://stripe-billing-check.evil/login',
        headers: { 'list-unsubscribe': '<https://fake-billing.test/unsub>' },
      }),
    );
    expect(phishing).toMatchObject({
      classification: 'phishing',
      threadStatus: 'spam',
      suppressNotify: true,
      suppressAutoDraft: true,
    });

    const dmarcFailOtp = classifyInboundEmail(
      makeInput({
        fromEmail: 'no-reply@substack.com',
        subject: '974156 is your Substack verification code',
        bodyText: 'Enter this verification code to sign in: 974156',
        trustedAuthResults: 'mx.cloudflare.net; dmarc=fail header.from=substack.com',
        headers: { 'list-unsubscribe': '<https://substack.com/unsub>' },
      }),
    );
    expect(dmarcFailOtp).toMatchObject({
      classification: 'marketing',
      threadStatus: 'closed',
      suppressNotify: true,
      suppressAutoDraft: true,
    });

    const spfFailDriftOtp = classifyInboundEmail(
      makeInput({
        fromEmail: 'no-reply@substack.com',
        subject: '974156 is your Substack verification code',
        bodyText: 'Enter this verification code to sign in: 974156',
        trustedAuthResults: 'mx.cloudflare.net; spf=fail smtp.mailfrom=evil.example',
        headers: {
          'return-path': '<bounce@evil.example>',
          'list-unsubscribe': '<https://substack.com/unsub>',
        },
      }),
    );
    expect(spfFailDriftOtp).toMatchObject({
      classification: 'marketing',
      threadStatus: 'closed',
      suppressNotify: true,
      suppressAutoDraft: true,
    });

    const bounce = classifyInboundEmail(
      makeInput({
        fromEmail: 'mailer-daemon@substack.com',
        subject: 'Undeliverable: 974156 is your Substack verification code',
        bodyText: 'Your verification code 974156 could not be delivered.',
      }),
    );
    expect(bounce).toMatchObject({
      classification: 'auto_reply',
      reason: 'auto_responder',
      threadStatus: 'closed',
      suppressNotify: true,
      suppressAutoDraft: true,
    });

    const ooo = classifyInboundEmail(
      makeInput({
        fromEmail: 'auto-reply@example.com',
        subject: 'Automatic Reply: verify your email',
        bodyText: 'I am out of office. Please verify your email at https://example.com/verify/123',
        headers: { 'auto-submitted': 'auto-replied' },
      }),
    );
    expect(ooo).toMatchObject({
      classification: 'auto_reply',
      reason: 'auto_responder',
      threadStatus: 'closed',
      suppressNotify: true,
      suppressAutoDraft: true,
    });
  });

  it('rejects marketing digests, promo codes, product announcements, bare /login CTAs, and long newsletters', () => {
    const cases: Array<{ name: string; input: Partial<ClassifyInboundEmailInput> }> = [
      {
        name: 'weekly digest with 50% off',
        input: {
          fromEmail: 'news@saas.example',
          subject: 'Weekly digest: verify your account for 50% off',
          bodyText: 'Use code 123456 to verify your account and save 50% off this week.',
          headers: { 'list-unsubscribe': '<https://saas.example/unsub>' },
        },
      },
      {
        name: 'promo code masquerading as code',
        input: {
          fromEmail: 'promo@shop.example',
          subject: 'Special offer: your promo code is 123456',
          bodyText: 'Confirm your email at https://shop.example/verify with promo code 123456.',
          headers: { 'list-unsubscribe': '<https://shop.example/unsub>' },
        },
      },
      {
        name: 'product announcement for 2FA',
        input: {
          fromEmail: 'updates@tool.example',
          subject: 'Introducing 2FA and passcodes for your team!',
          bodyText:
            'Read our blog post to learn how our new 2FA works: https://tool.example/blog/2fa',
          headers: { 'list-unsubscribe': '<https://tool.example/unsub>' },
        },
      },
      {
        name: 'short promo with bare /login URL',
        input: {
          fromEmail: 'hello@saas.example',
          subject: 'New dashboard features are live',
          bodyText: 'Sign in today to check them out: https://saas.example/login',
          headers: { 'list-unsubscribe': '<https://saas.example/unsub>' },
        },
      },
      {
        name: 'long newsletter > 4000 chars with footer sign in link',
        input: {
          fromEmail: 'digest@substack.com',
          subject: 'Long essay edition',
          bodyText: `${'Paragraph text about technology and startups. '.repeat(95)}\nSign in to comment: https://substack.com/account/login?token=abc`,
          headers: { 'list-unsubscribe': '<https://substack.com/unsub>' },
        },
      },
    ];

    for (const testCase of cases) {
      const verdict = classifyInboundEmail(makeInput(testCase.input));
      expect(verdict, testCase.name).toMatchObject({
        classification: 'marketing',
        threadStatus: 'closed',
        suppressNotify: true,
        suppressAutoDraft: true,
      });
    }
  });
});
