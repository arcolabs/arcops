import { DeliveryFailure } from './failure';

export async function verifyLarkResponse(res: Response, host: string) {
  if (res.status >= 500 || res.status === 408) {
    throw new DeliveryFailure('lark_outcome_unknown_review_before_replay', {
      retryable: false,
      httpStatus: res.status,
    });
  }
  const bodyText = (await res.text().catch(() => '')).slice(0, 1024);
  let code: number | undefined;
  let msg: string | undefined;
  try {
    const j = JSON.parse(bodyText) as { code?: number; msg?: string };
    code = j.code;
    msg = j.msg;
  } catch {
    // A successful HTTP status alone cannot confirm acceptance.
  }
  if (res.ok && typeof code !== 'number') {
    throw new DeliveryFailure('lark_outcome_unknown_review_before_replay', {
      retryable: false,
      httpStatus: res.status,
    });
  }
  if (!res.ok || (typeof code === 'number' && code !== 0)) {
    throw new DeliveryFailure(`lark rejected host=${host}: code=${code} msg=${msg}`, {
      httpStatus: res.status,
    });
  }
}
