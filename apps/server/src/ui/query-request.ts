export class QueryRequestError extends Error {
  readonly status: number;
  readonly body: unknown;
  readonly requestId: string | null;

  constructor(status: number, message: string, body: unknown, requestId: string | null = null) {
    super(message);
    this.name = 'QueryRequestError';
    this.status = status;
    this.body = body;
    this.requestId = requestId;
  }
}

function errorMessage(body: unknown, fallback: string): string {
  if (!body || typeof body !== 'object') return fallback;
  const record = body as {
    message?: unknown;
    error?: unknown | { message?: unknown };
  };
  if (typeof record.error === 'string') return record.error;
  if (record.error && typeof record.error === 'object') {
    const nested = record.error as { message?: unknown };
    if (typeof nested.message === 'string') return nested.message;
  }
  if (typeof record.message === 'string') return record.message;
  return fallback;
}

export function requestFallbackMessage(status: number): string {
  if (status === 401) return 'Your session has expired. Sign in again.';
  if (status === 403) return 'You do not have permission to perform this action.';
  if (status === 404) return 'This item is no longer available.';
  if (status === 409) return 'This change conflicts with the current data. Refresh and try again.';
  if (status === 429) return 'Arcops is receiving too many requests. Try again shortly.';
  return 'Arcops could not complete this request. Try again.';
}

let explicitShareToken: string | null = null;

export function setActiveShareReportToken(token: string | null): void {
  explicitShareToken = token ? token.trim() || null : null;
}

function resolveAmbientShareToken(): string | null {
  if (explicitShareToken) return explicitShareToken;
  if (typeof window === 'undefined') return null;
  const match = /^\/s\/([^/?#]+)/.exec(window.location.pathname);
  if (!match?.[1]) return null;
  try {
    return decodeURIComponent(match[1]);
  } catch {
    return match[1];
  }
}

export async function apiFetch<T>(input: string, init: RequestInit = {}): Promise<T> {
  const shareToken = resolveAmbientShareToken();
  const response = await fetch(input, {
    ...init,
    credentials: 'include',
    headers: {
      ...(init.body ? { 'content-type': 'application/json' } : {}),
      ...(shareToken ? { 'x-arcops-share-token': shareToken } : {}),
      ...init.headers,
    },
  });
  const body = (await response.json().catch(() => null)) as T | unknown;
  if (!response.ok) {
    const bodyRequestId =
      body &&
      typeof body === 'object' &&
      'request_id' in body &&
      typeof (body as { request_id?: unknown }).request_id === 'string'
        ? (body as { request_id: string }).request_id
        : null;
    throw new QueryRequestError(
      response.status,
      errorMessage(body, requestFallbackMessage(response.status)),
      body,
      response.headers.get('x-request-id') ?? bodyRequestId,
    );
  }
  return body as T;
}
