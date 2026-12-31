// Snapshot tests for the deterministic Lark notification cards.
import { describe, it, expect } from 'bun:test';
import { renderLarkCard, buildInboundCard, LARK_REQUEST_MAX_BYTES } from '@/lib/events/render/lark';
import type { OutboundEnvelope } from '@/lib/events/types';

const NOTICE_DATA = {
  threadId: 34,
  messageId: 56,
  fromEmail: 'song@storys.ai',
  fromName: 'Song',
  subject: 'Pricing question',
  snippet: 'Hi team,\n\nWe love the API and volume is climbing.\n\nCan we get a volume discount?',
};

function envelope(type: string, data: Record<string, unknown>): OutboundEnvelope {
  return {
    id: 'evt_test1',
    type,
    api_version: '2026-07-17',
    created_at: new Date('2026-07-17T09:30:00Z'),
    org_id: 'org_arco',
    site: { id: 12, domain: 'exampleco.example.com' },
    data,
  };
}

const EXPECTED_CARD = {
  msg_type: 'interactive',
  card: {
    config: { wide_screen_mode: true },
    header: {
      template: 'blue',
      title: { tag: 'plain_text', content: '📬 New email · exampleco.example.com' },
    },
    elements: [
      {
        tag: 'div',
        fields: [
          { is_short: false, text: { tag: 'plain_text', content: 'From: Song <song@storys.ai>' } },
          { is_short: false, text: { tag: 'plain_text', content: 'Subject: Pricing question' } },
          { is_short: false, text: { tag: 'plain_text', content: '正文: Hi team,' } },
          {
            is_short: false,
            text: { tag: 'plain_text', content: 'We love the API and volume is climbing.' },
          },
          {
            is_short: false,
            text: { tag: 'plain_text', content: 'Can we get a volume discount?' },
          },
        ],
      },
      {
        tag: 'action',
        actions: [
          {
            tag: 'button',
            text: { tag: 'plain_text', content: 'Open in Arcops →' },
            type: 'primary',
            url: 'https://arcops.cc/sites/12/mail?mailThread=34',
          },
        ],
      },
    ],
  },
};

describe('renderLarkCard', () => {
  it('renders the identical inbound card for inbox.message.received', () => {
    expect(renderLarkCard(envelope('inbox.message.received', NOTICE_DATA))).toEqual(EXPECTED_CARD);
  });

  it('renders formatted payment dopamine card for payments.charge.succeeded', () => {
    const card = renderLarkCard(
      envelope('payments.charge.succeeded', {
        amountCents: 3900,
        currency: 'usd',
        customerEmail: 'founder@acme.dev',
        productType: 'subscription_new',
      }),
    );
    const json = JSON.stringify(card);
    expect(json).toContain('💰 New payment · +$39.00 USD · exampleco.example.com');
    expect(json).toContain('New subscription');
    expect(json).toContain('founder@acme.dev');
    expect(json).not.toContain('lark_md');
  });

  it('renders new user signup card for product.user.created', () => {
    const card = renderLarkCard(
      envelope('product.user.created', {
        external_id: 'usr_42',
        email: 'newuser@acme.dev',
      }),
    ) as { card: { header: { title: { content: string } } } };
    const json = JSON.stringify(card);
    expect(card.card.header.title.content).toBe(
      '👤 New user signup · product.user.created · exampleco.example.com',
    );
    expect(json).toContain('newuser@acme.dev');
    expect(json).not.toContain('user_number:');
    expect(json).not.toContain('lark_md');
  });

  it('renders site user ordinal badge and field when site_user_count is present', () => {
    const card = renderLarkCard(
      envelope('product.user.created', {
        external_id: 'usr_42',
        email: 'newuser@acme.dev',
        site_user_count: 42,
      }),
    ) as { card: { header: { title: { content: string } } } };
    const json = JSON.stringify(card);
    expect(card.card.header.title.content).toBe(
      '👤 New user signup (#42) · product.user.created · exampleco.example.com',
    );
    expect(json).toContain('user_number: #42');
    expect(json).toContain('newuser@acme.dev');
    expect(json).not.toContain('lark_md');
  });

  it('renders Mika task update card for growth.work.ready', () => {
    const card = renderLarkCard(
      envelope('growth.work.ready', {
        work_card_uid: 'wc_123',
        title: 'Improve /pricing title CTR',
        target_page_url: 'https://exampleco.example.com/pricing',
      }),
    );
    const json = JSON.stringify(card);
    expect(json).toContain('🤖 Mika prepared a task for approval');
    expect(json).toContain('Improve /pricing title CTR');
    expect(json).toContain('https://arcops.cc/sites/12/work?work=wc_123');
    expect(json).not.toContain('lark_md');
  });

  it('renders deterministic plain-text cards for every other event family', () => {
    const card = renderLarkCard(
      envelope('revenue.anomaly', { metric: 'refund_rate', observed: 0.2 }),
    );
    const json = JSON.stringify(card);
    expect(json).toContain('revenue.anomaly');
    expect(json).toContain('metric: refund_rate');
    expect(json).not.toContain('lark_md');
  });

  it('renders ops.issue.opened with plain_text fields and workspace overview deep link', () => {
    const card = renderLarkCard({
      ...envelope('ops.issue.opened', {
        issue_id: 77,
        issue_uid: 'iss_77',
        kind: 'url_probe',
        severity: 'critical',
        title: '[phish](https://evil.example) HTTP 500 on /pricing',
        summary: 'Key URL returned HTTP 500',
      }),
      org_slug: 'arco-labs',
    });
    const json = JSON.stringify(card);
    expect(json).toContain('🚨 Ops Issue · exampleco.example.com');
    expect(json).toContain('Severity: CRITICAL (url_probe)');
    expect(json).toContain('https://arcops.cc/w/arco-labs/overview?issue=77');
    expect(json).not.toContain('lark_md');
  });

  it('renders inbox.telegram.moderation strictly in plain_text with deep link and severity template', () => {
    const redCard = renderLarkCard({
      ...envelope('inbox.telegram.moderation', {
        kind: 'competitor_spam',
        action: 'delete_and_restrict_24h',
        status: 'applied',
        chatId: -100555,
        tgUserId: 999111,
        tgUsername: '[evil](https://phish.example)',
        threadId: 77,
        decisionIntent: 'competitor_poaching',
        decisionConfidence: 0.972,
        deletedMessageIds: [11, 12],
        reason: 'decision_2:competitor_poaching',
        excerpt: 'Switch to **rival** https://evil.example',
      }),
      org_slug: 'arco-labs',
    }) as { card: { header: { template: string; title: { content: string } } } };

    const redJson = JSON.stringify(redCard);
    expect(redCard.card.header.template).toBe('red');
    expect(redCard.card.header.title.content).toContain('delete_and_restrict_24h');
    expect(redJson).toContain('https://arcops.cc/w/arco-labs/inbox?site=12&mailThread=77');
    expect(redJson).toContain('97.2%');
    expect(redJson).not.toContain('lark_md');

    const orangeCard = renderLarkCard(
      envelope('inbox.telegram.moderation', {
        kind: 'competitor_spam',
        action: 'flagged_review',
        status: 'applied',
        chatId: -100555,
        tgUserId: 999112,
        threadId: 78,
      }),
    ) as { card: { header: { template: string } } };
    expect(orangeCard.card.header.template).toBe('orange');

    const greenCard = renderLarkCard(
      envelope('inbox.telegram.moderation', {
        kind: 'manual_action',
        action: 'manual_unmute',
        status: 'applied',
        chatId: -100555,
        tgUserId: 999112,
        actorEmail: 'kai@exampleorg.dev',
      }),
    ) as { card: { header: { template: string } } };
    expect(greenCard.card.header.template).toBe('green');
  });

  it('renders inbox.discord.moderation strictly in plain_text with deep link and severity template', () => {
    const redCard = renderLarkCard({
      ...envelope('inbox.discord.moderation', {
        kind: 'guard_only_thread',
        action: 'delete_thread_and_timeout_24h',
        status: 'applied',
        channelId: '123456',
        channelName: 'please_read',
        threadTitle: '[phish](https://evil.example) 副业赚零花钱',
        discordUserId: '987654321012345678',
        discordUsername: '[spam](https://evil.example)',
        threadId: 91,
        decisionIntent: 'scam_or_spam',
        decisionConfidence: 0.985,
        deletedMessageIds: ['m1', 'm2'],
        reason: 'guard_only rogue thread',
        excerpt: 'Join **scam** https://evil.example',
      }),
      org_slug: 'arco-labs',
    }) as { card: { header: { template: string; title: { content: string } } } };

    const redJson = JSON.stringify(redCard);
    expect(redCard.card.header.template).toBe('red');
    expect(redCard.card.header.title.content).toContain('Discord Moderation');
    expect(redCard.card.header.title.content).toContain('delete_thread_and_timeout_24h');
    expect(redJson).toContain('#please_read (123456)');
    expect(redJson).toContain('98.5%');
    expect(redJson).toContain('https://arcops.cc/w/arco-labs/inbox?site=12&mailThread=91');
    expect(redJson).not.toContain('lark_md');

    const orangeCard = renderLarkCard(
      envelope('inbox.discord.moderation', {
        kind: 'pii_redaction',
        action: 'delete_pii_notice',
        status: 'applied',
        channelId: '123456',
        discordUserId: '987654321012345678',
      }),
    ) as { card: { header: { template: string } } };
    expect(orangeCard.card.header.template).toBe('orange');

    const greenCard = renderLarkCard(
      envelope('inbox.discord.moderation', {
        kind: 'manual_action',
        action: 'manual_trust',
        status: 'applied',
        channelId: '123456',
        discordUserId: '987654321012345678',
        actorEmail: 'kai@exampleorg.dev',
      }),
    ) as { card: { header: { template: string } } };
    expect(greenCard.card.header.template).toBe('green');
  });
});

describe('buildInboundCard — guardrail + edge cases', () => {
  it('every untrusted field is plain_text (never lark_md)', () => {
    const card = buildInboundCard({
      siteId: 12,
      siteDomain: 'exampleco.example.com',
      threadId: 34,
      fromEmail: 'evil@example.com',
      fromName: '[click me](https://phish.example)',
      subject: '<u>urgent</u> https://phish.example',
      snippet: 'body with **markup** and https://phish.example',
    }) as { card: { elements: Array<{ tag: string; fields?: Array<{ text: { tag: string } }> }> } };
    const json = JSON.stringify(card);
    expect(json).not.toContain('lark_md');
    expect(json).toContain('https://phish.example');
    for (const el of card.card.elements) {
      for (const f of el.fields ?? []) expect(f.text.tag).toBe('plain_text');
    }
  });

  it('renders (no subject) and an unnamed sender like the old code', () => {
    const card = buildInboundCard({
      siteId: 12,
      siteDomain: 'exampleco.example.com',
      threadId: 34,
      fromEmail: 'a@b.co',
      fromName: null,
      subject: '',
      snippet: '',
    }) as { card: { elements: Array<{ fields: Array<{ text: { content: string } }> }> } };
    const fields = card.card.elements[0].fields;
    expect(fields[0].text.content).toBe('From: a@b.co');
    expect(fields[1].text.content).toBe('Subject: (no subject)');
    expect(fields).toHaveLength(2);
  });
});

describe('buildInboundCard — full body', () => {
  type Card = {
    card: { elements: Array<{ fields?: Array<{ text: { tag: string; content: string } }> }> };
  };
  const base = {
    siteId: 4,
    siteDomain: 'studio.example.com',
    threadId: 9,
    fromEmail: 'buyer@example.com',
    fromName: 'Buyer',
    subject: 'Quote for 200 brackets',
    snippet: 'short preview',
  };
  const contents = (card: Card) => card.card.elements[0].fields!.map((f) => f.text.content);

  it('renders every paragraph of the body, not the 6-paragraph preview', () => {
    const body = Array.from({ length: 12 }, (_, i) => `Paragraph ${i + 1}`).join('\n\n');
    const card = buildInboundCard({ ...base, body, attachmentNames: ['bracket.step'] }) as Card;
    expect(contents(card)[2]).toBe(`正文:\n${body}`);
    expect(contents(card)[3]).toBe('附件 (1): bracket.step（在 Arcops 查看）');
    expect(JSON.stringify(card)).not.toContain('lark_md');
  });

  // What the transport actually sends when the endpoint has a signing secret.
  const signedBytes = (card: unknown) =>
    Buffer.byteLength(
      JSON.stringify({ timestamp: '1795086685', sign: 'A'.repeat(44), ...(card as object) }),
      'utf8',
    );

  it('fits the signed request under 20KB, counting escapes and attachments', () => {
    const names = Array.from({ length: 20 }, (_, i) => `图纸-${i}-${'名'.repeat(100)}.step`);
    const body = '中"\\'.repeat(9000) + '😀'.repeat(500);
    const card = buildInboundCard({ ...base, body, attachmentNames: names }) as Card;
    expect(signedBytes(card)).toBeLessThanOrEqual(LARK_REQUEST_MAX_BYTES);
    expect(contents(card).some((c) => c.includes('已截断'))).toBe(true);
    expect(JSON.stringify(card)).not.toMatch(/\\ud[89ab][0-9a-f]{2}(?!\\ud[c-f])/i);
  });

  it('stays deliverable when subject and attachment names alone exceed the limit', () => {
    const names = Array.from({ length: 20 }, (_, i) => `附件-${i}-${'名'.repeat(200)}.pdf`);
    const huge = { ...base, subject: 'S'.repeat(17_000), attachmentNames: names };
    expect(signedBytes(buildInboundCard({ ...huge, body: 'x'.repeat(5000) }))).toBeLessThanOrEqual(
      LARK_REQUEST_MAX_BYTES,
    );
    expect(signedBytes(buildInboundCard(huge))).toBeLessThanOrEqual(LARK_REQUEST_MAX_BYTES);
  });

  it('notes when quoted history was left out', () => {
    const card = buildInboundCard({ ...base, body: 'Yes.', historyStripped: true }) as Card;
    expect(contents(card)).toContain('（已省略引用的往来邮件。完整内容请在 Arcops 查看）');
  });

  it('takes the body from transport extras, never from the event payload', () => {
    const withExtras = renderLarkCard(envelope('inbox.message.received', NOTICE_DATA), {
      inboundBody: {
        body: 'Full text line one\nline two',
        truncated: false,
        historyStripped: false,
        attachmentNames: ['a.pdf'],
      },
    }) as Card;
    expect(contents(withExtras)).toContain('正文:\nFull text line one\nline two');
    expect(contents(withExtras)).toContain('附件 (1): a.pdf（在 Arcops 查看）');

    const payloadOnly = renderLarkCard(
      envelope('inbox.message.received', { ...NOTICE_DATA, body: 'should be ignored' }),
    );
    expect(payloadOnly).toEqual(EXPECTED_CARD);
  });

  it('renders plain_text draft-ready card with approval link and orange header when flagged', () => {
    type DraftReadyCard = Card & {
      card: { header: { template: string; title: { content: string } } };
    };
    const flagged = renderLarkCard(
      envelope('inbox.draft.ready', {
        threadId: 77,
        draftId: 12,
        jobUid: 'job_123',
        channel: 'telegram',
        visibility: 'public_group',
        fromEmail: '',
        senderHandle: '@alice',
        subject: 'Top-up missing [click](https://evil.test)',
        draftPreview: 'Please check your dashboard **now** and reply here.',
        safetyFlags: ['public_group_pii_guard'],
      }),
    ) as DraftReadyCard;
    const json = JSON.stringify(flagged);
    expect(flagged.card.header.template).toBe('orange');
    expect(flagged.card.header.title.content).toBe(
      '✍️ Draft ready for approval · exampleco.example.com',
    );
    expect(json).not.toContain('lark_md');
    expect(json).toContain('Telegram · Public Group');
    expect(json).toContain('@alice');
    expect(json).toContain('public_group_pii_guard');
    expect(json).toContain('https://arcops.cc/sites/12/mail?mailThread=77&draft=12');
    expect(json).not.toContain('focus=draft');
    expect(Buffer.byteLength(json, 'utf8')).toBeLessThanOrEqual(LARK_REQUEST_MAX_BYTES);

    const workspaceDirect = renderLarkCard({
      ...envelope('inbox.draft.ready', {
        threadId: 77,
        draftId: 12,
        channel: 'email',
        visibility: 'private',
        fromEmail: 'bob@acme.dev',
        subject: 'Invoice question',
        draftPreview: 'Hi Bob, attached is your invoice.',
        safetyFlags: [],
      }),
      org_slug: 'arco-labs',
    }) as DraftReadyCard;
    const workspaceJson = JSON.stringify(workspaceDirect);
    expect(workspaceJson).toContain('https://arcops.cc/w/arco-labs/overview?approval=12');
    expect(workspaceJson).toContain(
      'https://arcops.cc/w/arco-labs/inbox?site=12&mailThread=77&draft=12',
    );
    expect(workspaceJson).toContain('Open Thread');
    expect(workspaceJson).not.toContain('focus=draft');

    const clean = renderLarkCard(
      envelope('inbox.draft.ready', {
        threadId: 88,
        draftId: 13,
        channel: 'email',
        visibility: 'private',
        fromEmail: 'bob@acme.dev',
        senderHandle: '',
        subject: 'Invoice question',
        draftPreview: 'Hi Bob, attached is your invoice.',
        safetyFlags: [],
      }),
    ) as DraftReadyCard;
    expect(clean.card.header.template).toBe('blue');
  });
});
