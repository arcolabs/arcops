// Shared failure type for transports. The runner records httpStatus verbatim
// (design §4: CF may eat 502/504 bodies — last_http_status is the diagnostic
// source of truth) and retries unless the failure is flagged non-retryable
// (config gaps a human must fix; replay re-arms the row afterwards).
export class DeliveryFailure extends Error {
  httpStatus?: number;
  retryable: boolean;

  constructor(message: string, opts: { httpStatus?: number; retryable?: boolean } = {}) {
    super(message);
    this.name = 'DeliveryFailure';
    this.httpStatus = opts.httpStatus;
    this.retryable = opts.retryable ?? true;
  }
}
