import { isNonPublicIpLiteral } from '@/lib/events/url-guard';

const COUNTRY_CODE_MAP: Record<string, string> = {
  US: 'United States',
  USA: 'United States',
  UK: 'United Kingdom',
  GB: 'United Kingdom',
  CA: 'Canada',
  AU: 'Australia',
  DE: 'Germany',
  FR: 'France',
  ES: 'Spain',
  IT: 'Italy',
  NL: 'Netherlands',
  BR: 'Brazil',
  MX: 'Mexico',
  JP: 'Japan',
  KR: 'South Korea',
  IN: 'India',
  SG: 'Singapore',
  IE: 'Ireland',
  SE: 'Sweden',
  CH: 'Switzerland',
  PL: 'Poland',
};

const LANGUAGE_CODE_MAP: Record<string, string> = {
  en: 'English',
  es: 'Spanish',
  fr: 'French',
  de: 'German',
  it: 'Italian',
  nl: 'Dutch',
  pt: 'Portuguese',
  'pt-br': 'Portuguese',
  ja: 'Japanese',
  ko: 'Korean',
  zh: 'Chinese (Simplified)',
  pl: 'Polish',
  sv: 'Swedish',
};

export function resolveSeoLocationAndLanguage(
  country?: string | null,
  language?: string | null,
): { locationName: string; languageName: string } {
  const rawCountry = country?.trim() || 'US';
  const upperCountry = rawCountry.toUpperCase();
  const locationName = COUNTRY_CODE_MAP[upperCountry] ?? rawCountry;

  const rawLanguage = language?.trim() || 'en';
  const lowerLanguage = rawLanguage.toLowerCase();
  const languageName = LANGUAGE_CODE_MAP[lowerLanguage] ?? rawLanguage;

  return { locationName, languageName };
}

const PUBLIC_HOSTNAME_RE =
  /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;
const IPV4_RE = /^\d{1,3}(?:\.\d{1,3}){3}$/;
const BLOCKED_INTERNAL_SUFFIXES = [
  '.localhost',
  '.local',
  '.internal',
  '.lan',
  '.home',
  '.arpa',
  '.intranet',
] as const;

export function normalizeAndValidatePublicHostname(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  if (raw.includes('/') || raw.includes('\\') || raw.includes('..') || /\s/.test(raw)) {
    return null;
  }
  const lower = raw.trim().toLowerCase().replace(/\.+$/, '');
  if (!lower || lower.length > 253) return null;
  if (lower === 'localhost' || IPV4_RE.test(lower) || isNonPublicIpLiteral(lower)) {
    return null;
  }
  if (BLOCKED_INTERNAL_SUFFIXES.some((suffix) => lower.endsWith(suffix))) {
    return null;
  }
  if (!PUBLIC_HOSTNAME_RE.test(lower)) {
    return null;
  }
  return lower;
}
