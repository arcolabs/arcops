// External id minting for the events subsystem. Split from emit.ts so both
// the emit path AND request-scoped code (TenantDB verbs, API routes) can mint
// ids without importing the emit module (which itself imports tenant.ts —
// a cycle).
import crypto from 'crypto';

const BASE62 = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz';

function base62(buf: Buffer): string {
  let out = '';
  for (const b of buf) out += BASE62[b % 62];
  return out;
}

export function newEventUid(): string {
  return 'evt_' + base62(crypto.randomBytes(16));
}

export function newEndpointUid(): string {
  return 'we_' + base62(crypto.randomBytes(16));
}
