import { APIError } from 'better-auth/api';

export const DISPOSABLE_EMAIL_ERROR_CODE = 'DISPOSABLE_EMAIL_NOT_ALLOWED';
export const DISPOSABLE_EMAIL_ERROR_MESSAGE = 'Disposable email addresses are not supported.';

export const DISPOSABLE_EMAIL_DOMAINS: ReadonlySet<string> = new Set([
  'guerrillamail.com',
  'guerrillamailblock.com',
  'guerrillamail.net',
  'guerrillamail.org',
  'guerrillamail.biz',
  'guerrillamail.de',
  'guerrillamail.info',
  'sharklasers.com',
  'grr.la',
  'pokemail.net',
  'spam4.me',
  'euploading.com',
  'mailinator.com',
  'tempmail.com',
  'temp-mail.org',
  '10minutemail.com',
  'yopmail.com',
  'trashmail.com',
  'dispostable.com',
  'maildrop.cc',
  'getnada.com',
  'mohmal.com',
  'throwawaymail.com',
  'fakeinbox.com',
  'mailnesia.com',
  'mintemail.com',
  'tempr.email',
  'discard.email',
  'burnermail.io',
]);

export function createDisposableEmailError(): APIError {
  return new APIError('BAD_REQUEST', {
    code: DISPOSABLE_EMAIL_ERROR_CODE,
    message: DISPOSABLE_EMAIL_ERROR_MESSAGE,
  });
}

/**
 * Extracts and normalizes the domain part of an email address (trimmed,
 * lowercased, trailing dots stripped). Returns null if malformed.
 */
export function extractNormalizedEmailDomain(email: string): string | null {
  const normalized = email.trim().toLowerCase();
  const atIndex = normalized.lastIndexOf('@');
  if (atIndex <= 0 || atIndex !== normalized.indexOf('@')) return null;

  const domain = normalized.slice(atIndex + 1).replace(/\.+$/, '');
  if (!domain || domain.startsWith('.') || domain.includes('..') || /\s/.test(domain)) {
    return null;
  }
  return domain;
}

/**
 * Returns true if the email address belongs to a blocked disposable/burner
 * email domain or any subdomain thereof (e.g. `foo.guerrillamail.com`).
 */
export function isDisposableEmail(email: string): boolean {
  const domain = extractNormalizedEmailDomain(email);
  if (!domain) return false;

  if (DISPOSABLE_EMAIL_DOMAINS.has(domain)) return true;

  let dotIndex = domain.indexOf('.');
  while (dotIndex !== -1) {
    const parent = domain.slice(dotIndex + 1);
    if (DISPOSABLE_EMAIL_DOMAINS.has(parent)) return true;
    dotIndex = domain.indexOf('.', dotIndex + 1);
  }
  return false;
}

/**
 * Rejects new signups using disposable email domains with HTTP 400 while
 * allowing pre-existing accounts to continue signing in via OTP.
 */
export async function assertAllowedOtpEmail(
  email: string,
  hasExistingUserByEmail: (normalizedEmail: string) => Promise<boolean>,
): Promise<void> {
  if (!isDisposableEmail(email)) return;
  const normalized = email.trim().toLowerCase();
  if (await hasExistingUserByEmail(normalized)) return;
  throw createDisposableEmailError();
}

/**
 * Rejects brand-new user creation (Email OTP, Google OAuth, GitHub OAuth, etc.)
 * when the email belongs to a disposable domain.
 */
export function assertAllowedNewUserEmail(email: string | null | undefined): void {
  if (typeof email === 'string' && isDisposableEmail(email)) {
    throw createDisposableEmailError();
  }
}
