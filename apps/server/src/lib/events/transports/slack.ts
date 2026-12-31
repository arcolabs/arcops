import type { OutboundEnvelope, SlackConfig } from '../types';
import { renderSlackMessage } from '../render/slack';
import { assertDeliveryUrlAllowed, urlHost } from '../url-guard';
import { DeliveryFailure } from './failure';

const TIMEOUT_MS = 10_000;

export async function deliverSlack(
  envelope: OutboundEnvelope,
  config: SlackConfig,
  beforePost?: () => Promise<void>,
): Promise<void> {
  await assertDeliveryUrlAllowed(config.webhookUrl);

  await beforePost?.();
  let res: Response;
  try {
    res = await fetch(config.webhookUrl, {
      method: 'POST',
      redirect: 'manual',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(renderSlackMessage(envelope)),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch {
    throw new DeliveryFailure('slack_outcome_unknown_review_before_replay', { retryable: false });
  }

  if (res.status >= 500 || res.status === 408) {
    throw new DeliveryFailure('slack_outcome_unknown_review_before_replay', {
      retryable: false,
      httpStatus: res.status,
    });
  }
  const body = (await res.text().catch(() => '')).slice(0, 1024);
  if (!res.ok) {
    throw new DeliveryFailure(
      `slack rejected host=${urlHost(config.webhookUrl)}: status=${res.status} body=${body}`,
      {
        httpStatus: res.status,
      },
    );
  }
}
