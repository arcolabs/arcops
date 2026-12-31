// Lark renderer for the events subsystem (design §5): renders a Feishu
// interactive card per event family.
//
// Guardrail (unchanged): sender / subject / body excerpt and all customer/event
// strings are UNTRUSTED and are rendered as plain_text only — never lark_md —
// so injected markup/links can never render as a clickable phishing link.
import type { OutboundEnvelope } from '../types';
import { getWebBase, inboxDraftApprovalUrl, inboxThreadUrl, opsIssueUrl } from './links';

const WEB_BASE = getWebBase();
const PREVIEW_MAX = 800; // total body chars surfaced in the card
const PREVIEW_MAX_PARAS = 6; // cap paragraph fields so a long mail can't bloat the card
// Feishu custom bots reject request bodies above 20KB. The inbound card is
// fitted against its serialized UTF-8 size with room left for the
// transport's `timestamp` and `sign` fields (~80 bytes).
export const LARK_REQUEST_MAX_BYTES = 20_000;
const SIGNATURE_RESERVE_BYTES = 200;
const CARD_MAX_BYTES = LARK_REQUEST_MAX_BYTES - SIGNATURE_RESERVE_BYTES;
const SUBJECT_MAX_CHARS = 300;
const SENDER_MAX_CHARS = 200;
const ATTACHMENT_NAME_MAX_CHARS = 80;
const ATTACHMENTS_MAX_LISTED = 10;

function clip(text: string, max: number): string {
  const chars = Array.from(text);
  return chars.length <= max ? text : `${chars.slice(0, max - 1).join('')}…`;
}

export type InboundCardNotice = {
  siteId: number;
  siteDomain: string;
  orgSlug?: string;
  threadId: number;
  fromEmail: string;
  fromName: string | null;
  subject: string;
  snippet: string;
  // Full new content of the mail (quoted history stripped at emit time).
  // Absent on events emitted before full-body cards; those keep the preview.
  body?: string;
  bodyTruncated?: boolean;
  historyStripped?: boolean;
  attachmentNames?: string[];
};

function normalizeBody(text: string): string {
  return text
    .replace(/\r\n?/g, '\n')
    .split(/\n[ \t]*\n+/)
    .map((p) =>
      p
        .split('\n')
        .map((line) => line.replace(/[ \t]{2,}/g, ' ').trim())
        .filter(Boolean)
        .join('\n'),
    )
    .filter(Boolean)
    .join('\n\n');
}

function cardBytes(card: unknown): number {
  return Buffer.byteLength(JSON.stringify(card), 'utf8');
}

type PlainField = { is_short: boolean; text: { tag: 'plain_text'; content: string } };

function plainField(content: string): PlainField {
  return { is_short: false, text: { tag: 'plain_text', content } };
}

function primaryLinkAction(label: string, url: string) {
  return {
    tag: 'action',
    actions: [
      {
        tag: 'button',
        text: { tag: 'plain_text', content: label },
        type: 'primary',
        url,
      },
    ],
  };
}

// Reflow an email body into display paragraphs: split on blank-line paragraph
// breaks, join hard line wraps within a paragraph (email clients wrap at ~78
// cols), then cap to PREVIEW_MAX chars / PREVIEW_MAX_PARAS paragraphs.
function reflowBody(text: string): string[] {
  if (!text) return [];
  const paragraphs = text
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n')
    .split(/\n[ \t]*\n+/)
    .map((p) =>
      p
        .replace(/\s*\n\s*/g, ' ')
        .replace(/[ \t]{2,}/g, ' ')
        .trim(),
    )
    .filter(Boolean);

  const out: string[] = [];
  let used = 0;
  for (const p of paragraphs) {
    if (out.length >= PREVIEW_MAX_PARAS) {
      out.push('…');
      break;
    }
    const remaining = PREVIEW_MAX - used;
    if (remaining <= 1) {
      out.push('…');
      break;
    }
    if (p.length <= remaining) {
      out.push(p);
      used += p.length + 2;
    } else {
      out.push(p.slice(0, remaining - 1).trimEnd() + '…');
      break;
    }
  }
  return out;
}

type InboundCardShape = {
  body: string | null; // null = snippet preview (event without full body)
  truncated: boolean;
  attachments: 'names' | 'count';
  subjectMax: number;
};

function attachmentLine(names: string[], mode: 'names' | 'count'): string {
  if (mode === 'count') return `附件 (${names.length})（在 Arcops 查看）`;
  const listed = names
    .slice(0, ATTACHMENTS_MAX_LISTED)
    .map((x) => clip(x, ATTACHMENT_NAME_MAX_CHARS));
  const more = names.length > listed.length ? ` 等 ${names.length} 个` : '';
  return `附件 (${names.length}): ${listed.join(', ')}${more}（在 Arcops 查看）`;
}

function inboundCard(n: InboundCardNotice, shape: InboundCardShape) {
  const link = inboxThreadUrl(n.orgSlug, n.siteId, n.threadId);
  const sender = clip(
    n.fromName ? `${n.fromName} <${n.fromEmail}>` : n.fromEmail,
    SENDER_MAX_CHARS,
  );

  const fields: PlainField[] = [
    plainField(`From: ${sender}`),
    plainField(`Subject: ${clip(n.subject || '(no subject)', shape.subjectMax)}`),
  ];
  if (shape.body !== null) {
    if (shape.body) fields.push(plainField(`正文:\n${shape.body}`));
    const notes: string[] = [];
    if (n.historyStripped) notes.push('已省略引用的往来邮件');
    if (shape.truncated) notes.push('正文过长，已截断');
    if (notes.length) fields.push(plainField(`（${notes.join('；')}。完整内容请在 Arcops 查看）`));
  } else {
    reflowBody(n.snippet).forEach((para, i) => {
      fields.push(plainField(i === 0 ? `正文: ${para}` : para));
    });
  }
  if (n.attachmentNames?.length) {
    fields.push(plainField(attachmentLine(n.attachmentNames, shape.attachments)));
  }

  return {
    msg_type: 'interactive',
    card: {
      config: { wide_screen_mode: true },
      header: {
        template: 'blue',
        title: { tag: 'plain_text', content: `📬 New email · ${n.siteDomain}` },
      },
      elements: [{ tag: 'div', fields }, primaryLinkAction('Open in Arcops →', link)],
    },
  };
}

function fits(card: unknown): boolean {
  return cardBytes(card) <= CARD_MAX_BYTES;
}

export function buildInboundCard(n: InboundCardNotice) {
  const base: InboundCardShape = {
    body: null,
    truncated: false,
    attachments: 'names',
    subjectMax: SUBJECT_MAX_CHARS,
  };
  if (n.body === undefined) {
    const preview = inboundCard(n, base);
    return fits(preview)
      ? preview
      : inboundCard(n, { ...base, attachments: 'count', subjectMax: 80 });
  }
  const chars = Array.from(normalizeBody(n.body));
  const full = inboundCard(n, {
    ...base,
    body: chars.join(''),
    truncated: n.bodyTruncated === true,
  });
  if (fits(full)) return full;

  // Shrink the body first, then the attachment list, then the subject: the
  // card must always be deliverable.
  for (const relax of [
    { attachments: 'names' as const, subjectMax: SUBJECT_MAX_CHARS },
    { attachments: 'count' as const, subjectMax: SUBJECT_MAX_CHARS },
    { attachments: 'count' as const, subjectMax: 80 },
  ]) {
    const shape = (len: number): InboundCardShape => ({
      ...base,
      ...relax,
      body: chars.slice(0, len).join('').trimEnd(),
      truncated: true,
    });
    if (!fits(inboundCard(n, shape(0)))) continue;
    let lo = 0;
    let hi = chars.length;
    while (lo < hi) {
      const mid = Math.ceil((lo + hi) / 2);
      if (fits(inboundCard(n, shape(mid)))) lo = mid;
      else hi = mid - 1;
    }
    return inboundCard(n, shape(lo));
  }
  return inboundCard(n, {
    ...base,
    body: '',
    truncated: true,
    attachments: 'count',
    subjectMax: 80,
  });
}

function str(v: unknown): string {
  return typeof v === 'string' ? v : '';
}

function num(v: unknown): number | null {
  return typeof v === 'number' && Number.isFinite(v) ? v : null;
}

function formatMoney(amountCents: number | null, currencyRaw: unknown): string {
  const cents = amountCents ?? 0;
  const currency = (str(currencyRaw) || 'usd').toUpperCase();
  const dollars = (cents / 100).toFixed(2);
  return `$${dollars} ${currency}`;
}

function formatPaymentType(productType: unknown): string {
  switch (str(productType)) {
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

function noticeFromEnvelope(envelope: OutboundEnvelope): InboundCardNotice | null {
  const d = envelope.data;
  const threadId = num(d.threadId);
  if (threadId == null || !envelope.site) return null;
  return {
    siteId: envelope.site.id,
    siteDomain: envelope.site.domain,
    orgSlug: envelope.org_slug,
    threadId,
    fromEmail: str(d.fromEmail),
    fromName: typeof d.fromName === 'string' ? d.fromName : null,
    subject: str(d.subject),
    snippet: str(d.snippet),
  };
}

function buildChargeSucceededCard(envelope: OutboundEnvelope) {
  const d = envelope.data;
  const siteSuffix = envelope.site ? ` · ${envelope.site.domain}` : '';
  const amount = formatMoney(num(d.amountCents), d.currency);
  const typeLabel = formatPaymentType(d.productType);
  const customer = str(d.customerEmail) || str(d.customerId) || 'Customer';
  const provider = str(d.provider);

  const fields: PlainField[] = [
    plainField(`Amount: +${amount}`),
    plainField(`Type: ${typeLabel}`),
    plainField(`Customer: ${customer}`),
  ];
  if (provider) fields.push(plainField(`Provider: ${provider}`));

  const elements: unknown[] = [{ tag: 'div', fields }];
  if (envelope.site) {
    elements.push(
      primaryLinkAction(
        'View Revenue in Arcops →',
        `${WEB_BASE}/sites/${envelope.site.id}/revenue`,
      ),
    );
  }

  return {
    msg_type: 'interactive',
    card: {
      config: { wide_screen_mode: true },
      header: {
        template: 'green',
        title: { tag: 'plain_text', content: `💰 New payment · +${amount}${siteSuffix}` },
      },
      elements,
    },
  };
}

function buildRefundOrDisputeCard(envelope: OutboundEnvelope) {
  const d = envelope.data;
  const siteSuffix = envelope.site ? ` · ${envelope.site.domain}` : '';
  const isDispute = envelope.type === 'payments.dispute.created';
  const refunds = Array.isArray(d.refunds) ? (d.refunds as Array<Record<string, unknown>>) : [];
  const refundCents = refunds.reduce((sum, r) => sum + (num(r.amountCents) ?? 0), 0);
  const amount = formatMoney(isDispute ? num(d.amountCents) : refundCents, d.currency);
  const reason =
    str(d.reason) ||
    refunds
      .map((r) => str(r.reason))
      .filter(Boolean)
      .join(', ');

  const fields: PlainField[] = [plainField(`Amount: ${amount}`)];
  if (reason) fields.push(plainField(`Reason: ${reason}`));
  if (str(d.chargeId)) fields.push(plainField(`Charge: ${str(d.chargeId)}`));

  const elements: unknown[] = [{ tag: 'div', fields }];
  if (envelope.site) {
    elements.push(
      primaryLinkAction(
        'View Revenue in Arcops →',
        `${WEB_BASE}/sites/${envelope.site.id}/revenue`,
      ),
    );
  }

  return {
    msg_type: 'interactive',
    card: {
      config: { wide_screen_mode: true },
      header: {
        template: isDispute ? 'red' : 'orange',
        title: {
          tag: 'plain_text',
          content: isDispute
            ? `🚨 Payment dispute · ${amount}${siteSuffix}`
            : `↩️ Refund issued · ${amount}${siteSuffix}`,
        },
      },
      elements,
    },
  };
}

function buildUserCreatedCard(envelope: OutboundEnvelope) {
  const d = envelope.data;
  const siteSuffix = envelope.site ? ` · ${envelope.site.domain}` : '';
  const email = str(d.email);
  const externalId = str(d.external_id);
  const rawCount = typeof d.site_user_count === 'number' ? d.site_user_count : null;
  const formattedCount =
    rawCount !== null && Number.isFinite(rawCount) && rawCount > 0
      ? `#${Math.floor(rawCount).toLocaleString('en-US')}`
      : null;
  const countBadge = formattedCount ? ` (${formattedCount})` : '';

  const fields: PlainField[] = [];
  if (formattedCount) fields.push(plainField(`user_number: ${formattedCount}`));
  if (email) fields.push(plainField(`email: ${email}`));
  if (externalId) fields.push(plainField(`external_id: ${externalId}`));
  if (str(d.visitor_id)) fields.push(plainField(`visitor_id: ${str(d.visitor_id)}`));
  if (fields.length === 0) fields.push(plainField('New user identified on product.'));

  const elements: unknown[] = [{ tag: 'div', fields }];
  if (envelope.site) {
    elements.push(
      primaryLinkAction(
        'View Traffic in Arcops →',
        `${WEB_BASE}/sites/${envelope.site.id}/traffic`,
      ),
    );
  }

  return {
    msg_type: 'interactive',
    card: {
      config: { wide_screen_mode: true },
      header: {
        template: 'turquoise',
        title: {
          tag: 'plain_text',
          content: `👤 New user signup${countBadge} · product.user.created${siteSuffix}`,
        },
      },
      elements,
    },
  };
}

function buildMikaUpdateCard(envelope: OutboundEnvelope) {
  const d = envelope.data;
  const siteSuffix = envelope.site ? ` · ${envelope.site.domain}` : '';
  const workUid = str(d.work_card_uid);
  const title = str(d.title);
  const pageUrl = str(d.target_page_url);
  const actionFamily = str(d.action_family);
  const primaryMetric = str(d.primary_metric);

  const headerTitle =
    envelope.type === 'growth.publish.required'
      ? `🚀 Mika finished coding — ready to publish${siteSuffix}`
      : envelope.type === 'growth.observation.completed'
        ? `📊 Mika observation readback ready${siteSuffix}`
        : `🤖 Mika prepared a task for approval${siteSuffix}`;

  const fields: PlainField[] = [];
  if (title) fields.push(plainField(`Task: ${title}`));
  if (pageUrl) fields.push(plainField(`Target page: ${pageUrl}`));
  if (actionFamily) fields.push(plainField(`Action: ${actionFamily}`));
  if (primaryMetric) fields.push(plainField(`Primary metric: ${primaryMetric}`));
  if (workUid) fields.push(plainField(`Work ID: ${workUid}`));
  if (fields.length === 0) fields.push(plainField(`Event: ${envelope.type}`));

  const elements: unknown[] = [{ tag: 'div', fields }];
  if (envelope.site) {
    const query = workUid ? `?work=${encodeURIComponent(workUid)}` : '';
    elements.push(
      primaryLinkAction('Review with Mika →', `${WEB_BASE}/sites/${envelope.site.id}/work${query}`),
    );
  }

  return {
    msg_type: 'interactive',
    card: {
      config: { wide_screen_mode: true },
      header: {
        template: 'wathet',
        title: { tag: 'plain_text', content: headerTitle },
      },
      elements,
    },
  };
}

function buildSocialDraftCard(envelope: OutboundEnvelope) {
  const siteSuffix = envelope.site ? ` · ${envelope.site.domain}` : '';
  const d = envelope.data;
  const handle = str(d.handle);
  const tweetCount = typeof d.tweet_count === 'number' ? d.tweet_count : 1;
  const hasShowMore = d.has_show_more === true;
  const snippet = str(d.snippet);
  const postUid = str(d.post_uid);
  const previewUrl = str(d.preview_url);

  const fields: PlainField[] = [];
  if (handle) fields.push(plainField(`Account: @${handle.replace(/^@+/, '')}`));
  fields.push(plainField(tweetCount > 1 ? `Thread: ${tweetCount} posts` : 'Single post'));
  if (hasShowMore) fields.push(plainField('Note: Tweet 1 hits "Show more" fold at 390px'));
  if (snippet) fields.push(plainField(`Draft: ${snippet.slice(0, 240)}`));
  if (postUid) fields.push(plainField(`Draft ID: ${postUid}`));

  const elements: unknown[] = [{ tag: 'div', fields }];
  const buttons: unknown[] = [];
  if (envelope.site) {
    buttons.push({
      tag: 'button',
      text: { tag: 'plain_text', content: 'Review X Draft →' },
      type: 'primary',
      url: `${WEB_BASE}/sites/${envelope.site.id}/social`,
    });
  }
  if (previewUrl && previewUrl.startsWith('https://')) {
    buttons.push({
      tag: 'button',
      text: { tag: 'plain_text', content: 'Preview PNG' },
      type: 'default',
      url: previewUrl,
    });
  }
  if (buttons.length > 0) {
    elements.push({ tag: 'action', actions: buttons });
  }

  return {
    msg_type: 'interactive',
    card: {
      config: { wide_screen_mode: true },
      header: {
        template: 'wathet',
        title: { tag: 'plain_text', content: `🐦 Mika prepared an X draft${siteSuffix}` },
      },
      elements,
    },
  };
}

function buildInboxDraftReadyCard(envelope: OutboundEnvelope) {
  const d = envelope.data;
  const siteSuffix = envelope.site ? ` · ${envelope.site.domain}` : '';
  const channel = str(d.channel) || 'email';
  const visibility = str(d.visibility) || 'private';
  const channelLabel =
    channel === 'telegram'
      ? visibility === 'public_group'
        ? 'Telegram · Public Group'
        : 'Telegram · DM'
      : 'Email';
  const customer = str(d.senderHandle) || str(d.fromEmail) || 'Customer';
  const subject = str(d.subject);
  const safetyFlags = Array.isArray(d.safetyFlags)
    ? d.safetyFlags.filter((v): v is string => typeof v === 'string' && v.trim() !== '')
    : [];
  const rawPreview = normalizeBody(str(d.draftPreview) ?? '');
  const threadId = num(d.threadId);
  const siteId = envelope.site?.id ?? num(d.siteId);

  const renderCard = (previewText: string, truncated: boolean) => {
    const fields: PlainField[] = [
      plainField(`Channel: ${channelLabel}`),
      plainField(`Customer: ${clip(customer, SENDER_MAX_CHARS)}`),
    ];
    if (subject) fields.push(plainField(`Subject: ${clip(subject, SUBJECT_MAX_CHARS)}`));
    if (safetyFlags.length > 0) {
      fields.push(plainField(`⚠️ Safety check: ${safetyFlags.join(', ')}`));
    }
    if (previewText) {
      fields.push(plainField(`Draft:\n${truncated ? `${previewText}…` : previewText}`));
    }

    const elements: unknown[] = [{ tag: 'div', fields }];
    if (siteId && threadId) {
      const approvalUrl = inboxDraftApprovalUrl(envelope, siteId, threadId, d.draftId);
      const threadUrl = inboxThreadUrl(envelope, siteId, threadId, d.draftId);
      if (approvalUrl !== threadUrl) {
        elements.push({
          tag: 'action',
          actions: [
            {
              tag: 'button',
              text: { tag: 'plain_text', content: 'Review & Approve' },
              type: 'primary',
              url: approvalUrl,
            },
            {
              tag: 'button',
              text: { tag: 'plain_text', content: 'Open Thread' },
              type: 'default',
              url: threadUrl,
            },
          ],
        });
      } else {
        elements.push(primaryLinkAction('Review & Approve in Arcops', approvalUrl));
      }
    }

    return {
      msg_type: 'interactive',
      card: {
        config: { wide_screen_mode: true },
        header: {
          template: safetyFlags.length > 0 ? 'orange' : 'blue',
          title: {
            tag: 'plain_text',
            content: `✍️ Draft ready for approval${siteSuffix}`,
          },
        },
        elements,
      },
    };
  };

  const full = renderCard(rawPreview, false);
  if (fits(full)) return full;

  const chars = Array.from(rawPreview);
  let lo = 0;
  let hi = chars.length;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (fits(renderCard(chars.slice(0, mid).join('').trimEnd(), true))) lo = mid;
    else hi = mid - 1;
  }
  return renderCard(chars.slice(0, lo).join('').trimEnd(), lo < chars.length);
}

function buildOpsIssueOpenedCard(envelope: OutboundEnvelope) {
  const d = envelope.data;
  const siteSuffix = envelope.site ? ` · ${envelope.site.domain}` : '';
  const severity = str(d.severity) || 'warning';
  const kind = str(d.kind) || 'manual';
  const title = str(d.title) || 'Ops issue opened';
  const summaryText = str(d.summary);
  const issueId = num(d.issue_id);
  const issueUid = str(d.issue_uid);
  const isCritical = severity === 'critical';

  const fields: PlainField[] = [
    plainField(`Severity: ${severity.toUpperCase()} (${kind})`),
    plainField(`Title: ${clip(title, SUBJECT_MAX_CHARS)}`),
  ];
  if (summaryText) {
    fields.push(plainField(`Summary: ${clip(summaryText, 600)}`));
  }
  if (issueId != null) {
    fields.push(plainField(`Issue: #${issueId}${issueUid ? ` (${issueUid})` : ''}`));
  }

  const elements: unknown[] = [{ tag: 'div', fields }];
  const url = opsIssueUrl(envelope, issueId, envelope.site?.id);
  elements.push(primaryLinkAction('Inspect Issue in Arcops →', url));

  return {
    msg_type: 'interactive',
    card: {
      config: { wide_screen_mode: true },
      header: {
        template: isCritical ? 'red' : 'orange',
        title: {
          tag: 'plain_text',
          content: `${isCritical ? '🚨' : '⚠️'} Ops Issue${siteSuffix}`,
        },
      },
      elements,
    },
  };
}

function buildTelegramModerationCard(envelope: OutboundEnvelope) {
  const d = envelope.data;
  const siteSuffix = envelope.site ? ` · ${envelope.site.domain}` : '';
  const action = str(d.action) || 'moderation';
  const kind = str(d.kind) || 'competitor_spam';
  const status = str(d.status) || 'applied';
  const tgUsername = str(d.tgUsername);
  const tgUserId = num(d.tgUserId);
  const chatId = num(d.chatId);
  const threadId = num(d.threadId);
  const siteId = envelope.site?.id ?? num(d.siteId);
  const intent = str(d.decisionIntent);
  const confidence = num(d.decisionConfidence);
  const reason = str(d.reason);
  const excerpt = normalizeBody(str(d.excerpt));
  const actorEmail = str(d.actorEmail);
  const deletedIds = Array.isArray(d.deletedMessageIds)
    ? d.deletedMessageIds.filter((x): x is number => typeof x === 'number' && Number.isFinite(x))
    : [];

  const isRed =
    action === 'delete_and_restrict_24h' ||
    action === 'manual_ban' ||
    action === 'manual_delete_mute';
  const isGreen = action === 'manual_unmute' || action === 'manual_trust';
  const template = isRed ? 'red' : isGreen ? 'green' : 'orange';
  const icon = isRed ? '🛡️' : isGreen ? '✅' : '⚠️';

  const senderLabel = tgUsername
    ? `@${tgUsername.replace(/^@+/, '')}${tgUserId != null ? ` (${tgUserId})` : ''}`
    : tgUserId != null
      ? `user:${tgUserId}`
      : 'unknown';

  const fields: PlainField[] = [
    plainField(`Action: ${action} (${kind}, ${status})`),
    plainField(`User: ${clip(senderLabel, SENDER_MAX_CHARS)}`),
  ];
  if (chatId != null) fields.push(plainField(`Chat ID: ${chatId}`));
  if (intent) {
    const confStr = confidence != null ? ` (${(confidence * 100).toFixed(1)}%)` : '';
    fields.push(plainField(`Decision: ${clip(intent, 120)}${confStr}`));
  }
  if (deletedIds.length > 0) {
    fields.push(plainField(`Deleted messages: ${deletedIds.length}`));
  }
  if (actorEmail) fields.push(plainField(`Actor: ${clip(actorEmail, SENDER_MAX_CHARS)}`));
  if (reason) fields.push(plainField(`Reason: ${clip(reason, 300)}`));
  if (excerpt) fields.push(plainField(`Excerpt:\n${clip(excerpt, PREVIEW_MAX)}`));

  const elements: unknown[] = [{ tag: 'div', fields }];
  if (siteId && threadId) {
    elements.push(
      primaryLinkAction('Open in Arcops →', inboxThreadUrl(envelope, siteId, threadId)),
    );
  }

  return {
    msg_type: 'interactive',
    card: {
      config: { wide_screen_mode: true },
      header: {
        template,
        title: {
          tag: 'plain_text',
          content: `${icon} TG Moderation · ${action}${siteSuffix}`,
        },
      },
      elements,
    },
  };
}

function buildDiscordModerationCard(envelope: OutboundEnvelope) {
  const d = envelope.data;
  const siteSuffix = envelope.site ? ` · ${envelope.site.domain}` : '';
  const action = str(d.action) || 'moderation';
  const kind = str(d.kind) || 'competitor_spam';
  const status = str(d.status) || 'applied';
  const discordUsername = str(d.discordUsername);
  const discordUserId = str(d.discordUserId);
  const channelName = str(d.channelName);
  const channelId = str(d.channelId);
  const threadTitle = str(d.threadTitle);
  const threadId = num(d.threadId);
  const siteId = envelope.site?.id ?? num(d.siteId);
  const intent = str(d.decisionIntent);
  const confidence = num(d.decisionConfidence);
  const reason = str(d.reason);
  const excerpt = normalizeBody(str(d.excerpt));
  const actorEmail = str(d.actorEmail);
  const deletedIds = Array.isArray(d.deletedMessageIds)
    ? d.deletedMessageIds.filter((x): x is string => typeof x === 'string' && x.trim().length > 0)
    : [];

  const isRed =
    action === 'delete_and_timeout_24h' ||
    action === 'delete_thread_and_timeout_24h' ||
    action === 'manual_ban' ||
    action === 'manual_delete_timeout' ||
    action === 'manual_delete_thread';
  const isGreen = action === 'manual_unmute' || action === 'manual_trust';
  const template = isRed ? 'red' : isGreen ? 'green' : 'orange';
  const icon = isRed ? '🛡️' : isGreen ? '✅' : '⚠️';

  const senderLabel = discordUsername
    ? `@${discordUsername.replace(/^@+/, '')}${discordUserId ? ` (${discordUserId})` : ''}`
    : discordUserId
      ? `user:${discordUserId}`
      : 'unknown';

  const fields: PlainField[] = [
    plainField(`Action: ${action} (${kind}, ${status})`),
    plainField(`User: ${clip(senderLabel, SENDER_MAX_CHARS)}`),
  ];
  if (channelName || channelId) {
    const chLabel = channelName
      ? `#${channelName.replace(/^#+/, '')}${channelId ? ` (${channelId})` : ''}`
      : channelId;
    fields.push(plainField(`Channel: ${clip(chLabel, 140)}`));
  }
  if (threadTitle) fields.push(plainField(`Thread: ${clip(threadTitle, SUBJECT_MAX_CHARS)}`));
  if (intent) {
    const confStr = confidence != null ? ` (${(confidence * 100).toFixed(1)}%)` : '';
    fields.push(plainField(`Decision: ${clip(intent, 120)}${confStr}`));
  }
  if (deletedIds.length > 0) {
    fields.push(plainField(`Deleted messages: ${deletedIds.length}`));
  }
  if (actorEmail) fields.push(plainField(`Actor: ${clip(actorEmail, SENDER_MAX_CHARS)}`));
  if (reason) fields.push(plainField(`Reason: ${clip(reason, 300)}`));
  if (excerpt) fields.push(plainField(`Excerpt:\n${clip(excerpt, PREVIEW_MAX)}`));

  const elements: unknown[] = [{ tag: 'div', fields }];
  if (siteId && threadId) {
    elements.push(
      primaryLinkAction('Open in Arcops →', inboxThreadUrl(envelope, siteId, threadId)),
    );
  }

  return {
    msg_type: 'interactive',
    card: {
      config: { wide_screen_mode: true },
      header: {
        template,
        title: {
          tag: 'plain_text',
          content: `${icon} Discord Moderation · ${action}${siteSuffix}`,
        },
      },
      elements,
    },
  };
}

function buildPingCard(envelope: OutboundEnvelope) {
  const siteSuffix = envelope.site ? ` · ${envelope.site.domain}` : '';
  return {
    msg_type: 'interactive',
    card: {
      config: { wide_screen_mode: true },
      header: {
        template: 'green',
        title: { tag: 'plain_text', content: `✅ Arcops notifications connected${siteSuffix}` },
      },
      elements: [
        {
          tag: 'div',
          fields: [
            plainField(
              'Mika will deliver real-time revenue, user signup, customer email, and task notifications to this channel.',
            ),
          ],
        },
        {
          tag: 'note',
          elements: [{ tag: 'plain_text', content: `Event ${envelope.id}` }],
        },
      ],
    },
  };
}

// Pure render: envelope → card, or null when this event needs no card.
export type InboundBody = {
  body: string;
  truncated: boolean;
  historyStripped: boolean;
  attachmentNames: string[];
};

// `inboundBody` is read by the Lark transport from the org-scoped message row
// at delivery time; it is never part of the event payload, so generic webhook
// subscribers keep the snippet-only contract.
export function renderLarkCard(
  envelope: OutboundEnvelope,
  extras?: { inboundBody?: InboundBody | null },
): unknown | null {
  switch (envelope.type) {
    case 'inbox.message.received': {
      const notice = noticeFromEnvelope(envelope);
      if (!notice) return null;
      const full = extras?.inboundBody;
      return buildInboundCard(
        full
          ? {
              ...notice,
              body: full.body,
              bodyTruncated: full.truncated,
              historyStripped: full.historyStripped,
              attachmentNames: full.attachmentNames,
            }
          : notice,
      );
    }
    case 'inbox.draft.ready':
      return buildInboxDraftReadyCard(envelope);
    case 'inbox.telegram.moderation':
      return buildTelegramModerationCard(envelope);
    case 'inbox.discord.moderation':
      return buildDiscordModerationCard(envelope);
    case 'payments.charge.succeeded':
      return buildChargeSucceededCard(envelope);
    case 'payments.refund.created':
    case 'payments.dispute.created':
      return buildRefundOrDisputeCard(envelope);
    case 'product.user.created':
      return buildUserCreatedCard(envelope);
    case 'growth.work.ready':
    case 'growth.publish.required':
    case 'growth.observation.completed':
      return buildMikaUpdateCard(envelope);
    case 'social.draft.ready':
      return buildSocialDraftCard(envelope);
    case 'ops.issue.opened':
      return buildOpsIssueOpenedCard(envelope);
    case 'ping':
      return buildPingCard(envelope);
    default:
      return buildGenericCard(envelope);
  }
}

function buildGenericCard(envelope: OutboundEnvelope) {
  const facts = Object.entries(envelope.data)
    .map(([key, value]) => {
      if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
        return `${key}: ${String(value)}`;
      }
      return null;
    })
    .filter((value): value is string => Boolean(value))
    .slice(0, 8);
  const isAlert = envelope.type === 'revenue.anomaly' || envelope.type === 'billing.payment.failed';
  return {
    msg_type: 'interactive',
    card: {
      config: { wide_screen_mode: true },
      header: {
        template: isAlert ? 'orange' : 'blue',
        title: {
          tag: 'plain_text',
          content: `${isAlert ? '⚠️ ' : ''}${envelope.type}${envelope.site ? ` · ${envelope.site.domain}` : ''}`,
        },
      },
      elements: [
        {
          tag: 'div',
          fields: (facts.length > 0
            ? facts
            : ['Arcops emitted this event without displayable fields.']
          ).map((content) => plainField(content)),
        },
        {
          tag: 'note',
          elements: [{ tag: 'plain_text', content: `Event ${envelope.id}` }],
        },
      ],
    },
  };
}
