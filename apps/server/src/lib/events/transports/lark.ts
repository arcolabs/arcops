// lark transport (design §5): posts the rendered Feishu card to the endpoint's
// custom-bot webhook. Adopts notifyLarkInbound's delivery contract — custom
// bots answer HTTP 200 even on logical failure (keyword / signature / schema),
// so a `code !== 0` body is a delivery failure the runner retries — with the
// plain_text guardrail intact (untrusted content never renders as lark_md).
//
import { createHmac } from 'node:crypto';

import { TenantDB } from '@/lib/db/tenant';
import { notificationAttachmentNames, notificationBody } from '@/lib/inbox-notification-body';

import type { OutboundEnvelope, LarkConfig } from '../types';
import { renderLarkCard, type InboundBody } from '../render/lark';
import { assertDeliveryUrlAllowed, urlHost } from '../url-guard';
import { DeliveryFailure } from './failure';

const TIMEOUT_MS = 10_000;

// The full body is read here, org-scoped, rather than carried in the event:
// generic webhook subscribers keep the snippet-only payload. Any read failure
// degrades to the snippet preview instead of failing the delivery.
async function loadInboundBody(envelope: OutboundEnvelope): Promise<InboundBody | null> {
  const messageId = envelope.data.messageId;
  if (envelope.type !== 'inbox.message.received' || typeof messageId !== 'number') return null;
  try {
    const source = await TenantDB.forOrg(envelope.org_id).inboundMessageNotificationSource(
      messageId,
    );
    if (!source || (source.bodyText === null && source.bodyHtml === null)) return null;
    const { body, truncated, historyStripped } = notificationBody({
      text: source.bodyText,
      html: source.bodyHtml,
    });
    return {
      body,
      truncated,
      historyStripped,
      attachmentNames: notificationAttachmentNames(source.attachments),
    };
  } catch (err) {
    console.error(
      `[events/lark] full body unavailable for ${envelope.id}, using snippet: ${(err as Error).message}`,
    );
    return null;
  }
}

export async function deliverLark(envelope: OutboundEnvelope, config: LarkConfig): Promise<void> {
  const inboundBody = await loadInboundBody(envelope);
  const card = renderLarkCard(envelope, { inboundBody }) as Record<string, unknown>;

  await assertDeliveryUrlAllowed(config.webhookUrl);

  let res: Response;
  try {
    res = await fetch(config.webhookUrl, {
      method: 'POST',
      redirect: 'manual',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(config.secret ? withSignature(card, config.secret) : card),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch (err) {
    throw new DeliveryFailure(
      `lark fetch failed host=${urlHost(config.webhookUrl)}: ${(err as Error).message}`,
    );
  }

  const bodyText = (await res.text().catch(() => '')).slice(0, 1024);
  let code: number | undefined;
  let msg: string | undefined;
  try {
    const j = JSON.parse(bodyText) as { code?: number; msg?: string };
    code = j.code;
    msg = j.msg;
  } catch {
    // Non-JSON body — judged on http status alone below.
  }
  if (!res.ok || (typeof code === 'number' && code !== 0)) {
    throw new DeliveryFailure(
      `lark rejected host=${urlHost(config.webhookUrl)}: code=${code} msg=${msg}`,
      { httpStatus: res.status },
    );
  }
}

function withSignature(card: Record<string, unknown>, secret: string): Record<string, unknown> {
  const timestamp = Math.floor(Date.now() / 1000).toString();
  const sign = createHmac('sha256', `${timestamp}\n${secret}`).update('').digest('base64');
  return { timestamp, sign, ...card };
}
