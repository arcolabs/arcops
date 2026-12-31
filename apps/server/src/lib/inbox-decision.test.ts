import { describe, expect, it } from 'bun:test';

import {
  buildCommunityGroupModerationInput,
  buildDecisionInput,
  buildTelegramGroupModerationInput,
  evaluateCommunityGroupModeration,
  evaluateInboxDecision,
  evaluateTelegramGroupModeration,
  extractSubstantiveBodyText,
  getSensitiveInboundSkipReason,
  parseDecisionResponse,
  parseTelegramGroupModerationResponse,
  resolveDecisionAction,
  scrubDecisionText,
  scrubInlineEmails,
  TG_GROUP_MODERATION_QUESTIONS,
  type DecisionEvaluationResult,
} from './inbox-decision';
import {
  DEFAULT_INBOX_DECISION_POLICY,
  mergeInboxDecisionPolicy,
  readInboxDecisionPolicy,
} from './inbox-decision-policy';
import { validateSiteAgentPolicyPatch } from './site-agent-policy';

describe('inbox-decision-policy', () => {
  it('defaults to off and score-only safe rollout', () => {
    expect(readInboxDecisionPolicy(null)).toEqual(DEFAULT_INBOX_DECISION_POLICY);
    expect(readInboxDecisionPolicy({ inboxBlocklist: ['@spam.test'] })).toEqual({
      profile: 'off',
      autoSuppressNoise: false,
      suppressNoiseThreshold: 0.92,
      urgentSeverityThreshold: 2.2,
      allowApiKeyDirectSend: false,
    });
  });

  it('clamps numeric thresholds safely', () => {
    const merged = mergeInboxDecisionPolicy(DEFAULT_INBOX_DECISION_POLICY, {
      profile: 'saas_support',
      autoSuppressNoise: true,
      suppressNoiseThreshold: 0.2,
      urgentSeverityThreshold: 9.0,
    });
    expect(merged).toEqual({
      profile: 'saas_support',
      autoSuppressNoise: true,
      suppressNoiseThreshold: 0.8,
      urgentSeverityThreshold: 2.9,
      allowApiKeyDirectSend: false,
    });

    const optIn = mergeInboxDecisionPolicy(merged, { allowApiKeyDirectSend: true });
    expect(optIn.allowApiKeyDirectSend).toBe(true);
    expect(readInboxDecisionPolicy({ inboxDecision: { allowApiKeyDirectSend: true } })).toEqual({
      ...DEFAULT_INBOX_DECISION_POLICY,
      allowApiKeyDirectSend: true,
    });
    expect(readInboxDecisionPolicy({ inboxDecision: { allowApiKeyDirectSend: 'true' } })).toEqual(
      DEFAULT_INBOX_DECISION_POLICY,
    );
  });

  it('rejects malformed site agent policy JSON objects and non-boolean opt-out values', () => {
    expect(validateSiteAgentPolicyPatch({})).toEqual({ ok: true });
    expect(
      validateSiteAgentPolicyPatch({
        enabledWorkflowsJson: null,
        rateLimitsJson: null,
      }),
    ).toEqual({ ok: true });
    expect(
      validateSiteAgentPolicyPatch({
        enabledWorkflowsJson: { cloudTriage: false, seo_audit: true },
        rateLimitsJson: { disableCloudTriage: true, dailyLimit: 10 },
      }),
    ).toEqual({ ok: true });

    for (const bad of [
      { enabledWorkflowsJson: [] as unknown as Record<string, unknown> },
      { enabledWorkflowsJson: 'off' as unknown as Record<string, unknown> },
      { enabledWorkflowsJson: 123 as unknown as Record<string, unknown> },
      { enabledWorkflowsJson: { cloudTriage: 'false' } },
      { enabledWorkflowsJson: { inbox_triage: null } },
      { rateLimitsJson: [] as unknown as Record<string, unknown> },
      { rateLimitsJson: false as unknown as Record<string, unknown> },
      { rateLimitsJson: { disableCloudTriage: 1 } },
      { rateLimitsJson: { inboxDecision: [] } },
      { rateLimitsJson: { inboxDecision: { allowApiKeyDirectSend: 'yes' } } },
      { rateLimitsJson: { inboxBlocklist: 'spam@example.com' } },
    ]) {
      expect(validateSiteAgentPolicyPatch(bad).ok).toBe(false);
    }
  });
});

describe('inbox-decision sanitization & guards', () => {
  it('scrubs inline emails, bearer tokens, API keys, JWTs, query secrets, and filenames', () => {
    expect(scrubInlineEmails('Reach me at alice.smith@acme.com or bob@gmail.com')).toBe(
      'Reach me at [redacted]@acme.com or [redacted]@gmail.com',
    );
    const scrubbed = scrubDecisionText(
      'Header Bearer abcdefghijkl1234 key sk_live_1234567890abcdef ' +
        'url https://example.com/reset?token=supersecretvalue123&secretAccessKey=urlSecretAccess999 ' +
        'jwt eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abcdefghijkl ' +
        'api_key=my_raw_secret ' +
        '{"secretAccessKey":"opaqueSecret123456","secretKey":"opaqueKey123","secret_key":"opaqueKey456","accessKey":"AKIA1234567890","accessKeyId":"AKIA0987654321","aws_secret_access_key":"opaqueAws123"} ' +
        'Secret Key: opaqueSpaceKey123 ' +
        'GITHUB_TOKEN=opaqueCredential123456 MY_SECRET=opaqueMySecret999 ts_abcdefghijklmnopqrstuvwxyz12345678',
    );
    expect(scrubbed).not.toContain('abcdefghijkl1234');
    expect(scrubbed).not.toContain('sk_live_1234567890abcdef');
    expect(scrubbed).not.toContain('supersecretvalue123');
    expect(scrubbed).not.toContain('urlSecretAccess999');
    expect(scrubbed).not.toContain('eyJhbGciOiJIUzI1NiJ9');
    expect(scrubbed).not.toContain('my_raw_secret');
    expect(scrubbed).not.toContain('opaqueSecret123456');
    expect(scrubbed).not.toContain('opaqueKey123');
    expect(scrubbed).not.toContain('opaqueKey456');
    expect(scrubbed).not.toContain('AKIA1234567890');
    expect(scrubbed).not.toContain('AKIA0987654321');
    expect(scrubbed).not.toContain('opaqueAws123');
    expect(scrubbed).not.toContain('opaqueSpaceKey123');
    expect(scrubbed).not.toContain('opaqueCredential123456');
    expect(scrubbed).not.toContain('opaqueMySecret999');
    expect(scrubbed).not.toContain('ts_abcdefghijklmnopqrstuvwxyz12345678');

    const scrubbedUrl = scrubDecisionText(
      'Continue here: https://vendor.example/login/AbCdEfGhJkLmNpQrStUvWxYz',
    );
    expect(scrubbedUrl).not.toContain('AbCdEfGhJkLmNpQrStUvWxYz');
    expect(scrubbedUrl).toContain('https://vendor.example/[redacted-auth-url]');

    const scrubbedProse = scrubDecisionText(
      'My password is ExamplePass987! and my API key is opaqueKey98765. ' +
        'Password is PrefixlessPass123! Your password is YourPass456! ' +
        'My password is: ColonPass789! My password is Reset-Example987! ' +
        'My password is Reset!Example987. ' +
        'My password is Ab,Example987! ' +
        'Check redis://:Example987!@192.0.2.10:6379/0 and ' +
        'https://demo:Example987!@192.0.2.10/dashboard and ' +
        'https://acct:p%40ss999@app.example.com/settings ' +
        'My account PIN: 483729. 我的密码是 CjkPass321!，请帮我检查。 ' +
        '我的密码是Ab,Example987!，请帮我检查账号问题。 ' +
        '密碼：TradPass654！',
    );
    expect(scrubbedProse).not.toContain('ExamplePass987!');
    expect(scrubbedProse).not.toContain('opaqueKey98765');
    expect(scrubbedProse).not.toContain('PrefixlessPass123!');
    expect(scrubbedProse).not.toContain('YourPass456!');
    expect(scrubbedProse).not.toContain('ColonPass789!');
    expect(scrubbedProse).not.toContain('Reset-Example987!');
    expect(scrubbedProse).not.toContain('Reset!Example987');
    expect(scrubbedProse).not.toContain('Ab,Example987!');
    expect(scrubbedProse).not.toContain('redis://:Example987!');
    expect(scrubbedProse).not.toContain('demo:Example987!');
    expect(scrubbedProse).not.toContain('acct:p%40ss999');
    expect(scrubbedProse).not.toContain('p%40ss999');
    expect(scrubbedProse).not.toContain('483729');
    expect(scrubbedProse).not.toContain('CjkPass321!');
    expect(scrubbedProse).not.toContain('Ab,Example987!');
    expect(scrubbedProse).not.toContain('TradPass654');

    const input = buildDecisionInput({
      profile: 'saas_support',
      siteName: 'ExampleApp',
      siteDomain: 'partner.example.com',
      senderDomain: 'customer.com',
      recipientCount: 1,
      attachments: [{ filename: 'debug-sk_live_1234567890.txt', content_type: 'text/plain' }],
      subject: 'Failed with Bearer secret_token_999',
      bodyText: 'Contact dev@customer.com with api_key=raw_key_here',
    });
    expect(input).not.toContain('sk_live_1234567890');
    expect(input).not.toContain('secret_token_999');
    expect(input).not.toContain('raw_key_here');
    expect(input).toContain('[redacted]@customer.com');
  });

  it('skips protected senders, private keys, auth/OTP, and credential payloads fail-closed', () => {
    expect(
      getSensitiveInboundSkipReason({
        subject: 'Hello',
        bodyText: 'Regular question',
        isProtectedSender: true,
      }),
    ).toBe('protected_sender');
    expect(
      getSensitiveInboundSkipReason({
        subject: 'Your verification code',
        bodyText: 'Use 123456 to sign in',
        isProtectedSender: false,
      }),
    ).toBe('sensitive_auth_message');
    for (const authSample of [
      { subject: 'Your login code', bodyText: 'Use 123456 to log in' },
      { subject: 'Log-in code', bodyText: 'Enter 654321' },
      { subject: 'Recovery code', bodyText: 'Save this recovery code: abcd-efgh' },
      { subject: 'Backup code', bodyText: 'Your backup code is 998877' },
      { subject: 'Your passcode', bodyText: 'Use passcode 445566' },
      { subject: 'Sign-in link', bodyText: 'Open your sign-in link to continue' },
      { subject: 'Temporary password', bodyText: 'Here is your temporary password' },
      { subject: 'Your code is 123456', bodyText: 'Enter this code to sign in to your account.' },
      {
        subject: 'Your Acme code is 123456',
        bodyText: 'This code expires in 10 minutes. Do not share it.',
      },
      { subject: 'Sign in to Acme', bodyText: '123456\nExpires in 10 minutes.' },
      { subject: 'Sign in to Acme', bodyText: '2026\nExpires in 10 minutes.' },
      { subject: '2026', bodyText: 'Sign in to Acme' },
      { subject: 'Sign in to Acme: 2026', bodyText: 'Use this to continue.' },
      {
        subject: 'Sign in to Acme',
        bodyText: 'Continue here: https://vendor.example/login/AbCdEfGhJkLmNpQrStUvWxYz',
      },
      { subject: 'Account recovery', bodyText: 'https://vendor.example/r/9f8e7d6c5b4a3210' },
      { subject: '123456', bodyText: 'Sign in to your account' },
      { subject: 'Verify your login', bodyText: '123-456' },
      { subject: 'Account access', bodyText: '654321 is your code to log in.' },
      { subject: '安全通知', bodyText: '您的验证码是 839201，请在 10 分钟内输入。' },
      {
        subject: 'Create your account on Substack',
        bodyText:
          'Click the button below to create your account on Substack: https://email.mg1.substack.com/c/eJx123456',
      },
    ]) {
      expect(
        getSensitiveInboundSkipReason({
          ...authSample,
          isProtectedSender: false,
        }),
      ).toBe('sensitive_auth_message');
    }
    expect(
      getSensitiveInboundSkipReason({
        subject: 'Invoice question',
        bodyText: 'In 2026 I tried to verify my invoice #12345 and need help.',
        isProtectedSender: false,
      }),
    ).toBeNull();
    expect(
      getSensitiveInboundSkipReason({
        subject: 'Quote for 1000 PETG brackets',
        bodyText: 'Our budget quote is valid for 30 days for 1000 units.',
        isProtectedSender: false,
      }),
    ).toBeNull();
    expect(
      getSensitiveInboundSkipReason({
        subject: 'Key file',
        bodyText: '-----BEGIN RSA PRIVATE KEY-----\nabc\n-----END RSA PRIVATE KEY-----',
        isProtectedSender: false,
      }),
    ).toBe('contains_private_key');
    for (const sample of [
      { bodyText: 'Debug: {"api_key":"customerSecret123456"}' },
      { bodyText: 'Debug: {"secretAccessKey":"opaqueSecret123456"}' },
      { bodyText: 'Debug: {"secretKey":"opaqueKey123"}' },
      { bodyText: 'Debug: {"secret_key":"opaqueKey456"}' },
      { bodyText: 'Debug: {"accessKey":"AKIA1234567890"}' },
      { bodyText: 'Debug: {"accessKeyId":"AKIA0987654321"}' },
      { bodyText: 'Debug: {"aws_secret_access_key":"opaqueAws123"}' },
      { bodyText: 'Secret Key: opaqueSpaceKey123' },
      { bodyText: 'GITHUB_TOKEN=opaqueCredential123456' },
      { bodyText: 'MY_SECRET=opaqueMySecret999' },
      { bodyText: 'My password is ExamplePass987! and I cannot access my dashboard.' },
      { bodyText: 'My password is Reset-Example987! Please help me access my dashboard.' },
      { bodyText: 'My password is Reset!Example987. Please help me access my dashboard.' },
      { bodyText: 'My password is Ab,Example987! Please help me access my dashboard.' },
      { bodyText: 'Please check redis://:Example987!@192.0.2.10:6379/0 for the issue.' },
      { bodyText: 'Please check https://demo:Example987!@192.0.2.10/dashboard for the issue.' },
      { bodyText: 'Open https://acct:p%40ss999@app.example.com/panel to inspect.' },
      { bodyText: 'My password is: ExamplePass987! Please help me access the dashboard.' },
      { bodyText: 'My password is = ExamplePass987! Please help me access the dashboard.' },
      { bodyText: 'Password is ExamplePass987! Please help me access the dashboard.' },
      { bodyText: 'Your password is ExamplePass987! Please update it.' },
      { bodyText: 'My account PIN: 483729. Please help me access the dashboard.' },
      { bodyText: 'PIN=483729' },
      { bodyText: 'Debug: {"pin":"483729"}' },
      { bodyText: '我的密码是 ExamplePass987!，请帮我检查账号问题。' },
      { bodyText: '我的密码是Ab,Example987!，请帮我检查账号问题。' },
      { bodyText: '我的密码为：ExamplePass987!' },
      { bodyText: '密碼是ExamplePass987！請幫我檢查' },
      { bodyText: 'My API key is opaqueKey98765' },
      { bodyText: 'API key is opaqueKey98765 for debugging.' },
      { bodyText: 'Here is my API key for debugging' },
      { bodyText: 'Arcops token ts_abcdefghijklmnopqrstuvwxyz12345678' },
      { bodyText: 'Config: {"token":"opaque_999"}' },
      { bodyText: 'Header X-API-Key: raw_12345' },
      { bodyText: 'Authorization: Bearer abc12345678' },
      { bodyText: 'My key is sk_live_1234567890abcdef' },
      {
        bodyText: 'See attached file',
        attachments: [{ filename: 'dump-sk_live_1234567890.json' }],
      },
    ]) {
      expect(
        getSensitiveInboundSkipReason({
          subject: 'Debug help',
          isProtectedSender: false,
          ...sample,
        }),
      ).toBe('sensitive_credential_content');
    }
    expect(
      getSensitiveInboundSkipReason({
        subject: 'Your Acme code is 483729',
        bodyText: 'Enter this code to continue.',
        isProtectedSender: false,
      }),
    ).toBe('sensitive_auth_message');
    expect(
      getSensitiveInboundSkipReason({
        subject: 'Invoice #12345',
        bodyText:
          'Please review the quote for 500 PETG brackets. Payment reference code is 998877.',
        isProtectedSender: false,
      }),
    ).toBeNull();
    expect(
      getSensitiveInboundSkipReason({
        subject: 'Your Acme code is 483729',
        bodyText: 'Enter this code to finish signing in.',
        isProtectedSender: false,
      }),
    ).toBe('sensitive_auth_message');
    expect(
      getSensitiveInboundSkipReason({
        subject: '[npm] Granular access token created',
        bodyText: 'A new granular access token was created for your package.',
        isProtectedSender: false,
      }),
    ).toBeNull();
    expect(
      getSensitiveInboundSkipReason({
        subject: 'Key error',
        bodyText: 'My API key is invalid and my password is not working.',
        isProtectedSender: false,
      }),
    ).toBeNull();
    expect(
      getSensitiveInboundSkipReason({
        subject: '账号问题',
        bodyText: '我的密码是不是过期了？一直登录不上。',
        isProtectedSender: false,
      }),
    ).toBeNull();
    expect(
      getSensitiveInboundSkipReason({
        subject: 'Quote request for 500 PETG brackets',
        bodyText: 'Need 500 PETG brackets printed next week.',
        isProtectedSender: false,
      }),
    ).toBeNull();
  });

  it('extracts HTML-only bodies and marks empty/subject-echo bodies non-substantive', () => {
    const htmlOnly = extractSubstantiveBodyText({
      subject: 'Question',
      bodyText: null,
      bodyHtml:
        '<style>.x{color:red}</style><script>alert(1)</script><p>We need 500 PETG brackets for our production line.&nbsp;Please quote.</p>',
      snippet: 'Question',
    });
    expect(htmlOnly.hasSubstantiveBody).toBe(true);
    expect(htmlOnly.text).toContain('We need 500 PETG brackets');
    expect(htmlOnly.text).not.toContain('alert(1)');
    expect(htmlOnly.text).not.toContain('color:red');

    const emptyEcho = extractSubstantiveBodyText({
      subject: 'Quick question',
      bodyText: '',
      bodyHtml: null,
      snippet: 'Quick question',
    });
    expect(emptyEcho.hasSubstantiveBody).toBe(false);
  });

  it('rejects malformed or incomplete decision responses strictly', () => {
    expect(() =>
      parseDecisionResponse({
        profile: 'saas_support',
        recipientCount: 1,
        attachmentsCount: 0,
        latencyMs: 120,
        body: {
          answers: {
            // Missing intent
            severity: { type: 'score', score: 0.1, confidence: 0.9 },
            is_high_value_or_enterprise: { type: 'noul', noul: 0.01 },
            is_payment_or_dispute_risk: { type: 'noul', noul: 0.01 },
            should_suppress_auto_triage: { type: 'noul', noul: 0.98 },
          },
        },
      }),
    ).toThrow('decision_api_invalid_body');

    expect(() =>
      parseDecisionResponse({
        profile: 'saas_support',
        recipientCount: 1,
        attachmentsCount: 0,
        latencyMs: 120,
        body: {
          answers: {
            intent: { type: 'choice', choice: 'made_up_intent', confidence: 0.99 },
            severity: { type: 'score', score: 0.1, confidence: 0.9 },
            is_high_value_or_enterprise: { type: 'noul', noul: 0.01 },
            is_payment_or_dispute_risk: { type: 'noul', noul: 0.01 },
            should_suppress_auto_triage: { type: 'noul', noul: 0.98 },
          },
        },
      }),
    ).toThrow('decision_api_invalid_body');
  });

  it('builds deterministic mass_recipient_count signal for lead_gen', () => {
    const parsed = parseDecisionResponse({
      profile: 'lead_gen',
      recipientCount: 58,
      attachmentsCount: 2,
      latencyMs: 612.4,
      body: {
        answers: {
          intent: { type: 'choice', choice: 'buyer_rfq', confidence: 0.95 },
          lead_quality: { type: 'score', score: 3.45, confidence: 0.78 },
          is_b2b_or_repeat: { type: 'noul', noul: 0.93 },
          has_actionable_spec: { type: 'noul', noul: 0.88 },
          is_rush: { type: 'noul', noul: 0.1 },
          missing_files_or_cad: { type: 'noul', noul: 0.12 },
          missing_quantity_or_material: { type: 'noul', noul: 0.08 },
        },
        usage: { total_input_tokens: 410, total_output_tokens: 0 },
      },
    });
    expect(parsed.qualityScore).toBe(3.45);
    expect(parsed.suppressProbability).toBe(0);
    expect(parsed.signals.mass_recipient_count).toBe(58);
    expect(parsed.signals.is_mass_blast).toBe(true);
    expect(parsed.signals.attachment_count).toBe(2);
    expect(parsed.inputTokens).toBe(410);
    expect(parsed.latencyMs).toBe(612);
  });

  it('requires explicit noise allowlist, substantive body, latest inbound, and confidence', () => {
    const policy = {
      profile: 'saas_support' as const,
      autoSuppressNoise: true,
      suppressNoiseThreshold: 0.92,
      urgentSeverityThreshold: 2.2,
      allowApiKeyDirectSend: false,
    };

    const baseNoise: DecisionEvaluationResult = {
      model: 'gemini-decision-2',
      rubricVersion: 'v1',
      profile: 'saas_support',
      intent: 'cold_sales_pitch',
      intentConfidence: 0.95,
      qualityScore: null,
      severityScore: 0.15,
      scoreConfidence: 0.82,
      suppressProbability: 0.97,
      signals: {},
      inputTokens: 100,
      latencyMs: 200,
    };

    expect(
      resolveDecisionAction({
        policy,
        evaluation: baseNoise,
        isKnownCustomer: false,
        isProtectedSender: false,
        hasHumanOutboundReply: false,
        hasSubstantiveBody: true,
        isLatestInbound: true,
      }),
    ).toEqual({
      actionTaken: 'suppressed_noise',
      retireStatus: 'closed',
      retireClassification: 'marketing',
    });

    // Security alert, unknown intent, low scoreConfidence, empty body, stale inbound, or guards -> never suppress
    const blockedCases = [
      { evaluation: { ...baseNoise, intent: 'security_or_infra_alert' } },
      { evaluation: { ...baseNoise, intent: 'unknown' } },
      { evaluation: { ...baseNoise, scoreConfidence: 0.34 } },
      { evaluation: { ...baseNoise, severityScore: 1.5 } },
      { isKnownCustomer: true },
      { isProtectedSender: true },
      { isExistingActiveThread: true },
      { hasUnsentDraft: true },
      { hasHumanOutboundReply: true },
      { hasSubstantiveBody: false },
      { isLatestInbound: false },
    ];
    for (const c of blockedCases) {
      expect(
        resolveDecisionAction({
          policy,
          evaluation: baseNoise,
          isKnownCustomer: false,
          isProtectedSender: false,
          hasHumanOutboundReply: false,
          hasSubstantiveBody: true,
          isLatestInbound: true,
          ...c,
        }).actionTaken,
      ).not.toBe('suppressed_noise');
    }

    // Disabled or mismatched profile must never suppress or flag urgent
    for (const badPolicy of [
      { ...policy, profile: 'off' as const },
      { ...policy, profile: 'lead_gen' as const },
    ]) {
      expect(
        resolveDecisionAction({
          policy: badPolicy,
          evaluation: baseNoise,
          isKnownCustomer: false,
          isProtectedSender: false,
          hasHumanOutboundReply: false,
          hasSubstantiveBody: true,
          isLatestInbound: true,
        }),
      ).toEqual({
        actionTaken: 'none',
        retireStatus: null,
        retireClassification: null,
      });
    }

    // Preserve full model precision when checking thresholds (no rounding up)
    const borderlineSaas = parseDecisionResponse({
      profile: 'saas_support',
      recipientCount: 1,
      attachmentsCount: 0,
      latencyMs: 120,
      body: {
        answers: {
          intent: { type: 'choice', choice: 'cold_sales_pitch', confidence: 0.9196 },
          severity: { type: 'score', score: 0.1, confidence: 0.9 },
          is_high_value_or_enterprise: { type: 'noul', noul: 0.01 },
          is_payment_or_dispute_risk: { type: 'noul', noul: 0.01 },
          should_suppress_auto_triage: { type: 'noul', noul: 0.9196 },
        },
      },
    });
    expect(borderlineSaas.suppressProbability).toBe(0.9196);
    expect(
      resolveDecisionAction({
        policy,
        evaluation: borderlineSaas,
        isKnownCustomer: false,
        isProtectedSender: false,
        hasHumanOutboundReply: false,
      }).actionTaken,
    ).toBe('scored_only');

    const borderlineConf = parseDecisionResponse({
      profile: 'saas_support',
      recipientCount: 1,
      attachmentsCount: 0,
      latencyMs: 120,
      body: {
        answers: {
          intent: { type: 'choice', choice: 'cold_sales_pitch', confidence: 0.95 },
          severity: { type: 'score', score: 0.1, confidence: 0.4496 },
          is_high_value_or_enterprise: { type: 'noul', noul: 0.01 },
          is_payment_or_dispute_risk: { type: 'noul', noul: 0.01 },
          should_suppress_auto_triage: { type: 'noul', noul: 0.97 },
        },
      },
    });
    expect(borderlineConf.scoreConfidence).toBe(0.4496);
    expect(
      resolveDecisionAction({
        policy,
        evaluation: borderlineConf,
        isKnownCustomer: false,
        isProtectedSender: false,
        hasHumanOutboundReply: false,
      }).actionTaken,
    ).toBe('scored_only');

    const borderlineUrgent = parseDecisionResponse({
      profile: 'saas_support',
      recipientCount: 1,
      attachmentsCount: 0,
      latencyMs: 120,
      body: {
        answers: {
          intent: { type: 'choice', choice: 'customer_support', confidence: 0.95 },
          severity: { type: 'score', score: 2.1996, confidence: 0.9 },
          is_high_value_or_enterprise: { type: 'noul', noul: 0.1 },
          is_payment_or_dispute_risk: { type: 'noul', noul: 0.1 },
          should_suppress_auto_triage: { type: 'noul', noul: 0.01 },
        },
      },
    });
    expect(borderlineUrgent.severityScore).toBe(2.1996);
    expect(
      resolveDecisionAction({
        policy,
        evaluation: borderlineUrgent,
        isKnownCustomer: false,
        isProtectedSender: false,
        hasHumanOutboundReply: false,
      }).actionTaken,
    ).toBe('scored_only');

    const borderlineLeadGen = parseDecisionResponse({
      profile: 'lead_gen',
      recipientCount: 1,
      attachmentsCount: 0,
      latencyMs: 120,
      body: {
        answers: {
          intent: { type: 'choice', choice: 'spam_or_marketing', confidence: 0.9196 },
          lead_quality: { type: 'score', score: 0.1, confidence: 0.9 },
          is_b2b_or_repeat: { type: 'noul', noul: 0.01 },
          has_actionable_spec: { type: 'noul', noul: 0.01 },
          is_rush: { type: 'noul', noul: 0.01 },
          missing_files_or_cad: { type: 'noul', noul: 0.9 },
          missing_quantity_or_material: { type: 'noul', noul: 0.9 },
        },
      },
    });
    expect(borderlineLeadGen.suppressProbability).toBe(0.9196);
    expect(
      resolveDecisionAction({
        policy: { ...policy, profile: 'lead_gen' },
        evaluation: borderlineLeadGen,
        isKnownCustomer: false,
        isProtectedSender: false,
        hasHumanOutboundReply: false,
      }).actionTaken,
    ).toBe('scored_only');
  });

  it('evaluates via injectable fetch, redacts JSON credentials in serialized body, and fails cleanly on HTTP error', async () => {
    let serializedBody = '';
    const okFetch = (async (_url: string | URL | Request, init?: RequestInit) => {
      serializedBody = String(init?.body ?? '');
      return new Response(
        JSON.stringify({
          answers: {
            intent: { type: 'choice', choice: 'cold_sales_pitch', confidence: 0.93 },
            severity: { type: 'score', score: 0.2, confidence: 0.8 },
            is_high_value_or_enterprise: { type: 'noul', noul: 0.05 },
            is_payment_or_dispute_risk: { type: 'noul', noul: 0.01 },
            should_suppress_auto_triage: { type: 'noul', noul: 0.96 },
          },
          usage: { total_input_tokens: 300, total_output_tokens: 0 },
        }),
        { status: 200 },
      );
    }) as unknown as typeof fetch;

    const evalRes = await evaluateInboxDecision(
      {
        profile: 'saas_support',
        siteName: 'ExampleApp',
        siteDomain: 'partner.example.com',
        senderDomain: 'martllm.com',
        recipientCount: 1,
        subject: 'Debug config {"api_key":"customerSecret123456"}',
        bodyText:
          'Config: {"api_key":"customerSecret123456","client_secret":"topSecretClientVal",' +
          '"secretAccessKey":"opaqueSecret123456","secretKey":"opaqueKey123",' +
          '"secret_key":"opaqueKey456","accessKey":"AKIA1234567890",' +
          '"accessKeyId":"AKIA0987654321","aws_secret_access_key":"opaqueAws123"} ' +
          'Secret Key: opaqueSpaceKey123 ' +
          'GITHUB_TOKEN=opaqueCredential123456 MY_SECRET=opaqueMySecret999 ' +
          'ts_abcdefghijklmnopqrstuvwxyz12345678 ' +
          "X-API-Key: 'rawHeaderKey999' Basic dXNlcjpwYXNzMTIzNDU=",
      },
      { apiKey: 'test-key', fetchImpl: okFetch },
    );
    expect(serializedBody).not.toContain('customerSecret123456');
    expect(serializedBody).not.toContain('topSecretClientVal');
    expect(serializedBody).not.toContain('opaqueSecret123456');
    expect(serializedBody).not.toContain('opaqueKey123');
    expect(serializedBody).not.toContain('opaqueKey456');
    expect(serializedBody).not.toContain('AKIA1234567890');
    expect(serializedBody).not.toContain('AKIA0987654321');
    expect(serializedBody).not.toContain('opaqueAws123');
    expect(serializedBody).not.toContain('opaqueSpaceKey123');
    expect(serializedBody).not.toContain('opaqueCredential123456');
    expect(serializedBody).not.toContain('opaqueMySecret999');
    expect(serializedBody).not.toContain('ts_abcdefghijklmnopqrstuvwxyz12345678');
    expect(serializedBody).not.toContain('rawHeaderKey999');
    expect(serializedBody).not.toContain('dXNlcjpwYXNzMTIzNDU=');
    expect(evalRes.intent).toBe('cold_sales_pitch');
    expect(evalRes.suppressProbability).toBe(0.96);

    const errFetch = (async () => new Response('boom', { status: 503 })) as unknown as typeof fetch;
    await expect(
      evaluateInboxDecision(
        {
          profile: 'saas_support',
          siteName: 'ExampleApp',
          siteDomain: 'partner.example.com',
          senderDomain: 'martllm.com',
          recipientCount: 1,
          subject: 'hi',
          bodyText: 'hi',
        },
        { apiKey: 'test-key', fetchImpl: errFetch },
      ),
    ).rejects.toThrow('decision_api_http_503');
  });
});

describe('telegram public-group moderation Decision 2 rubric', () => {
  it('defines closed-set questions and scrubs secrets/emails from prompt input', () => {
    expect(Object.keys(TG_GROUP_MODERATION_QUESTIONS).sort()).toEqual([
      'intent',
      'is_competitor_or_spam_pitch',
      'moderation_risk',
    ]);
    const prompt = buildTelegramGroupModerationInput({
      siteName: 'ExampleApp',
      siteDomain: 'partner.example.com',
      tgUsername: '@poacher',
      recentMessages: ['hi everyone', 'reach me at spam@rival.io with sk_live_1234567890abcdef'],
      quotedExcerpt: 'Does ExampleApp have discounts?',
      currentMessage: 'DM me for 50% cheaper API relay!',
    });
    expect(prompt).toContain('Channel: telegram_public_group');
    expect(prompt).toContain('Sender: @poacher');
    expect(prompt).toContain('Quoted parent message: Does ExampleApp have discounts?');
    expect(prompt).not.toContain('sk_live_1234567890abcdef');
    expect(prompt).toContain('[redacted]@rival.io');
  });

  it('parses valid moderation responses, rejects invalid intents, and evaluates via fetch', async () => {
    const parsed = parseTelegramGroupModerationResponse({
      latencyMs: 145.6,
      body: {
        answers: {
          intent: { type: 'choice', choice: 'competitor_poaching', confidence: 0.97 },
          moderation_risk: { type: 'score', score: 2.8, confidence: 0.91 },
          is_competitor_or_spam_pitch: { type: 'noul', noul: 0.96 },
        },
        usage: { total_input_tokens: 210, total_output_tokens: 0 },
      },
    });
    expect(parsed.intent).toBe('competitor_poaching');
    expect(parsed.moderationRisk).toBe(2.8);
    expect(parsed.isCompetitorOrSpamPitch).toBe(0.96);
    expect(parsed.latencyMs).toBe(146);

    expect(() =>
      parseTelegramGroupModerationResponse({
        latencyMs: 100,
        body: {
          answers: {
            intent: { type: 'choice', choice: 'bogus_intent', confidence: 0.9 },
            moderation_risk: { type: 'score', score: 2, confidence: 0.9 },
            is_competitor_or_spam_pitch: { type: 'noul', noul: 0.9 },
          },
        },
      }),
    ).toThrow('decision_api_invalid_body');

    const okFetch = (async () =>
      new Response(
        JSON.stringify({
          answers: {
            intent: { type: 'choice', choice: 'genuine_user_support', confidence: 0.94 },
            moderation_risk: { type: 'score', score: 0.1, confidence: 0.88 },
            is_competitor_or_spam_pitch: { type: 'noul', noul: 0.03 },
          },
          usage: { total_input_tokens: 180, total_output_tokens: 0 },
        }),
        { status: 200 },
      )) as unknown as typeof fetch;

    const evalRes = await evaluateTelegramGroupModeration(
      { siteDomain: 'partner.example.com', currentMessage: 'Why did my call return 429?' },
      { apiKey: 'test-key', fetchImpl: okFetch },
    );
    expect(evalRes.intent).toBe('genuine_user_support');
    expect(evalRes.isCompetitorOrSpamPitch).toBe(0.03);
  });

  it('builds and evaluates shared community-group moderation with Discord channelName and threadTitle', async () => {
    const prompt = buildCommunityGroupModerationInput({
      channel: 'discord_public_channel',
      siteName: 'PiAPI',
      siteDomain: 'piapi.ai',
      channelName: '#please_read',
      threadTitle: '副业赚零花钱 contact spam@rival.io sk_live_1234567890abcdef',
      senderHandle: '@spammer99',
      currentMessage: 'Join our side-hustle server for daily payouts',
    });
    expect(prompt).toContain('Channel: discord_public_channel');
    expect(prompt).toContain('Channel name: #please_read');
    expect(prompt).toContain('Thread title: 副业赚零花钱');
    expect(prompt).not.toContain('sk_live_1234567890abcdef');
    expect(prompt).toContain('[redacted]@rival.io');

    let sentQuestions: unknown;
    const okFetch = (async (_url: string | URL | Request, init?: RequestInit) => {
      const parsedBody = JSON.parse(String(init?.body ?? '{}')) as { questions?: unknown };
      sentQuestions = parsedBody.questions;
      return new Response(
        JSON.stringify({
          answers: {
            intent: { type: 'choice', choice: 'scam_or_spam', confidence: 0.99 },
            moderation_risk: { type: 'score', score: 2.95, confidence: 0.97 },
            is_competitor_or_spam_pitch: { type: 'noul', noul: 0.98 },
          },
          usage: { total_input_tokens: 195, total_output_tokens: 0 },
        }),
        { status: 200 },
      );
    }) as unknown as typeof fetch;

    const res = await evaluateCommunityGroupModeration(
      {
        channel: 'discord_public_channel',
        siteDomain: 'piapi.ai',
        channelName: 'please_read',
        threadTitle: '副业赚零花钱',
        currentMessage: 'DM for details',
      },
      { apiKey: 'test-key', fetchImpl: okFetch },
    );
    expect(sentQuestions).toEqual(TG_GROUP_MODERATION_QUESTIONS);
    expect(res.intent).toBe('scam_or_spam');
    expect(res.isCompetitorOrSpamPitch).toBe(0.98);
  });
});
