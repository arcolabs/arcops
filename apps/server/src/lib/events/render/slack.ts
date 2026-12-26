import type { OutboundEnvelope } from '../types';
import { getWebBase, inboxDraftApprovalUrl, inboxThreadUrl, opsIssueUrl } from './links';

const WEB_BASE = getWebBase();

function stringValue(value: unknown): string | null {
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  return null;
}

function numberValue(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function formatMoney(amountCents: number | null, currencyRaw: unknown): string {
  const cents = amountCents ?? 0;
  const currency = (stringValue(currencyRaw) || 'usd').toUpperCase();
  return `$${(cents / 100).toFixed(2)} ${currency}`;
}

function formatPaymentType(productType: unknown): string {
  switch (stringValue(productType)) {
    case 'subscription_new':
      return 'New subscription';
    case 'subscription_renewal':
      return 'Subscription renewal';
    case 'subscription_proration':
      return 'Subscription upgrade';
    case 'topup':
      return 'Credits top-up';
    case 'one_off':
      return 'One-time payment';
    default:
      return 'Payment';
  }
}

function formatOrdinalCount(value: unknown): string | null {
  const rawCount = numberValue(value);
  return rawCount !== null && Number.isFinite(rawCount) && rawCount > 0
    ? `#${Math.floor(rawCount).toLocaleString('en-US')}`
    : null;
}

function headerText(envelope: OutboundEnvelope): string {
  const siteLabel = envelope.site?.domain ? ` · ${envelope.site.domain}` : '';
  switch (envelope.type) {
    case 'payments.charge.succeeded': {
      const amount = formatMoney(numberValue(envelope.data.amountCents), envelope.data.currency);
      return `💰 New payment · +${amount}${siteLabel}`;
    }
    case 'payments.refund.created':
      return `↩️ Refund issued${siteLabel}`;
    case 'payments.dispute.created':
      return `🚨 Payment dispute${siteLabel}`;
    case 'product.user.created': {
      const formattedCount = formatOrdinalCount(envelope.data.site_user_count);
      return `👤 New user signup${formattedCount ? ` (${formattedCount})` : ''}${siteLabel}`;
    }
    case 'inbox.message.received':
      return `📬 New email · inbox.message.received${siteLabel}`;
    case 'inbox.draft.ready':
      return `✍️ Draft ready for approval${siteLabel}`;
    case 'growth.work.ready':
      return `🤖 Mika prepared a task for approval${siteLabel}`;
    case 'growth.publish.required':
      return `🚀 Mika finished coding — ready to publish${siteLabel}`;
    case 'growth.observation.completed':
      return `📊 Mika observation readback ready${siteLabel}`;
    case 'social.draft.ready':
      return `🐦 Mika prepared an X draft${siteLabel}`;
    case 'ops.issue.opened': {
      const severity = stringValue(envelope.data.severity) || 'warning';
      return `${severity === 'critical' ? '🚨' : '⚠️'} Ops Issue${siteLabel}`;
    }
    case 'ping':
      return `✅ Arcops notifications connected${siteLabel}`;
    default:
      return `${envelope.type}${siteLabel}`;
  }
}

function summary(envelope: OutboundEnvelope): string {
  const d = envelope.data;
  if (envelope.type === 'inbox.message.received') {
    const sender = stringValue(d.fromEmail) ?? 'Unknown sender';
    const subject = stringValue(d.subject) || '(no subject)';
    const snippet = stringValue(d.snippet);
    return [
      `From: ${sender}`,
      `Subject: ${subject}`,
      snippet ? `Preview: ${snippet.slice(0, 800)}` : null,
    ]
      .filter(Boolean)
      .join('\n');
  }

  if (envelope.type === 'inbox.draft.ready') {
    const channel = stringValue(d.channel) ?? 'email';
    const visibility = stringValue(d.visibility) ?? 'private';
    const channelLabel =
      channel === 'telegram'
        ? visibility === 'public_group'
          ? 'Telegram · Public Group'
          : 'Telegram · DM'
        : 'Email';
    const customer =
      stringValue(d.senderHandle)?.trim() || stringValue(d.fromEmail)?.trim() || 'Customer';
    const subject = stringValue(d.subject);
    const preview = stringValue(d.draftPreview);
    const safetyFlags = Array.isArray(d.safetyFlags)
      ? d.safetyFlags.filter((v): v is string => typeof v === 'string' && v.trim() !== '')
      : [];
    return [
      `Channel: ${channelLabel}`,
      `Customer: ${customer}`,
      subject ? `Subject: ${subject}` : null,
      safetyFlags.length > 0 ? `Safety check: ${safetyFlags.join(', ')}` : null,
      preview ? `Draft: ${preview.slice(0, 600)}` : null,
    ]
      .filter(Boolean)
      .join('\n');
  }

  if (envelope.type === 'payments.charge.succeeded') {
    const amount = formatMoney(numberValue(d.amountCents), d.currency);
    const typeLabel = formatPaymentType(d.productType);
    const customer = stringValue(d.customerEmail) ?? stringValue(d.customerId) ?? 'Customer';
    return [`Amount: +${amount}`, `Type: ${typeLabel}`, `Customer: ${customer}`].join('\n');
  }

  if (envelope.type === 'product.user.created') {
    const email = stringValue(d.email);
    const externalId = stringValue(d.external_id);
    const formattedCount = formatOrdinalCount(d.site_user_count);
    return (
      [
        formattedCount ? `User #: ${formattedCount}` : null,
        email ? `Email: ${email}` : null,
        externalId ? `User ID: ${externalId}` : null,
      ]
        .filter(Boolean)
        .join('\n') || 'New user identified on product.'
    );
  }

  if (
    envelope.type === 'growth.work.ready' ||
    envelope.type === 'growth.publish.required' ||
    envelope.type === 'growth.observation.completed'
  ) {
    const title = stringValue(d.title);
    const pageUrl = stringValue(d.target_page_url);
    const workUid = stringValue(d.work_card_uid);
    return (
      [
        title ? `Task: ${title}` : null,
        pageUrl ? `Page: ${pageUrl}` : null,
        workUid ? `Work ID: ${workUid}` : null,
      ]
        .filter(Boolean)
        .join('\n') || `Event: ${envelope.type}`
    );
  }

  if (envelope.type === 'social.draft.ready') {
    const handle = stringValue(d.handle);
    const tweetCount = numberValue(d.tweet_count) ?? 1;
    const hasShowMore = d.has_show_more === true;
    const snippet = stringValue(d.snippet);
    const postUid = stringValue(d.post_uid);
    return [
      handle ? `Account: @${handle.replace(/^@+/, '')}` : null,
      tweetCount > 1 ? `Thread: ${tweetCount} posts` : 'Single post',
      hasShowMore ? 'Note: Tweet 1 hits "Show more" fold at 390px' : null,
      snippet ? `Draft: ${snippet.slice(0, 240)}` : null,
      postUid ? `Draft ID: ${postUid}` : null,
    ]
      .filter(Boolean)
      .join('\n');
  }

  if (envelope.type === 'ops.issue.opened') {
    const severity = stringValue(d.severity) || 'warning';
    const kind = stringValue(d.kind) || 'manual';
    const title = stringValue(d.title) || 'Ops issue opened';
    const summaryText = stringValue(d.summary);
    const issueId = numberValue(d.issue_id);
    return [
      `Severity: ${severity.toUpperCase()} (${kind})`,
      `Title: ${title.slice(0, 300)}`,
      summaryText ? `Summary: ${summaryText.slice(0, 600)}` : null,
      issueId != null ? `Issue: #${issueId}` : null,
    ]
      .filter(Boolean)
      .join('\n');
  }

  if (envelope.type === 'ping') {
    return 'Mika will deliver real-time revenue, user signup, customer email, and task notifications to this channel.';
  }

  const facts = Object.entries(d)
    .map(([key, value]) => {
      const rendered = stringValue(value);
      return rendered == null ? null : `${key}: ${rendered}`;
    })
    .filter((value): value is string => Boolean(value))
    .slice(0, 8);
  return facts.length > 0
    ? facts.join('\n')
    : 'Arcops emitted this event without displayable fields.';
}

function actionButton(envelope: OutboundEnvelope): { label: string; url: string } | null {
  if (!envelope.site) return null;
  const siteId = envelope.site.id;
  if (envelope.type === 'inbox.message.received' && typeof envelope.data.threadId === 'number') {
    return {
      label: 'Open in Arcops',
      url: inboxThreadUrl(envelope, siteId, envelope.data.threadId),
    };
  }
  if (envelope.type === 'inbox.draft.ready' && typeof envelope.data.threadId === 'number') {
    return {
      label: 'Review & Approve in Arcops',
      url: inboxDraftApprovalUrl(envelope, siteId, envelope.data.threadId, envelope.data.draftId),
    };
  }
  if (
    envelope.type === 'payments.charge.succeeded' ||
    envelope.type === 'payments.refund.created' ||
    envelope.type === 'payments.dispute.created'
  ) {
    return {
      label: 'View Revenue in Arcops',
      url: `${WEB_BASE}/sites/${siteId}/revenue`,
    };
  }
  if (envelope.type === 'product.user.created') {
    return {
      label: 'View Traffic in Arcops',
      url: `${WEB_BASE}/sites/${siteId}/traffic`,
    };
  }
  if (
    envelope.type === 'growth.work.ready' ||
    envelope.type === 'growth.publish.required' ||
    envelope.type === 'growth.observation.completed'
  ) {
    const workUid = stringValue(envelope.data.work_card_uid);
    const query = workUid ? `?work=${encodeURIComponent(workUid)}` : '';
    return {
      label: 'Review with Mika',
      url: `${WEB_BASE}/sites/${siteId}/work${query}`,
    };
  }
  if (envelope.type === 'social.draft.ready') {
    return {
      label: 'Review X Draft',
      url: `${WEB_BASE}/sites/${siteId}/social`,
    };
  }
  if (envelope.type === 'ops.issue.opened') {
    return {
      label: 'Inspect Issue in Arcops',
      url: opsIssueUrl(envelope, envelope.data.issue_id, siteId),
    };
  }
  return null;
}

export function renderSlackMessage(envelope: OutboundEnvelope) {
  const title = headerText(envelope);
  const blocks: Array<Record<string, unknown>> = [
    {
      type: 'header',
      text: {
        type: 'plain_text',
        text: title.slice(0, 150),
        emoji: false,
      },
    },
    {
      type: 'section',
      text: { type: 'plain_text', text: summary(envelope).slice(0, 3000), emoji: false },
    },
  ];

  const previewUrl =
    envelope.type === 'social.draft.ready' ? stringValue(envelope.data.preview_url) : null;
  if (previewUrl && previewUrl.startsWith('https://')) {
    blocks.push({
      type: 'image',
      image_url: previewUrl,
      alt_text: 'X post preview',
    });
  }

  blocks.push({
    type: 'context',
    elements: [{ type: 'plain_text', text: `Event ${envelope.id}`, emoji: false }],
  });

  const action = actionButton(envelope);
  if (action) {
    blocks.push({
      type: 'actions',
      elements: [
        {
          type: 'button',
          text: { type: 'plain_text', text: action.label, emoji: false },
          url: action.url,
        },
      ],
    });
  }

  return { text: title, blocks };
}
