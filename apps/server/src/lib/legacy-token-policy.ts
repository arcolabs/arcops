const SUNSET_ENV = 'LEGACY_TOKEN_SUNSET_AT';

export type LegacyTokenSunsetPolicy = {
  configured: boolean;
  invalid: boolean;
  sunsetAt: Date | null;
  accepted: boolean;
};

export function legacyTokenSunsetPolicy(
  now = new Date(),
  rawValue = process.env[SUNSET_ENV],
): LegacyTokenSunsetPolicy {
  const raw = rawValue?.trim();
  if (!raw) return { configured: false, invalid: false, sunsetAt: null, accepted: true };
  const timestamp = Date.parse(raw);
  if (!Number.isFinite(timestamp)) {
    return { configured: true, invalid: true, sunsetAt: null, accepted: false };
  }
  const sunsetAt = new Date(timestamp);
  return { configured: true, invalid: false, sunsetAt, accepted: now.getTime() < timestamp };
}

export function legacyTokensAccepted(now = new Date()): boolean {
  return legacyTokenSunsetPolicy(now).accepted;
}

export { SUNSET_ENV as LEGACY_TOKEN_SUNSET_ENV };
