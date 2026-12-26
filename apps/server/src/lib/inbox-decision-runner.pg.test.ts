import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { sql as sqlTag } from 'drizzle-orm';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import postgres from 'postgres';

import { assertDisposablePostgresUrl } from '@/tests/disposable-postgres';

const PG_URL = process.env.ARCOPS_TEST_PG_URL;
if (PG_URL) assertDisposablePostgresUrl(PG_URL, 'ARCOPS_TEST_PG_URL');
const describePg = PG_URL ? describe : describe.skip;

describePg('inbox-decision-runner — real Postgres invariants', () => {
  let sql: postgres.Sql;
  let maybeEnqueueInboxDecision: typeof import('@/lib/inbox-decision-runner').maybeEnqueueInboxDecision;
  let processPendingInboxDecisions: typeof import('@/lib/inbox-decision-runner').processPendingInboxDecisions;
  let updateSiteInboxDecisionPolicy: typeof import('@/lib/inbox-decision-policy').updateSiteInboxDecisionPolicy;
  let TenantDB: typeof import('@/lib/db/tenant').TenantDB;

  const ORG = 'org-decision-pg';
  let siteId: number;
  let rfqThreadId: number;
  let rfqMsgId: number;
  let noiseThreadId: number;
  let noiseMsgId: number;
  let secThreadId: number;
  let secMsgId: number;

  function noiseResponse(intent = 'cold_sales_pitch', suppress = 0.97) {
    return new Response(
      JSON.stringify({
        answers: {
          intent: { type: 'choice', choice: intent, confidence: 0.96 },
          severity: { type: 'score', score: 0.1, confidence: 0.9 },
          is_high_value_or_enterprise: { type: 'noul', noul: 0.02 },
          is_payment_or_dispute_risk: { type: 'noul', noul: 0.01 },
          should_suppress_auto_triage: { type: 'noul', noul: suppress },
        },
        usage: { total_input_tokens: 210, total_output_tokens: 0 },
      }),
      { status: 200 },
    );
  }

  beforeAll(async () => {
    process.env.DATABASE_URL = PG_URL!;
    process.env.ENCRYPTION_KEY ||= 'd'.repeat(64);
    sql = postgres(PG_URL!, { max: 2 });

    await sql.unsafe('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
    const dir = path.join(import.meta.dir, '../db/migrations');
    const files = readdirSync(dir)
      .filter((f) => f.endsWith('.sql'))
      .sort();
    for (const file of files) {
      const content = readFileSync(path.join(dir, file), 'utf8');
      for (const stmt of content.split('--> statement-breakpoint')) {
        const trimmed = stmt.trim();
        if (trimmed) await sql.unsafe(trimmed);
      }
    }

    ({ maybeEnqueueInboxDecision, processPendingInboxDecisions } =
      await import('@/lib/inbox-decision-runner'));
    ({ updateSiteInboxDecisionPolicy } = await import('@/lib/inbox-decision-policy'));
    ({ TenantDB } = await import('@/lib/db/tenant'));

    await sql`
      INSERT INTO organization (id, name, slug, created_at)
      VALUES (${ORG}, 'Decision PG Org', 'decision-pg', now())
    `;
    const [site] = await sql`
      INSERT INTO sites (org_id, name, domain)
      VALUES (${ORG}, 'PlayJoy 3D', 'playjoy-test.example')
      RETURNING id
    `;
    siteId = site.id;

    const insertThreadWithInbound = async (
      subj: string,
      fromEmail: string,
      body: string | null,
      bodyHtml: string | null = null,
    ) => {
      const [t] = await sql`
        INSERT INTO inbox_threads (site_id, subject, status, last_message_at, unread_for_ops, channel)
        VALUES (${siteId}, ${subj}, 'open', now(), true, 'email')
        RETURNING id
      `;
      const [m] = await sql`
        INSERT INTO inbox_messages (thread_id, site_id, direction, from_email, to_emails_json, subject, body_text, body_html, received_at)
        VALUES (${t.id}, ${siteId}, 'inbound', ${fromEmail}, '["support@playjoy-test.example"]'::jsonb, ${subj}, ${body}, ${bodyHtml}, now())
        RETURNING id
      `;
      return { tid: t.id as number, mid: m.id as number };
    };

    ({ tid: rfqThreadId, mid: rfqMsgId } = await insertThreadWithInbound(
      'NDA batch PETG quote',
      'buyer@acme.example',
      'Need 500 PETG brackets with NDA.',
    ));
    ({ tid: noiseThreadId, mid: noiseMsgId } = await insertThreadWithInbound(
      'Bulk PLA filament offer',
      'sales@vendor.example',
      'Buy our cheap filament spools right now!',
    ));
    ({ tid: secThreadId, mid: secMsgId } = await insertThreadWithInbound(
      '[npm] Granular access token created',
      'support@npmjs.com',
      'A new npm granular access token was created for your package.',
    ));
  });

  afterAll(async () => {
    await sql.end({ timeout: 5 });
  });

  test('enqueues, scores, suppresses high-confidence noise, protects security alerts, and projects in inboxQueue', async () => {
    const db = (await import('@/lib/db')).db;
    const offRes = await maybeEnqueueInboxDecision(
      db,
      { siteId, threadId: rfqThreadId, messageId: rfqMsgId },
      { apiKey: 'test-key' },
    );
    expect(offRes).toEqual({ enqueued: false, reason: 'decision_profile_off' });

    await updateSiteInboxDecisionPolicy(siteId, {
      profile: 'saas_support',
      autoSuppressNoise: true,
      suppressNoiseThreshold: 0.92,
      urgentSeverityThreshold: 2.2,
    });

    expect(
      (
        await maybeEnqueueInboxDecision(
          db,
          { siteId, threadId: rfqThreadId, messageId: rfqMsgId },
          { apiKey: 'test-key' },
        )
      ).enqueued,
    ).toBe(true);
    expect(
      (
        await maybeEnqueueInboxDecision(
          db,
          { siteId, threadId: noiseThreadId, messageId: noiseMsgId },
          { apiKey: 'test-key' },
        )
      ).enqueued,
    ).toBe(true);
    expect(
      (
        await maybeEnqueueInboxDecision(
          db,
          { siteId, threadId: secThreadId, messageId: secMsgId },
          { apiKey: 'test-key' },
        )
      ).enqueued,
    ).toBe(true);

    const mockFetch = (async (_url: string | URL | Request, init?: RequestInit) => {
      const inp = (JSON.parse(String(init?.body ?? '{}')) as { input?: string }).input ?? '';
      if (inp.includes('Bulk PLA filament')) return noiseResponse('cold_sales_pitch', 0.97);
      if (inp.includes('[npm] Granular')) return noiseResponse('security_or_infra_alert', 0.99);
      return new Response(
        JSON.stringify({
          answers: {
            intent: { type: 'choice', choice: 'billing_or_payment', confidence: 0.95 },
            severity: { type: 'score', score: 2.5, confidence: 0.85 },
            is_high_value_or_enterprise: { type: 'noul', noul: 0.88 },
            is_payment_or_dispute_risk: { type: 'noul', noul: 0.1 },
            should_suppress_auto_triage: { type: 'noul', noul: 0.02 },
          },
          usage: { total_input_tokens: 220, total_output_tokens: 0 },
        }),
        { status: 200 },
      );
    }) as unknown as typeof fetch;

    const run = await processPendingInboxDecisions({
      limit: 10,
      apiKey: 'test-key',
      fetchImpl: mockFetch,
    });
    expect(run).toEqual({ claimed: 3, completed: 3, suppressed: 1, skipped: 0, failed: 0 });

    const threadStates = await sql`
      SELECT id, status, classification, classification_reason, unread_for_ops
      FROM inbox_threads
      WHERE id IN (${rfqThreadId}, ${noiseThreadId}, ${secThreadId})
    `;
    const byId = new Map(threadStates.map((r) => [r.id as number, r]));
    expect(byId.get(noiseThreadId)?.status).toBe('closed');
    expect(byId.get(noiseThreadId)?.classification).toBe('marketing');
    expect(byId.get(secThreadId)?.status).toBe('open');
    expect(byId.get(secThreadId)?.unread_for_ops).toBe(true);
    expect(byId.get(rfqThreadId)?.status).toBe('open');

    const tdb = TenantDB.forOrg(ORG);
    const queue = await tdb.inboxQueue({ siteId, status: 'all', limit: 10 });
    const rfqRow = queue.rows.find((r) => r.id === rfqThreadId);
    expect(rfqRow?.decision_status).toBe('completed');
    expect(rfqRow?.decision_intent).toBe('billing_or_payment');
    expect(rfqRow?.decision_action_taken).toBe('flagged_urgent');
  });

  test('enforces monotonic enqueue, blocks stale-lease retirement, and honors cloud-triage opt-out', async () => {
    const db = (await import('@/lib/db')).db;
    const [t] = await sql`
      INSERT INTO inbox_threads (site_id, subject, status, last_message_at, unread_for_ops, channel)
      VALUES (${siteId}, 'Race thread', 'open', now(), true, 'email')
      RETURNING id
    `;
    const [msgA] = await sql`
      INSERT INTO inbox_messages (thread_id, site_id, direction, from_email, to_emails_json, subject, body_text, received_at)
      VALUES (${t.id}, ${siteId}, 'inbound', 'spam@race.example', '["support@playjoy-test.example"]'::jsonb, 'Old promo', 'Buy our cheap filament spools!', '2026-12-25T00:00:00Z')
      RETURNING id
    `;
    const [msgB] = await sql`
      INSERT INTO inbox_messages (thread_id, site_id, direction, from_email, to_emails_json, subject, body_text, received_at)
      VALUES (${t.id}, ${siteId}, 'inbound', 'buyer@race.example', '["support@playjoy-test.example"]'::jsonb, 'New RFQ', 'Need 1000 PETG housings ASAP.', '2026-12-25T01:00:00Z')
      RETURNING id
    `;

    // 1. Monotonic enqueue: newer B wins, late A is rejected
    expect(
      (
        await maybeEnqueueInboxDecision(
          db,
          { siteId, threadId: t.id, messageId: msgB.id },
          { apiKey: 'test-key' },
        )
      ).enqueued,
    ).toBe(true);
    const staleEnq = await maybeEnqueueInboxDecision(
      db,
      { siteId, threadId: t.id, messageId: msgA.id },
      { apiKey: 'test-key' },
    );
    expect(staleEnq).toEqual({ enqueued: false, reason: 'stale_message' });

    // 2. Stale lease cannot retire thread if superseded mid-flight by newer msgB
    const [t2] = await sql`
      INSERT INTO inbox_threads (site_id, subject, status, last_message_at, unread_for_ops, channel)
      VALUES (${siteId}, 'Supersede mid-flight', 'open', now(), true, 'email')
      RETURNING id
    `;
    const [oldMsg] = await sql`
      INSERT INTO inbox_messages (thread_id, site_id, direction, from_email, to_emails_json, subject, body_text, received_at)
      VALUES (${t2.id}, ${siteId}, 'inbound', 'old@race.example', '["support@playjoy-test.example"]'::jsonb, 'Old spam', 'Cold pitch text long enough for check.', '2026-12-25T00:00:00Z')
      RETURNING id
    `;
    await maybeEnqueueInboxDecision(
      db,
      { siteId, threadId: t2.id, messageId: oldMsg.id },
      { apiKey: 'test-key' },
    );
    await sql`UPDATE inbox_thread_decisions SET available_at = now() - interval '1 second' WHERE thread_id = ${t2.id}`;
    await sql`UPDATE inbox_thread_decisions SET status = 'skipped' WHERE thread_id = ${t.id}`;

    const supersedeFetch = (async () => {
      const [newMsg] = await sql`
        INSERT INTO inbox_messages (thread_id, site_id, direction, from_email, to_emails_json, subject, body_text, received_at)
        VALUES (${t2.id}, ${siteId}, 'inbound', 'vip@race.example', '["support@playjoy-test.example"]'::jsonb, 'Real customer', 'Please quote 500 units right away.', '2026-12-25T02:00:00Z')
        RETURNING id
      `;
      await maybeEnqueueInboxDecision(
        db,
        { siteId, threadId: t2.id, messageId: newMsg.id },
        { apiKey: 'test-key' },
      );
      return noiseResponse('cold_sales_pitch', 0.99);
    }) as unknown as typeof fetch;

    const rSup = await processPendingInboxDecisions({
      limit: 5,
      apiKey: 'test-key',
      fetchImpl: supersedeFetch,
    });
    expect(rSup.suppressed).toBe(0);
    expect(rSup.skipped).toBe(1);
    const [t2Row] = await sql`SELECT status, unread_for_ops FROM inbox_threads WHERE id = ${t2.id}`;
    expect(t2Row.status).toBe('open');
    expect(t2Row.unread_for_ops).toBe(true);

    // 3. In-flight autoSuppressNoise disabled prevents retiring thread
    const [t3] = await sql`
      INSERT INTO inbox_threads (site_id, subject, status, last_message_at, unread_for_ops, channel)
      VALUES (${siteId}, 'Policy flipped mid-flight', 'open', now(), true, 'email')
      RETURNING id
    `;
    const [m3] = await sql`
      INSERT INTO inbox_messages (thread_id, site_id, direction, from_email, to_emails_json, subject, body_text, body_html, received_at)
      VALUES (${t3.id}, ${siteId}, 'inbound', 'promo@x.example', '["support@playjoy-test.example"]'::jsonb, 'Question', null, '<p>Cold unsolicited offer with HTML-only substantive body text.</p>', now())
      RETURNING id
    `;
    await sql`UPDATE inbox_thread_decisions SET status = 'skipped' WHERE thread_id = ${t2.id}`;
    await maybeEnqueueInboxDecision(
      db,
      { siteId, threadId: t3.id, messageId: m3.id },
      { apiKey: 'test-key' },
    );
    let capturedBody = '';
    const flipFetch = (async (_url: string | URL | Request, init?: RequestInit) => {
      capturedBody = String(init?.body ?? '');
      await updateSiteInboxDecisionPolicy(siteId, { autoSuppressNoise: false });
      return noiseResponse('cold_sales_pitch', 0.99);
    }) as unknown as typeof fetch;
    const rFlip = await processPendingInboxDecisions({
      limit: 5,
      apiKey: 'test-key',
      fetchImpl: flipFetch,
    });
    expect(capturedBody).toContain('HTML-only substantive body text');
    expect(rFlip.suppressed).toBe(0);
    const [t3Row] = await sql`SELECT status FROM inbox_threads WHERE id = ${t3.id}`;
    expect(t3Row.status).toBe('open');

    // 4. Credential payload in JSON is skipped fail-closed with 0 external HTTP calls
    const [tCred] = await sql`
      INSERT INTO inbox_threads (site_id, subject, status, last_message_at, unread_for_ops, channel)
      VALUES (${siteId}, 'Debug config', 'open', now(), true, 'email')
      RETURNING id
    `;
    const [mCred] = await sql`
      INSERT INTO inbox_messages (thread_id, site_id, direction, from_email, to_emails_json, subject, body_text, received_at)
      VALUES (${tCred.id}, ${siteId}, 'inbound', 'dev@cust.example', '["support@playjoy-test.example"]'::jsonb, 'Debug config', 'Here is my snippet: {"api_key":"customerSecret123456"}', now())
      RETURNING id
    `;
    await maybeEnqueueInboxDecision(
      db,
      { siteId, threadId: tCred.id, messageId: mCred.id },
      { apiKey: 'test-key' },
    );
    let credFetchCalls = 0;
    const credFetch = (async () => {
      credFetchCalls++;
      return noiseResponse('cold_sales_pitch', 0.99);
    }) as unknown as typeof fetch;
    const rCred = await processPendingInboxDecisions({
      limit: 5,
      apiKey: 'test-key',
      fetchImpl: credFetch,
    });
    expect(credFetchCalls).toBe(0);
    expect(rCred.skipped).toBe(1);
    const [credRow] =
      await sql`SELECT status, last_error FROM inbox_thread_decisions WHERE thread_id = ${tCred.id}`;
    expect(credRow.status).toBe('skipped');
    expect(credRow.last_error).toBe('sensitive_credential_content');

    // 5. camelCase secretAccessKey JSON payload is skipped fail-closed with 0 HTTP calls
    const [tCredCamel] = await sql`
      INSERT INTO inbox_threads (site_id, subject, status, last_message_at, unread_for_ops, channel)
      VALUES (${siteId}, 'S3 snippet', 'open', now(), true, 'email')
      RETURNING id
    `;
    const [mCredCamel] = await sql`
      INSERT INTO inbox_messages (thread_id, site_id, direction, from_email, to_emails_json, subject, body_text, received_at)
      VALUES (${tCredCamel.id}, ${siteId}, 'inbound', 'dev2@cust.example', '["support@playjoy-test.example"]'::jsonb, 'S3 snippet', 'Debug: {"secretAccessKey":"opaqueSecret123456"}', now())
      RETURNING id
    `;
    await updateSiteInboxDecisionPolicy(siteId, {
      profile: 'saas_support',
      autoSuppressNoise: true,
    });
    await maybeEnqueueInboxDecision(
      db,
      { siteId, threadId: tCredCamel.id, messageId: mCredCamel.id },
      { apiKey: 'test-key' },
    );
    let camelFetchCalls = 0;
    const camelFetch = (async () => {
      camelFetchCalls++;
      return noiseResponse('cold_sales_pitch', 0.99);
    }) as unknown as typeof fetch;
    const rCredCamel = await processPendingInboxDecisions({
      limit: 5,
      apiKey: 'test-key',
      fetchImpl: camelFetch,
    });
    expect(camelFetchCalls).toBe(0);
    expect(rCredCamel.skipped).toBe(1);
    const [camelRow] =
      await sql`SELECT status, last_error FROM inbox_thread_decisions WHERE thread_id = ${tCredCamel.id}`;
    expect(camelRow.status).toBe('skipped');
    expect(camelRow.last_error).toBe('sensitive_credential_content');

    // 6. Mid-flight profile -> 'off' (autoSuppressNoise still true) skips and never retires thread
    const [tProfOff] = await sql`
      INSERT INTO inbox_threads (site_id, subject, status, last_message_at, unread_for_ops, channel)
      VALUES (${siteId}, 'Profile off mid-flight', 'open', now(), true, 'email')
      RETURNING id
    `;
    const [mProfOff] = await sql`
      INSERT INTO inbox_messages (thread_id, site_id, direction, from_email, to_emails_json, subject, body_text, received_at)
      VALUES (${tProfOff.id}, ${siteId}, 'inbound', 'promo2@x.example', '["support@playjoy-test.example"]'::jsonb, 'Offer', 'Cold unsolicited offer with substantive text here.', now())
      RETURNING id
    `;
    await maybeEnqueueInboxDecision(
      db,
      { siteId, threadId: tProfOff.id, messageId: mProfOff.id },
      { apiKey: 'test-key' },
    );
    const profOffFetch = (async () => {
      await updateSiteInboxDecisionPolicy(siteId, { profile: 'off' });
      return noiseResponse('cold_sales_pitch', 0.99);
    }) as unknown as typeof fetch;
    const rProfOff = await processPendingInboxDecisions({
      limit: 5,
      apiKey: 'test-key',
      fetchImpl: profOffFetch,
    });
    expect(rProfOff.suppressed).toBe(0);
    expect(rProfOff.skipped).toBe(1);
    const [tProfOffRow] = await sql`SELECT status FROM inbox_threads WHERE id = ${tProfOff.id}`;
    expect(tProfOffRow.status).toBe('open');
    const [dProfOffRow] =
      await sql`SELECT status, action_taken, last_error FROM inbox_thread_decisions WHERE thread_id = ${tProfOff.id}`;
    expect(dProfOffRow.status).toBe('skipped');
    expect(dProfOffRow.action_taken).toBe('none');
    expect(dProfOffRow.last_error).toBe('decision_profile_off');

    // 7. Mid-flight profile switch ('saas_support' -> 'lead_gen', autoSuppressNoise still true) skips and never retires thread
    await updateSiteInboxDecisionPolicy(siteId, {
      profile: 'saas_support',
      autoSuppressNoise: true,
    });
    const [tProfSwitch] = await sql`
      INSERT INTO inbox_threads (site_id, subject, status, last_message_at, unread_for_ops, channel)
      VALUES (${siteId}, 'Profile switch mid-flight', 'open', now(), true, 'email')
      RETURNING id
    `;
    const [mProfSwitch] = await sql`
      INSERT INTO inbox_messages (thread_id, site_id, direction, from_email, to_emails_json, subject, body_text, received_at)
      VALUES (${tProfSwitch.id}, ${siteId}, 'inbound', 'promo3@x.example', '["support@playjoy-test.example"]'::jsonb, 'Offer 3', 'Another cold unsolicited offer with substantive text.', now())
      RETURNING id
    `;
    await maybeEnqueueInboxDecision(
      db,
      { siteId, threadId: tProfSwitch.id, messageId: mProfSwitch.id },
      { apiKey: 'test-key' },
    );
    const profSwitchFetch = (async () => {
      await updateSiteInboxDecisionPolicy(siteId, { profile: 'lead_gen' });
      return noiseResponse('cold_sales_pitch', 0.99);
    }) as unknown as typeof fetch;
    const rProfSwitch = await processPendingInboxDecisions({
      limit: 5,
      apiKey: 'test-key',
      fetchImpl: profSwitchFetch,
    });
    expect(rProfSwitch.suppressed).toBe(0);
    expect(rProfSwitch.skipped).toBe(1);
    const [tProfSwitchRow] =
      await sql`SELECT status FROM inbox_threads WHERE id = ${tProfSwitch.id}`;
    expect(tProfSwitchRow.status).toBe('open');
    const [dProfSwitchRow] =
      await sql`SELECT status, action_taken, last_error FROM inbox_thread_decisions WHERE thread_id = ${tProfSwitch.id}`;
    expect(dProfSwitchRow.status).toBe('skipped');
    expect(dProfSwitchRow.action_taken).toBe('none');
    expect(dProfSwitchRow.last_error).toBe('decision_profile_changed');

    // 7b. Prefixed env token, Arcops ts_ token, and login-code auth emails skip fail-closed with 0 HTTP calls
    await updateSiteInboxDecisionPolicy(siteId, {
      profile: 'saas_support',
      autoSuppressNoise: true,
    });
    for (const [label, body, expectedErr] of [
      [
        'GITHUB_TOKEN snippet',
        'Debug env: GITHUB_TOKEN=opaqueCredential123456',
        'sensitive_credential_content',
      ],
      [
        'Arcops ts token',
        'Token leaked: ts_abcdefghijklmnopqrstuvwxyz12345678',
        'sensitive_credential_content',
      ],
      [
        'Dashboard issue',
        'My password is ExamplePass987! and I cannot access my dashboard.',
        'sensitive_credential_content',
      ],
      [
        'Hyphenated reset password prose',
        'My password is Reset-Example987! Please help me access my dashboard.',
        'sensitive_credential_content',
      ],
      [
        'Punctuated reset password prose',
        'My password is Reset!Example987. Please help me access my dashboard.',
        'sensitive_credential_content',
      ],
      [
        'Comma password prose',
        'My password is Ab,Example987! Please help me access my dashboard.',
        'sensitive_credential_content',
      ],
      [
        'Redis empty-username URI',
        'Please check redis://:Example987!@192.0.2.10:6379/0 for the connection issue.',
        'sensitive_credential_content',
      ],
      [
        'Your Acme code is 483729',
        'Enter this code to finish signing in.',
        'sensitive_auth_message',
      ],
      [
        'URL userinfo credentials',
        'Please check https://demo:Example987!@192.0.2.10/dashboard for the display issue.',
        'sensitive_credential_content',
      ],
      [
        'URL encoded userinfo credentials',
        'Please check https://acct:p%40ss999@app.example.com/dashboard for the issue.',
        'sensitive_credential_content',
      ],
      [
        'Account PIN prose',
        'My account PIN: 483729. Please help me access the dashboard.',
        'sensitive_credential_content',
      ],
      [
        'Colon password prose',
        'My password is: ExamplePass987! Please help me access the dashboard.',
        'sensitive_credential_content',
      ],
      [
        'Chinese password prose',
        '我的密码是 ExamplePass987!，请帮我检查账号问题。',
        'sensitive_credential_content',
      ],
      [
        'Chinese comma password prose',
        '我的密码是Ab,Example987!，请帮我检查账号问题。',
        'sensitive_credential_content',
      ],
      ['Your Acme code is 483729', 'Enter this code to continue.', 'sensitive_auth_message'],
      [
        'Prefixless password',
        'Password is ExamplePass987! Please help me access the dashboard.',
        'sensitive_credential_content',
      ],
      [
        'Your password',
        'Your password is ExamplePass987! Please help me sign in.',
        'sensitive_credential_content',
      ],
      ['Debug help', 'My API key is opaqueKey98765', 'sensitive_credential_content'],
      ['Your login code', 'Use 123456 to log in', 'sensitive_auth_message'],
      [
        'Your code is 123456',
        'Enter this code to sign in to your account.',
        'sensitive_auth_message',
      ],
      [
        'Your Acme code is 123456',
        'This code expires in 10 minutes. Do not share it.',
        'sensitive_auth_message',
      ],
      ['Sign in to Acme', '123456\nExpires in 10 minutes.', 'sensitive_auth_message'],
      ['Sign in to Acme', '2026\nExpires in 10 minutes.', 'sensitive_auth_message'],
      [
        'Sign in to Acme',
        'Continue here: https://vendor.example/login/AbCdEfGhJkLmNpQrStUvWxYz',
        'sensitive_auth_message',
      ],
      ['Account recovery', 'https://vendor.example/r/9f8e7d6c5b4a3210', 'sensitive_auth_message'],
      ['2026', 'Sign in to Acme', 'sensitive_auth_message'],
      ['123456', 'Sign in to Acme', 'sensitive_auth_message'],
      ['安全验证', '您的验证码为 839201，请在 5 分钟内使用。', 'sensitive_auth_message'],
    ] as const) {
      const [tTok] = await sql`
        INSERT INTO inbox_threads (site_id, subject, status, last_message_at, unread_for_ops, channel)
        VALUES (${siteId}, ${label}, 'open', now(), true, 'email')
        RETURNING id
      `;
      const [mTok] = await sql`
        INSERT INTO inbox_messages (thread_id, site_id, direction, from_email, to_emails_json, subject, body_text, received_at)
        VALUES (${tTok.id}, ${siteId}, 'inbound', 'devtok@cust.example', '["support@playjoy-test.example"]'::jsonb, ${label}, ${body}, now())
        RETURNING id
      `;
      await maybeEnqueueInboxDecision(
        db,
        { siteId, threadId: tTok.id, messageId: mTok.id },
        { apiKey: 'test-key' },
      );
      let tokFetchCalls = 0;
      const rTok = await processPendingInboxDecisions({
        limit: 5,
        apiKey: 'test-key',
        fetchImpl: (async () => {
          tokFetchCalls++;
          return noiseResponse('cold_sales_pitch', 0.99);
        }) as unknown as typeof fetch,
      });
      expect(tokFetchCalls).toBe(0);
      expect(rTok.skipped).toBe(1);
      const [tokRow] =
        await sql`SELECT status, last_error FROM inbox_thread_decisions WHERE thread_id = ${tTok.id}`;
      expect(tokRow.status).toBe('skipped');
      expect(tokRow.last_error).toBe(expectedErr);
    }

    // 7c. existing_active_thread signal protects unanswered inquiry and its unsent draft
    const [tActive] = await sql`
      INSERT INTO inbox_threads (site_id, subject, status, last_message_at, unread_for_ops, channel)
      VALUES (${siteId}, 'Unanswered customer inquiry', 'open', now(), true, 'email')
      RETURNING id
    `;
    await sql`
      INSERT INTO inbox_drafts (thread_id, site_id, body_text, approval_status, source)
      VALUES (${tActive.id}, ${siteId}, 'Pending draft reply for customer.', 'draft', 'human')
    `;
    const [mActiveNoise] = await sql`
      INSERT INTO inbox_messages (thread_id, site_id, direction, from_email, to_emails_json, subject, body_text, channel_meta_json, received_at)
      VALUES (
        ${tActive.id},
        ${siteId},
        'inbound',
        'followup@cust.example',
        '["support@playjoy-test.example"]'::jsonb,
        'Re: Unanswered customer inquiry',
        'Cold unsolicited promo pitch text long enough for classification.',
        '{"email_shield":{"signals":["existing_active_thread"],"is_known_customer":false,"is_protected_sender":false}}'::jsonb,
        now()
      )
      RETURNING id
    `;
    await maybeEnqueueInboxDecision(
      db,
      { siteId, threadId: tActive.id, messageId: mActiveNoise.id },
      { apiKey: 'test-key' },
    );
    const rActive = await processPendingInboxDecisions({
      limit: 5,
      apiKey: 'test-key',
      fetchImpl: (async () => noiseResponse('cold_sales_pitch', 0.99)) as unknown as typeof fetch,
    });
    expect(rActive.suppressed).toBe(0);
    expect(rActive.completed).toBe(1);
    const [tActiveRow] = await sql`SELECT status FROM inbox_threads WHERE id = ${tActive.id}`;
    expect(tActiveRow.status).toBe('open');
    const [draftRow] =
      await sql`SELECT approval_status, sent_at FROM inbox_drafts WHERE thread_id = ${tActive.id}`;
    expect(draftRow.approval_status).toBe('draft');
    expect(draftRow.sent_at).toBeNull();
    const [dActiveRow] =
      await sql`SELECT action_taken FROM inbox_thread_decisions WHERE thread_id = ${tActive.id}`;
    expect(dActiveRow.action_taken).toBe('scored_only');

    // 7d. Concurrent first-time policy & blocklist writes on a fresh site preserve all settings
    const [freshSite] = await sql`
      INSERT INTO sites (org_id, name, domain)
      VALUES (${ORG}, 'Fresh Policy Site', 'fresh-policy.example')
      RETURNING id
    `;
    const { updateSiteInboxBlocklist } = await import('@/lib/inbox-blocklist');
    await Promise.all([
      updateSiteInboxDecisionPolicy(freshSite.id, { profile: 'saas_support' }),
      updateSiteInboxDecisionPolicy(freshSite.id, { autoSuppressNoise: true }),
      updateSiteInboxBlocklist({
        siteId: freshSite.id,
        action: 'block',
        pattern: '@spam-race.example',
        markExistingSpam: false,
      }),
    ]);
    const [freshPolicyRow] =
      await sql`SELECT rate_limits_json FROM site_agent_policies WHERE site_id = ${freshSite.id}`;
    expect(freshPolicyRow.rate_limits_json.inboxDecision.profile).toBe('saas_support');
    expect(freshPolicyRow.rate_limits_json.inboxDecision.autoSuppressNoise).toBe(true);
    expect(freshPolicyRow.rate_limits_json.inboxBlocklist).toContain('@spam-race.example');

    // 7e. Concurrent generic agent-policy edit never reverts inbox-decision opt-out
    const { upsertSiteAgentPolicy } = await import('@/lib/site-agent-policy');
    await Promise.all([
      upsertSiteAgentPolicy(freshSite.id, { tone: 'friendly' }),
      updateSiteInboxDecisionPolicy(freshSite.id, { profile: 'off' }),
    ]);
    const [afterOptOutRow] =
      await sql`SELECT tone, rate_limits_json FROM site_agent_policies WHERE site_id = ${freshSite.id}`;
    expect(afterOptOutRow.tone).toBe('friendly');
    expect(afterOptOutRow.rate_limits_json.inboxDecision.profile).toBe('off');
    expect(afterOptOutRow.rate_limits_json.inboxBlocklist).toContain('@spam-race.example');

    // 7f. Concurrent decision completion + blocklist mutation share lock order (no deadlock)
    const [tBlockRace] = await sql`
      INSERT INTO inbox_threads (site_id, subject, status, last_message_at, unread_for_ops, channel)
      VALUES (${siteId}, 'Blocklist race', 'open', now(), true, 'email')
      RETURNING id
    `;
    const [mBlockRace] = await sql`
      INSERT INTO inbox_messages (thread_id, site_id, direction, from_email, to_emails_json, subject, body_text, received_at)
      VALUES (${tBlockRace.id}, ${siteId}, 'inbound', 'annoy@blockrace.example', '["support@playjoy-test.example"]'::jsonb, 'Blocklist race', 'Cold unsolicited promo pitch text long enough for classification.', now())
      RETURNING id
    `;
    await updateSiteInboxDecisionPolicy(siteId, {
      profile: 'saas_support',
      autoSuppressNoise: true,
    });
    await maybeEnqueueInboxDecision(
      db,
      { siteId, threadId: tBlockRace.id, messageId: mBlockRace.id },
      { apiKey: 'test-key' },
    );
    await Promise.all([
      processPendingInboxDecisions({
        limit: 5,
        apiKey: 'test-key',
        fetchImpl: (async () => noiseResponse('cold_sales_pitch', 0.99)) as unknown as typeof fetch,
      }),
      updateSiteInboxBlocklist({
        siteId,
        action: 'block',
        pattern: '@blockrace.example',
        markExistingSpam: true,
      }),
    ]);
    const [tBlockRaceRow] = await sql`SELECT status FROM inbox_threads WHERE id = ${tBlockRace.id}`;
    expect(tBlockRaceRow.status).toBe('spam');

    // 7g. Unrelated rateLimitsJson update preserves all cloud-triage opt-out aliases
    await upsertSiteAgentPolicy(freshSite.id, {
      rateLimitsJson: {
        inboxDecision: {
          profile: 'saas_support',
          autoSuppressNoise: false,
          suppressNoiseThreshold: 0.92,
          urgentSeverityThreshold: 2.2,
        },
        cloudTriage: false,
        disableCloudTriage: true,
        cloud_triage: false,
        disable_cloud_triage: true,
      },
    });
    await upsertSiteAgentPolicy(freshSite.id, { rateLimitsJson: { dailyLimit: 10 } });
    const [freshOptOutRow] =
      await sql`SELECT rate_limits_json FROM site_agent_policies WHERE site_id = ${freshSite.id}`;
    expect(freshOptOutRow.rate_limits_json.dailyLimit).toBe(10);
    expect(freshOptOutRow.rate_limits_json.cloudTriage).toBe(false);
    expect(freshOptOutRow.rate_limits_json.disableCloudTriage).toBe(true);
    expect(freshOptOutRow.rate_limits_json.cloud_triage).toBe(false);
    expect(freshOptOutRow.rate_limits_json.disable_cloud_triage).toBe(true);
    expect(freshOptOutRow.rate_limits_json.inboxDecision.profile).toBe('saas_support');
    const [tFresh] = await sql`
      INSERT INTO inbox_threads (site_id, subject, status, last_message_at, unread_for_ops, channel)
      VALUES (${freshSite.id}, 'Fresh opt-out', 'open', now(), true, 'email')
      RETURNING id
    `;
    const [mFresh] = await sql`
      INSERT INTO inbox_messages (thread_id, site_id, direction, from_email, to_emails_json, subject, body_text, received_at)
      VALUES (${tFresh.id}, ${freshSite.id}, 'inbound', 'user@fresh-policy.example', '["support@fresh-policy.example"]'::jsonb, 'Fresh opt-out', 'Hello world check message.', now())
      RETURNING id
    `;
    expect(
      await maybeEnqueueInboxDecision(
        db,
        { siteId: freshSite.id, threadId: tFresh.id, messageId: mFresh.id },
        { apiKey: 'test-key' },
      ),
    ).toEqual({ enqueued: false, reason: 'cloud_triage_disabled' });

    // 7g-bis. enabledWorkflowsJson opt-out aliases survive null and partial PATCHes
    const [wfSite] = await sql`
      INSERT INTO sites (org_id, name, domain)
      VALUES (${ORG}, 'Workflow Opt-Out Site', 'wf-optout.example')
      RETURNING id
    `;
    await upsertSiteAgentPolicy(wfSite.id, {
      enabledWorkflowsJson: {
        inbox_triage: false,
        cloud_triage: false,
        inboxTriage: false,
        cloudTriage: false,
      },
      rateLimitsJson: {
        inboxDecision: {
          profile: 'saas_support',
          autoSuppressNoise: false,
          suppressNoiseThreshold: 0.92,
          urgentSeverityThreshold: 2.2,
        },
      },
    });
    await upsertSiteAgentPolicy(wfSite.id, {
      tone: 'friendly',
      enabledWorkflowsJson: null,
      rateLimitsJson: null,
    });
    await upsertSiteAgentPolicy(wfSite.id, {
      enabledWorkflowsJson: { seo_audit: true },
    });
    const [wfRow] =
      await sql`SELECT enabled_workflows_json, rate_limits_json FROM site_agent_policies WHERE site_id = ${wfSite.id}`;
    expect(wfRow.enabled_workflows_json).toEqual({
      inbox_triage: false,
      cloud_triage: false,
      inboxTriage: false,
      cloudTriage: false,
      seo_audit: true,
    });
    expect(wfRow.rate_limits_json.inboxDecision.profile).toBe('saas_support');
    const [tWf] = await sql`
      INSERT INTO inbox_threads (site_id, subject, status, last_message_at, unread_for_ops, channel)
      VALUES (${wfSite.id}, 'Workflow opt-out', 'open', now(), true, 'email')
      RETURNING id
    `;
    const [mWf] = await sql`
      INSERT INTO inbox_messages (thread_id, site_id, direction, from_email, to_emails_json, subject, body_text, received_at)
      VALUES (${tWf.id}, ${wfSite.id}, 'inbound', 'user@wf-optout.example', '["support@wf-optout.example"]'::jsonb, 'Workflow opt-out', 'Hello workflow opt-out check.', now())
      RETURNING id
    `;
    expect(
      await maybeEnqueueInboxDecision(
        db,
        { siteId: wfSite.id, threadId: tWf.id, messageId: mWf.id },
        { apiKey: 'test-key' },
      ),
    ).toEqual({ enqueued: false, reason: 'cloud_triage_disabled' });

    // Malformed workflow/rate-limit payloads are rejected without wiping opt-outs
    await expect(
      upsertSiteAgentPolicy(wfSite.id, {
        enabledWorkflowsJson: [] as unknown as Record<string, unknown>,
      }),
    ).rejects.toThrow('Invalid enabledWorkflowsJson');
    await expect(
      upsertSiteAgentPolicy(wfSite.id, {
        enabledWorkflowsJson: 'off' as unknown as Record<string, unknown>,
      }),
    ).rejects.toThrow('Invalid enabledWorkflowsJson');
    await expect(
      upsertSiteAgentPolicy(wfSite.id, {
        enabledWorkflowsJson: { cloudTriage: 'false' },
      }),
    ).rejects.toThrow('Invalid enabledWorkflowsJson opt-out value');
    await expect(
      upsertSiteAgentPolicy(wfSite.id, {
        rateLimitsJson: [] as unknown as Record<string, unknown>,
      }),
    ).rejects.toThrow('Invalid rateLimitsJson');
    const [wfAfterBadRow] =
      await sql`SELECT enabled_workflows_json FROM site_agent_policies WHERE site_id = ${wfSite.id}`;
    expect(wfAfterBadRow.enabled_workflows_json).toEqual({
      inbox_triage: false,
      cloud_triage: false,
      inboxTriage: false,
      cloudTriage: false,
      seo_audit: true,
    });
    expect(
      await maybeEnqueueInboxDecision(
        db,
        { siteId: wfSite.id, threadId: tWf.id, messageId: mWf.id },
        { apiKey: 'test-key' },
      ),
    ).toEqual({ enqueued: false, reason: 'cloud_triage_disabled' });

    // 7h. Human draft saved while classification is pending prevents thread retirement
    const [tDraftRace] = await sql`
      INSERT INTO inbox_threads (site_id, subject, status, last_message_at, unread_for_ops, channel)
      VALUES (${siteId}, 'Draft saved mid-flight', 'open', now(), true, 'email')
      RETURNING id
    `;
    const [mDraftRace] = await sql`
      INSERT INTO inbox_messages (thread_id, site_id, direction, from_email, to_emails_json, subject, body_text, received_at)
      VALUES (${tDraftRace.id}, ${siteId}, 'inbound', 'first@draftrace.example', '["support@playjoy-test.example"]'::jsonb, 'Draft saved mid-flight', 'First message that looks noisy before a human drafts a reply.', now())
      RETURNING id
    `;
    await updateSiteInboxDecisionPolicy(siteId, {
      profile: 'saas_support',
      autoSuppressNoise: true,
    });
    await maybeEnqueueInboxDecision(
      db,
      { siteId, threadId: tDraftRace.id, messageId: mDraftRace.id },
      { apiKey: 'test-key' },
    );
    const rDraftRace = await processPendingInboxDecisions({
      limit: 5,
      apiKey: 'test-key',
      fetchImpl: (async () => {
        await sql`
          INSERT INTO inbox_drafts (thread_id, site_id, body_text, approval_status, source)
          VALUES (${tDraftRace.id}, ${siteId}, 'Human reply drafted mid-flight.', 'draft', 'human')
        `;
        return noiseResponse('cold_sales_pitch', 0.99);
      }) as unknown as typeof fetch,
    });
    expect(rDraftRace.suppressed).toBe(0);
    expect(rDraftRace.completed).toBe(1);
    const [tDraftRaceRow] = await sql`SELECT status FROM inbox_threads WHERE id = ${tDraftRace.id}`;
    expect(tDraftRaceRow.status).toBe('open');
    const [midDraftRow] =
      await sql`SELECT approval_status, sent_at FROM inbox_drafts WHERE thread_id = ${tDraftRace.id}`;
    expect(midDraftRow.approval_status).toBe('draft');
    expect(midDraftRow.sent_at).toBeNull();
    const [dDraftRaceRow] =
      await sql`SELECT action_taken FROM inbox_thread_decisions WHERE thread_id = ${tDraftRace.id}`;
    expect(dDraftRaceRow.action_taken).toBe('scored_only');

    // 7i. Live customer recheck protects registered customer even when ingest metadata had false
    await sql`
      INSERT INTO product_users (site_id, external_id, email)
      VALUES (${siteId}, 'ext-cust-recheck', 'vip-cust@recheck.example')
    `;
    const [tCustRecheck] = await sql`
      INSERT INTO inbox_threads (site_id, subject, status, last_message_at, unread_for_ops, channel)
      VALUES (${siteId}, 'Customer recheck', 'open', now(), true, 'email')
      RETURNING id
    `;
    const [mCustRecheck] = await sql`
      INSERT INTO inbox_messages (thread_id, site_id, direction, from_email, to_emails_json, subject, body_text, channel_meta_json, received_at)
      VALUES (
        ${tCustRecheck.id},
        ${siteId},
        'inbound',
        'vip-cust@recheck.example',
        '["support@playjoy-test.example"]'::jsonb,
        'Customer recheck',
        'Promo-sounding message from a real registered customer after ingest lookup failure.',
        '{"email_shield":{"is_known_customer":false,"is_protected_sender":false,"signals":[]}}'::jsonb,
        now()
      )
      RETURNING id
    `;
    await maybeEnqueueInboxDecision(
      db,
      { siteId, threadId: tCustRecheck.id, messageId: mCustRecheck.id },
      { apiKey: 'test-key' },
    );
    const rCustRecheck = await processPendingInboxDecisions({
      limit: 5,
      apiKey: 'test-key',
      fetchImpl: (async () => noiseResponse('cold_sales_pitch', 0.99)) as unknown as typeof fetch,
    });
    expect(rCustRecheck.suppressed).toBe(0);
    expect(rCustRecheck.completed).toBe(1);
    const [tCustRecheckRow] =
      await sql`SELECT status FROM inbox_threads WHERE id = ${tCustRecheck.id}`;
    expect(tCustRecheckRow.status).toBe('open');
    const [dCustRecheckRow] =
      await sql`SELECT action_taken FROM inbox_thread_decisions WHERE thread_id = ${tCustRecheck.id}`;
    expect(dCustRecheckRow.action_taken).toBe('scored_only');

    // 7j. Transient customer lookup error fails closed to scored_only (never suppresses)
    const [tCustErr] = await sql`
      INSERT INTO inbox_threads (site_id, subject, status, last_message_at, unread_for_ops, channel)
      VALUES (${siteId}, 'Customer lookup error', 'open', now(), true, 'email')
      RETURNING id
    `;
    const [mCustErr] = await sql`
      INSERT INTO inbox_messages (thread_id, site_id, direction, from_email, to_emails_json, subject, body_text, channel_meta_json, received_at)
      VALUES (
        ${tCustErr.id},
        ${siteId},
        'inbound',
        'unknown@custerr.example',
        '["support@playjoy-test.example"]'::jsonb,
        'Customer lookup error',
        'Cold pitch text while customer lookup transiently throws.',
        '{"email_shield":{"is_known_customer":false,"is_protected_sender":false,"signals":[]}}'::jsonb,
        now()
      )
      RETURNING id
    `;
    await maybeEnqueueInboxDecision(
      db,
      { siteId, threadId: tCustErr.id, messageId: mCustErr.id },
      { apiKey: 'test-key' },
    );
    const rCustErr = await processPendingInboxDecisions({
      limit: 5,
      apiKey: 'test-key',
      fetchImpl: (async () => noiseResponse('cold_sales_pitch', 0.99)) as unknown as typeof fetch,
      isKnownCustomerCheck: async (handle) => {
        // Real failing SQL statement must NOT abort the commit transaction.
        await handle.execute(sqlTag`SELECT * FROM nonexistent_table_for_recheck_error`);
        return false;
      },
    });
    expect(rCustErr.suppressed).toBe(0);
    expect(rCustErr.completed).toBe(1);
    const [tCustErrRow] = await sql`SELECT status FROM inbox_threads WHERE id = ${tCustErr.id}`;
    expect(tCustErrRow.status).toBe('open');
    const [dCustErrRow] =
      await sql`SELECT action_taken FROM inbox_thread_decisions WHERE thread_id = ${tCustErr.id}`;
    expect(dCustErrRow.action_taken).toBe('scored_only');

    // 7k. Prior inbound message protects unanswered thread even if email_shield.signals is empty
    const [tTwoIn] = await sql`
      INSERT INTO inbox_threads (site_id, subject, status, last_message_at, unread_for_ops, channel)
      VALUES (${siteId}, 'Existing inquiry missing signals', 'open', now(), true, 'email')
      RETURNING id
    `;
    await sql`
      INSERT INTO inbox_messages (thread_id, site_id, direction, from_email, to_emails_json, subject, body_text, received_at)
      VALUES (${tTwoIn.id}, ${siteId}, 'inbound', 'prospect@twoin.example', '["support@playjoy-test.example"]'::jsonb, 'First inquiry', 'Can you quote 200 units of ABS parts?', '2026-12-25T00:00:00Z')
    `;
    const [mTwoIn2] = await sql`
      INSERT INTO inbox_messages (thread_id, site_id, direction, from_email, to_emails_json, subject, body_text, channel_meta_json, received_at)
      VALUES (
        ${tTwoIn.id},
        ${siteId},
        'inbound',
        'prospect@twoin.example',
        '["support@playjoy-test.example"]'::jsonb,
        'Re: Existing inquiry missing signals',
        'Cold promo follow-up missing shield signal after transient lookup error.',
        '{"email_shield":{"is_known_customer":false,"is_protected_sender":false,"signals":[]}}'::jsonb,
        '2026-12-25T01:00:00Z'
      )
      RETURNING id
    `;
    await maybeEnqueueInboxDecision(
      db,
      { siteId, threadId: tTwoIn.id, messageId: mTwoIn2.id },
      { apiKey: 'test-key' },
    );
    const rTwoIn = await processPendingInboxDecisions({
      limit: 5,
      apiKey: 'test-key',
      fetchImpl: (async () => noiseResponse('cold_sales_pitch', 0.99)) as unknown as typeof fetch,
    });
    expect(rTwoIn.suppressed).toBe(0);
    expect(rTwoIn.completed).toBe(1);
    const [tTwoInRow] = await sql`SELECT status FROM inbox_threads WHERE id = ${tTwoIn.id}`;
    expect(tTwoInRow.status).toBe('open');
    const [dTwoInRow] =
      await sql`SELECT action_taken FROM inbox_thread_decisions WHERE thread_id = ${tTwoIn.id}`;
    expect(dTwoInRow.action_taken).toBe('scored_only');

    // 7l. Cloud-triage opt-out enabled while evaluation is in flight skips result without mutating thread
    const [tMidOptOut] = await sql`
      INSERT INTO inbox_threads (site_id, subject, status, last_message_at, unread_for_ops, channel)
      VALUES (${siteId}, 'Mid-flight cloud triage opt-out', 'open', now(), true, 'email')
      RETURNING id
    `;
    const [mMidOptOut] = await sql`
      INSERT INTO inbox_messages (thread_id, site_id, direction, from_email, to_emails_json, subject, body_text, channel_meta_json, received_at)
      VALUES (
        ${tMidOptOut.id},
        ${siteId},
        'inbound',
        'pitch@midoptout.example',
        '["support@playjoy-test.example"]'::jsonb,
        'Mid-flight cloud triage opt-out',
        'Cold pitch processed while admin turns off cloud triage.',
        '{"email_shield":{"is_known_customer":false,"is_protected_sender":false,"signals":[]}}'::jsonb,
        now()
      )
      RETURNING id
    `;
    await maybeEnqueueInboxDecision(
      db,
      { siteId, threadId: tMidOptOut.id, messageId: mMidOptOut.id },
      { apiKey: 'test-key' },
    );
    const rMidOptOut = await processPendingInboxDecisions({
      limit: 5,
      apiKey: 'test-key',
      fetchImpl: (async () => {
        await sql`
          UPDATE site_agent_policies
          SET rate_limits_json = COALESCE(rate_limits_json, '{}'::jsonb) || '{"cloudTriage":false}'::jsonb
          WHERE site_id = ${siteId}
        `;
        return noiseResponse('cold_sales_pitch', 0.99);
      }) as unknown as typeof fetch,
    });
    expect(rMidOptOut.suppressed).toBe(0);
    expect(rMidOptOut.skipped).toBe(1);
    const [tMidOptOutRow] = await sql`SELECT status FROM inbox_threads WHERE id = ${tMidOptOut.id}`;
    expect(tMidOptOutRow.status).toBe('open');
    const [dMidOptOutRow] =
      await sql`SELECT status, action_taken, last_error FROM inbox_thread_decisions WHERE thread_id = ${tMidOptOut.id}`;
    expect(dMidOptOutRow.status).toBe('skipped');
    expect(dMidOptOutRow.action_taken).toBe('none');
    expect(dMidOptOutRow.last_error).toBe('cloud_triage_disabled');
    await sql`
      UPDATE site_agent_policies
      SET rate_limits_json = COALESCE(rate_limits_json, '{}'::jsonb) - 'cloudTriage'
      WHERE site_id = ${siteId}
    `;

    // 7m. Operator reopening a thread while evaluation is in flight prevents auto-suppression
    const [tReopened] = await sql`
      INSERT INTO inbox_threads (site_id, subject, status, last_message_at, unread_for_ops, channel)
      VALUES (${siteId}, 'Reopened mid-flight', 'open', now(), true, 'email')
      RETURNING id
    `;
    const [mReopened] = await sql`
      INSERT INTO inbox_messages (thread_id, site_id, direction, from_email, to_emails_json, subject, body_text, channel_meta_json, received_at)
      VALUES (
        ${tReopened.id},
        ${siteId},
        'inbound',
        'maybe-noise@reopen.example',
        '["support@playjoy-test.example"]'::jsonb,
        'Reopened mid-flight',
        'Cold pitch reopened by operator during classification.',
        '{"email_shield":{"is_known_customer":false,"is_protected_sender":false,"signals":[]}}'::jsonb,
        now()
      )
      RETURNING id
    `;
    await maybeEnqueueInboxDecision(
      db,
      { siteId, threadId: tReopened.id, messageId: mReopened.id },
      { apiKey: 'test-key' },
    );
    const rReopened = await processPendingInboxDecisions({
      limit: 5,
      apiKey: 'test-key',
      fetchImpl: (async () => {
        await sql`
          UPDATE inbox_threads
          SET status = 'open', classification = 'support', classification_reason = 'reopened_by_operator'
          WHERE id = ${tReopened.id}
        `;
        return noiseResponse('cold_sales_pitch', 0.99);
      }) as unknown as typeof fetch,
    });
    expect(rReopened.suppressed).toBe(0);
    expect(rReopened.completed).toBe(1);
    const [tReopenedRow] =
      await sql`SELECT status, classification, classification_reason FROM inbox_threads WHERE id = ${tReopened.id}`;
    expect(tReopenedRow.status).toBe('open');
    expect(tReopenedRow.classification).toBe('support');
    expect(tReopenedRow.classification_reason).toBe('reopened_by_operator');
    const [dReopenedRow] =
      await sql`SELECT action_taken FROM inbox_thread_decisions WHERE thread_id = ${tReopened.id}`;
    expect(dReopenedRow.action_taken).toBe('scored_only');

    // 7n. Stale decision row is NOT projected when a newer inbound message arrives (e.g. while policy is off)
    const [tStaleProj] = await sql`
      INSERT INTO inbox_threads (site_id, subject, status, last_message_at, unread_for_ops, channel)
      VALUES (${siteId}, 'Stale decision projection', 'open', now(), true, 'email')
      RETURNING id
    `;
    const [mStaleOld] = await sql`
      INSERT INTO inbox_messages (thread_id, site_id, direction, from_email, to_emails_json, subject, body_text, received_at)
      VALUES (${tStaleProj.id}, ${siteId}, 'inbound', 'old@staleproj.example', '["support@playjoy-test.example"]'::jsonb, 'Old noise', 'Cold SEO spam pitch', '2026-12-25T00:00:00Z')
      RETURNING id
    `;
    await sql`
      INSERT INTO inbox_thread_decisions (site_id, thread_id, message_id, status, profile, rubric_version, model, intent, action_taken, suppress_probability, evaluated_at)
      VALUES (${siteId}, ${tStaleProj.id}, ${mStaleOld.id}, 'completed', 'lead_gen', 'v1', 'gemini-decision-2', 'spam_or_marketing', 'scored_only', 0.99, now())
    `;
    const { listThreads, getThread } = await import('@/lib/inbox');
    const tdbStale = TenantDB.forOrg(ORG);
    const qBefore = await tdbStale.inboxQueue({ siteId, status: 'all', limit: 50 });
    expect(qBefore.rows.find((r) => r.id === tStaleProj.id)?.decision_intent).toBe(
      'spam_or_marketing',
    );
    expect(
      (await listThreads(siteId, { status: 'all', limit: 50 })).threads.find(
        (r) => r.id === tStaleProj.id,
      )?.decision?.intent,
    ).toBe('spam_or_marketing');
    expect((await getThread(siteId, tStaleProj.id))?.thread.decision?.intent).toBe(
      'spam_or_marketing',
    );

    await sql`
      INSERT INTO inbox_messages (thread_id, site_id, direction, from_email, to_emails_json, subject, body_text, received_at)
      VALUES (${tStaleProj.id}, ${siteId}, 'inbound', 'realbuyer@staleproj.example', '["support@playjoy-test.example"]'::jsonb, 'New RFQ', 'Need 500 aluminum brackets', '2026-12-25T02:00:00Z')
    `;
    const qAfter = await tdbStale.inboxQueue({ siteId, status: 'all', limit: 50 });
    expect(qAfter.rows.find((r) => r.id === tStaleProj.id)?.decision_intent).toBeNull();
    expect(
      (await listThreads(siteId, { status: 'all', limit: 50 })).threads.find(
        (r) => r.id === tStaleProj.id,
      )?.decision,
    ).toBeNull();
    expect((await getThread(siteId, tStaleProj.id))?.thread.decision).toBeNull();

    // 7o. cloudTriage=false committed between initial check and pre-send snapshot skips with zero HTTP calls
    const [tPreSendOptOut] = await sql`
      INSERT INTO inbox_threads (site_id, subject, status, last_message_at, unread_for_ops, channel)
      VALUES (${siteId}, 'Pre-send cloud triage opt-out', 'open', now(), true, 'email')
      RETURNING id
    `;
    const [mPreSendOptOut] = await sql`
      INSERT INTO inbox_messages (thread_id, site_id, direction, from_email, to_emails_json, subject, body_text, channel_meta_json, received_at)
      VALUES (
        ${tPreSendOptOut.id},
        ${siteId},
        'inbound',
        'presend@optout.example',
        '["support@playjoy-test.example"]'::jsonb,
        'Pre-send opt-out test',
        'Hello, checking pre-send cloud triage snapshot.',
        '{"email_shield":{"is_known_customer":false,"is_protected_sender":false,"signals":[]}}'::jsonb,
        now()
      )
      RETURNING id
    `;
    await maybeEnqueueInboxDecision(
      db,
      { siteId, threadId: tPreSendOptOut.id, messageId: mPreSendOptOut.id },
      { apiKey: 'test-key' },
    );
    const localTriageMod = await import('@/lib/inbox-local-triage');
    const origIsDisabled = localTriageMod.isCloudTriageDisabledOnDb;
    const spyMod = await import('bun:test');
    let preSendCalls = 0;
    const spy = spyMod
      .spyOn(localTriageMod, 'isCloudTriageDisabledOnDb')
      .mockImplementationOnce(async (...args) => {
        const res = await origIsDisabled(...args);
        await sql`
          UPDATE site_agent_policies
          SET rate_limits_json = COALESCE(rate_limits_json, '{}'::jsonb) || '{"cloudTriage":false}'::jsonb
          WHERE site_id = ${siteId}
        `;
        return res;
      });
    try {
      const rPreSend = await processPendingInboxDecisions({
        limit: 5,
        apiKey: 'test-key',
        fetchImpl: (async () => {
          preSendCalls++;
          return noiseResponse('cold_sales_pitch', 0.99);
        }) as unknown as typeof fetch,
      });
      expect(preSendCalls).toBe(0);
      expect(rPreSend.skipped).toBe(1);
      const [dPreSendRow] =
        await sql`SELECT status, last_error FROM inbox_thread_decisions WHERE thread_id = ${tPreSendOptOut.id}`;
      expect(dPreSendRow.status).toBe('skipped');
      expect(dPreSendRow.last_error).toBe('cloud_triage_disabled');
    } finally {
      spy.mockRestore();
      await sql`
        UPDATE site_agent_policies
        SET rate_limits_json = COALESCE(rate_limits_json, '{}'::jsonb) - 'cloudTriage'
        WHERE site_id = ${siteId}
      `;
    }

    // 8. Org cloudTriage=false opt-out blocks enqueue
    await sql`UPDATE organization SET metadata = '{"_arcops_settings":{"cloudTriage":false}}' WHERE id = ${ORG}`;
    const optOut = await maybeEnqueueInboxDecision(
      db,
      { siteId, threadId: t3.id, messageId: m3.id },
      { apiKey: 'test-key' },
    );
    expect(optOut).toEqual({ enqueued: false, reason: 'cloud_triage_disabled' });
    await sql`UPDATE organization SET metadata = NULL WHERE id = ${ORG}`;
  });

  test('retries with backoff on transient errors and marks failed after 3 attempts', async () => {
    const [t] = await sql`
      INSERT INTO inbox_threads (site_id, subject, status, last_message_at, unread_for_ops, channel)
      VALUES (${siteId}, 'Retry test', 'open', now(), true, 'email')
      RETURNING id
    `;
    const [m] = await sql`
      INSERT INTO inbox_messages (thread_id, site_id, direction, from_email, to_emails_json, subject, body_text, received_at)
      VALUES (${t.id}, ${siteId}, 'inbound', 'retry@acme.example', '["support@playjoy-test.example"]'::jsonb, 'Retry test', 'Hello retry check message.', now())
      RETURNING id
    `;
    const db = (await import('@/lib/db')).db;
    await maybeEnqueueInboxDecision(
      db,
      { siteId, threadId: t.id, messageId: m.id },
      { apiKey: 'test-key' },
    );

    const errFetch = (async () => new Response('fail', { status: 503 })) as unknown as typeof fetch;
    await processPendingInboxDecisions({
      limit: 5,
      now: new Date(),
      apiKey: 'test-key',
      fetchImpl: errFetch,
    });
    let [row] =
      await sql`SELECT status, attempt_count, last_error FROM inbox_thread_decisions WHERE thread_id = ${t.id}`;
    expect(row.status).toBe('pending');
    expect(row.attempt_count).toBe(1);
    expect(row.last_error).toBe('decision_api_http_503');

    await sql`UPDATE inbox_thread_decisions SET available_at = now() - interval '1 second' WHERE thread_id = ${t.id}`;
    await processPendingInboxDecisions({ limit: 5, apiKey: 'test-key', fetchImpl: errFetch });
    await sql`UPDATE inbox_thread_decisions SET available_at = now() - interval '1 second' WHERE thread_id = ${t.id}`;
    await processPendingInboxDecisions({ limit: 5, apiKey: 'test-key', fetchImpl: errFetch });

    [row] =
      await sql`SELECT status, attempt_count FROM inbox_thread_decisions WHERE thread_id = ${t.id}`;
    expect(row.status).toBe('failed');
    expect(row.attempt_count).toBe(3);
  });

  test('skips transactional_verification_exempt messages before calling external decision API', async () => {
    const [t] = await sql`
      INSERT INTO inbox_threads (site_id, subject, status, last_message_at, unread_for_ops, channel, classification, classification_reason)
      VALUES (${siteId}, 'Create your account on Substack', 'open', now(), true, 'email', 'support', 'transactional_verification_exempt')
      RETURNING id
    `;
    const [m] = await sql`
      INSERT INTO inbox_messages (thread_id, site_id, direction, from_email, to_emails_json, subject, body_text, channel_meta_json, received_at)
      VALUES (
        ${t.id},
        ${siteId},
        'inbound',
        'no-reply@substack.com',
        '["support@playjoy-test.example"]'::jsonb,
        'Create your account on Substack',
        'Click the link to finish: https://email.mg1.substack.com/c/eJx123456',
        '{"email_shield":{"classification":"support","reason":"transactional_verification_exempt","signals":["transactional_verification_exempt"],"suppress_auto_draft":true}}'::jsonb,
        now()
      )
      RETURNING id
    `;
    const db = (await import('@/lib/db')).db;
    await maybeEnqueueInboxDecision(
      db,
      { siteId, threadId: t.id, messageId: m.id },
      { apiKey: 'test-key' },
    );

    let fetchCalls = 0;
    const spyFetch = (async () => {
      fetchCalls++;
      return noiseResponse();
    }) as unknown as typeof fetch;

    await processPendingInboxDecisions({
      limit: 10,
      now: new Date(),
      apiKey: 'test-key',
      fetchImpl: spyFetch,
    });

    expect(fetchCalls).toBe(0);
    const [row] =
      await sql`SELECT status, last_error FROM inbox_thread_decisions WHERE thread_id = ${t.id}`;
    expect(row.status).toBe('skipped');
    expect(row.last_error).toBe('transactional_verification_exempt');
  });
});
