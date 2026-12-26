import { createHash } from 'node:crypto';

// The one canonical hex sha256 helper. It previously had three near-identical
// local copies (employee-runtime/store, employee-control/dispatcher,
// github-app).
export function sha256Hex(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

// Deterministic key-sorted JSON with undefined-valued keys dropped. This is
// the hashing canonical form for evidence/spend payloads (it lives here
// because spend.ts and store.ts must share it without an import cycle).
// Note: distinct from lib/idempotency.ts's same-named helper, which keeps
// undefined keys (different fingerprint semantics for the request layer).
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  const object = value as Record<string, unknown>;
  return `{${Object.keys(object)
    .filter((key) => object[key] !== undefined)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${canonicalJson(object[key])}`)
    .join(',')}}`;
}
