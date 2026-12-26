import { describe, expect, it } from 'bun:test';

import { renderSlackMessage } from '@/lib/events/render/slack';
import type { OutboundEnvelope } from '@/lib/events/types';

function envelope(type: string, data: Record<string, unknown>): OutboundEnvelope {
  return {
    id: 'evt_test1',
    type,
    api_version: '2026-07-17',
    created_at: new Date('2026-08-04T09:30:00Z'),
    org_id: 'org_arco',
    site: { id: 12, domain: 'exampleco.example.com' },
    data,
  };
}

describe('renderSlackMessage', () => {
  it('renders untrusted inbox content as plain_text only', () => {
    const message = renderSlackMessage(
      envelope('inbox.message.received', {
        threadId: 34,
        fromEmail: 'evil@example.com',
        subject: '<https://phish.example|urgent>',
        snippet: '**click** https://phish.example',
      }),
    );
    const json = JSON.stringify(message);
    expect(json).toContain('inbox.message.received');
    expect(json).toContain('plain_text');
    expect(json).toContain('https://arcops.cc/sites/12/mail?mailThread=34');
    expect(json).not.toContain('mrkdwn');
  });

  it('renders payment dopamine block for payments.charge.succeeded', () => {
    const message = renderSlackMessage(
      envelope('payments.charge.succeeded', {
        amountCents: 3900,
        currency: 'usd',
        customerEmail: 'founder@acme.dev',
        productType: 'subscription_new',
      }),
    );
    const json = JSON.stringify(message);
    expect(json).toContain('💰 New payment · +$39.00 USD · exampleco.example.com');
    expect(json).toContain('New subscription');
    expect(json).toContain('founder@acme.dev');
    expect(json).not.toContain('mrkdwn');
  });

  it('renders primitive facts for deterministic operational events', () => {
    const message = renderSlackMessage(
      envelope('revenue.anomaly', {
        metric: 'refund_rate',
        observed: 0.2,
      }),
    );
    expect(JSON.stringify(message)).toContain('metric: refund_rate');
  });

  it('renders site user ordinal for product.user.created when present', () => {
    const message = renderSlackMessage(
      envelope('product.user.created', {
        external_id: 'usr_42',
        email: 'newuser@acme.dev',
        site_user_count: 42,
      }),
    );
    const header = message.blocks[0] as { type?: string; text?: { type?: string; text?: string } };
    const body = message.blocks[1] as { type?: string; text?: { type?: string; text?: string } };
    expect(message.text).toContain('(#42)');
    expect(header.type).toBe('header');
    expect(header.text?.type).toBe('plain_text');
    expect(header.text?.text).toContain('(#42)');
    expect(body.text?.type).toBe('plain_text');
    expect(body.text?.text).toContain('User #: #42');
    expect(JSON.stringify(message)).not.toContain('mrkdwn');
  });

  it('renders inbox.draft.ready with plain_text summary and approval URL', () => {
    const message = renderSlackMessage(
      envelope('inbox.draft.ready', {
        threadId: 55,
        channel: 'telegram',
        visibility: 'public_group',
        fromEmail: '',
        senderHandle: '@alice',
        subject: 'Need help with task',
        draftPreview: 'Your job failed due to invalid image dimensions.',
        safetyFlags: ['draft_length_exceeds_4000'],
      }),
    );
    const json = JSON.stringify(message);
    expect(json).toContain('✍️ Draft ready for approval · exampleco.example.com');
    expect(json).toContain('Telegram · Public Group');
    expect(json).toContain('@alice');
    expect(json).toContain('draft_length_exceeds_4000');
    expect(json).toContain('https://arcops.cc/sites/12/mail?mailThread=55');
    expect(json).not.toContain('focus=draft');
    expect(json).not.toContain('mrkdwn');

    const workspaceMessage = renderSlackMessage({
      ...envelope('inbox.draft.ready', {
        threadId: 55,
        draftId: 19,
        channel: 'email',
        visibility: 'private',
        fromEmail: 'alice@example.com',
        subject: 'Invoice request',
        draftPreview: 'Please find your invoice attached.',
        safetyFlags: [],
      }),
      org_slug: 'arco-labs',
    });
    expect(JSON.stringify(workspaceMessage)).toContain(
      'https://arcops.cc/w/arco-labs/overview?approval=19',
    );
    expect(JSON.stringify(workspaceMessage)).not.toContain('focus=draft');

    const emailMessage = renderSlackMessage(
      envelope('inbox.draft.ready', {
        threadId: 56,
        channel: 'email',
        visibility: 'private',
        fromEmail: 'alice@example.com',
        senderHandle: '',
        subject: 'Invoice request',
        draftPreview: 'Please find your invoice attached.',
        safetyFlags: [],
      }),
    );
    const emailJson = JSON.stringify(emailMessage);
    expect(emailJson).toContain('Email');
    expect(emailJson).toContain('Customer: alice@example.com');
    expect(emailJson).not.toContain('mrkdwn');
  });

  it('renders ops.issue.opened with plain_text and workspace overview deep link', () => {
    const message = renderSlackMessage({
      ...envelope('ops.issue.opened', {
        issue_id: 77,
        kind: 'url_probe',
        severity: 'critical',
        title: '<https://evil.example|HTTP 500>',
        summary: 'Key URL returned HTTP 500',
      }),
      org_slug: 'arco-labs',
    });
    const json = JSON.stringify(message);
    expect(json).toContain('🚨 Ops Issue · exampleco.example.com');
    expect(json).toContain('Severity: CRITICAL (url_probe)');
    expect(json).toContain('https://arcops.cc/w/arco-labs/overview?issue=77');
    expect(json).not.toContain('mrkdwn');
  });
});
