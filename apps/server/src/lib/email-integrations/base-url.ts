import { EmailIntegrationError } from './contracts';

type RequestLike = {
  socket?: { encrypted?: boolean };
  headers?: Record<string, unknown>;
};

function parseBaseUrl(value: string, source: string, requireHttps = false): string {
  try {
    const url = new URL(value);
    if (!['http:', 'https:'].includes(url.protocol)) throw new Error('unsupported protocol');
    if (requireHttps && url.protocol !== 'https:') throw new Error('https required');
    if (url.username || url.password) throw new Error('credentials are not allowed');
    if ((url.pathname && url.pathname !== '/') || url.search || url.hash) {
      throw new Error('origin URL required');
    }
    return url.origin;
  } catch {
    throw new EmailIntegrationError(
      'email_base_url_invalid',
      `${source} must be an absolute${requireHttps ? ' HTTPS' : ' HTTP(S)'} URL.`,
      500,
    );
  }
}

export function emailAppBaseUrl(req: RequestLike): string {
  const configured = process.env.BETTER_AUTH_URL?.trim();
  if (configured) {
    return parseBaseUrl(configured, 'BETTER_AUTH_URL', process.env.NODE_ENV === 'production');
  }

  if (process.env.NODE_ENV === 'production') {
    throw new EmailIntegrationError(
      'email_base_url_missing',
      'BETTER_AUTH_URL must be configured in production.',
      500,
    );
  }

  const proto = String(
    req.headers?.['x-forwarded-proto'] ?? (req.socket?.encrypted ? 'https' : 'http'),
  )
    .split(',')[0]
    .trim()
    .toLowerCase();
  const host = String(req.headers?.['x-forwarded-host'] ?? req.headers?.host ?? 'localhost:8080')
    .split(',')[0]
    .trim();
  return parseBaseUrl(`${proto}://${host}`, 'request origin');
}

export function emailProviderWebhookBaseUrl(req: RequestLike): string {
  const configured = process.env.EMAIL_WEBHOOK_BASE_URL?.trim();
  if (configured) {
    return parseBaseUrl(
      configured,
      'EMAIL_WEBHOOK_BASE_URL',
      process.env.NODE_ENV === 'production',
    );
  }
  if (process.env.NODE_ENV === 'production') {
    throw new EmailIntegrationError(
      'email_webhook_base_url_missing',
      'EMAIL_WEBHOOK_BASE_URL must be configured in production.',
      500,
    );
  }
  return emailAppBaseUrl(req);
}
