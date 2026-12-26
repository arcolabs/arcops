type ErrorWithCause = {
  code?: unknown;
  message?: unknown;
  cause?: unknown;
};

function errorChain(err: unknown): ErrorWithCause[] {
  const chain: ErrorWithCause[] = [];
  const seen = new Set<unknown>();
  let current = err;

  while (current && typeof current === 'object' && !seen.has(current)) {
    seen.add(current);
    chain.push(current as ErrorWithCause);
    current = (current as ErrorWithCause).cause;
  }

  return chain;
}

export function isExpectedMissingRelation(err: unknown, relation: string): boolean {
  return errorChain(err).some(
    (candidate) =>
      candidate.code === '42P01' &&
      typeof candidate.message === 'string' &&
      candidate.message.includes(relation),
  );
}
