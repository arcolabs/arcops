const DEFAULT_MAX_ATTEMPTS = 2;
const DEFAULT_RETRY_DELAY_MS = 150;
const MAX_RETRY_DELAY_MS = 500;

type ProviderReadFetchOptions = {
  fetchImpl?: (input: string | URL | Request, init?: RequestInit) => Promise<Response>;
  sleep?: (delayMs: number) => Promise<void>;
  maxAttempts?: number;
  retryDelayMs?: number;
  timeoutMs?: number;
};

function requestMethod(input: string | URL | Request, init?: RequestInit): string {
  const inherited = input instanceof Request ? input.method : 'GET';
  return (init?.method ?? inherited).toUpperCase();
}

function retryableTransportError(error: unknown): boolean {
  return (
    error instanceof TypeError ||
    (error instanceof Error && (error.name === 'AbortError' || error.name === 'TimeoutError'))
  );
}

function retryableStatus(status: number): boolean {
  return status === 429 || status >= 500;
}

function retryAfterMs(response: Response, fallbackMs: number): number {
  const value = response.headers.get('retry-after');
  if (!value) return fallbackMs;
  const seconds = Number(value);
  if (Number.isFinite(seconds) && seconds >= 0) {
    return Math.min(seconds * 1_000, MAX_RETRY_DELAY_MS);
  }
  const at = Date.parse(value);
  if (!Number.isNaN(at)) {
    return Math.min(Math.max(at - Date.now(), 0), MAX_RETRY_DELAY_MS);
  }
  return fallbackMs;
}

export async function providerReadFetch(
  input: string | URL | Request,
  init: RequestInit = {},
  options: ProviderReadFetchOptions = {},
): Promise<Response> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const sleep =
    options.sleep ??
    ((delayMs: number) => new Promise<void>((resolve) => setTimeout(resolve, delayMs)));
  const retryDelayMs = Math.min(
    Math.max(options.retryDelayMs ?? DEFAULT_RETRY_DELAY_MS, 0),
    MAX_RETRY_DELAY_MS,
  );
  const readOnly = requestMethod(input, init) === 'GET';
  const requestedAttempts = Math.max(1, options.maxAttempts ?? DEFAULT_MAX_ATTEMPTS);
  const maxAttempts = readOnly ? Math.min(requestedAttempts, DEFAULT_MAX_ATTEMPTS) : 1;

  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      const response = await fetchImpl(input, {
        ...init,
        signal:
          init.signal ?? (options.timeoutMs ? AbortSignal.timeout(options.timeoutMs) : undefined),
      });
      if (attempt === maxAttempts || !retryableStatus(response.status)) return response;
      await response.body?.cancel().catch(() => undefined);
      await sleep(retryAfterMs(response, retryDelayMs));
    } catch (error) {
      if (attempt === maxAttempts || !retryableTransportError(error)) throw error;
      await sleep(retryDelayMs);
    }
  }

  throw new Error('provider_read_retry_exhausted');
}
