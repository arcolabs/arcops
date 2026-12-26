export class ProviderResponseTooLargeError extends Error {
  constructor(public readonly maxBytes: number) {
    super(`Provider response exceeded the ${maxBytes}-byte limit.`);
    this.name = 'ProviderResponseTooLargeError';
  }
}

export async function readBoundedResponseText(
  response: Response,
  maxBytes: number,
): Promise<string> {
  const declared = Number(response.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > maxBytes) {
    try {
      await response.body?.cancel();
    } catch {
      // The cap is authoritative even if the transport cannot be cancelled.
    }
    throw new ProviderResponseTooLargeError(maxBytes);
  }
  if (!response.body) {
    const bytes = Buffer.from(await response.arrayBuffer());
    if (bytes.length > maxBytes) throw new ProviderResponseTooLargeError(maxBytes);
    return bytes.toString('utf8');
  }

  const reader = response.body.getReader();
  const chunks: Buffer[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maxBytes) {
        await reader.cancel();
        throw new ProviderResponseTooLargeError(maxBytes);
      }
      chunks.push(Buffer.from(value));
    }
  } finally {
    try {
      reader.releaseLock();
    } catch {
      // The stream may already have released its lock after cancellation.
    }
  }
  return Buffer.concat(chunks).toString('utf8');
}

export async function readBoundedJson(response: Response, maxBytes: number): Promise<unknown> {
  const text = await readBoundedResponseText(response, maxBytes);
  if (!text) return null;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return null;
  }
}
