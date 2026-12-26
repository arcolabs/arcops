import { jsonError } from './api-error';

const MUTATING_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

/**
 * Emergency operator fence used during a key rollback. It deliberately lives
 * at the auth wrapper boundary so both browser sessions and org API keys stop
 * before any credential mutation handler can run. System rotation scripts use
 * the database directly and are therefore still able to drain the old/new
 * key references while this fence is enabled.
 */
export function credentialWritesFrozen(): boolean {
  return process.env.CREDENTIAL_WRITES_FROZEN === '1';
}

export function blockCredentialWrites(req: { method?: string }, res: any): boolean {
  if (!credentialWritesFrozen() || !MUTATING_METHODS.has(String(req.method || ''))) return false;
  jsonError(res, {
    code: 'credential_writes_frozen',
    message: 'Credential writes are temporarily frozen for an operator maintenance window.',
    httpStatus: 503,
  });
  return true;
}
