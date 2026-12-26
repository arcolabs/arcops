export function deriveSiteTaskPrefix(
  siteName?: string | null,
  siteDomain?: string | null,
  fallback = 'OPS',
): string {
  const cleanName = (siteName ?? '').replace(/[^A-Za-z0-9]/g, '');
  if (cleanName.length >= 3) {
    return cleanName.slice(0, 3).toUpperCase();
  }
  const domainRoot = (siteDomain ?? '').split('.')[0]?.replace(/[^A-Za-z0-9]/g, '') ?? '';
  if (domainRoot.length >= 3) {
    return domainRoot.slice(0, 3).toUpperCase();
  }
  const combined = (cleanName || domainRoot).toUpperCase();
  if (combined.length >= 2) {
    return combined;
  }
  return fallback;
}

export function formatMikaTaskKey(
  id: number,
  siteName?: string | null,
  siteDomain?: string | null,
  fallback = 'OPS',
): string {
  return `${deriveSiteTaskPrefix(siteName, siteDomain, fallback)}-${id}`;
}

export function formatShortUidTaskKey(
  uid: string,
  siteName?: string | null,
  siteDomain?: string | null,
  fallback = 'SEO',
): string {
  const prefix = deriveSiteTaskPrefix(siteName, siteDomain, fallback);
  const rawSuffix = uid
    .replace(/^(?:gwc_|oop_|opp_|mtask_|[a-z]{2,6}_)/i, '')
    .replace(/[^A-Za-z0-9]/g, '')
    .slice(0, 4)
    .toUpperCase();
  return `${prefix}-${rawSuffix || '0000'}`;
}

export type ParsedMikaTaskRef = {
  prefix: string | null;
  id: number;
};

export function parseMikaTaskRef(ref: string | null | undefined): ParsedMikaTaskRef | null {
  if (!ref) return null;
  const trimmed = ref.trim();
  const prefixedMatch = /^([A-Za-z0-9]{2,8})-(\d+)$/.exec(trimmed);
  if (prefixedMatch) {
    const id = Number(prefixedMatch[2]);
    if (!Number.isSafeInteger(id) || id <= 0) return null;
    return { prefix: prefixedMatch[1]!.toUpperCase(), id };
  }
  const numericMatch = /^#?(\d+)$/.exec(trimmed);
  if (numericMatch) {
    const id = Number(numericMatch[1]);
    if (!Number.isSafeInteger(id) || id <= 0) return null;
    return { prefix: null, id };
  }
  return null;
}

export function parseMikaTaskIdFromRef(ref: string | null | undefined): number | null {
  return parseMikaTaskRef(ref)?.id ?? null;
}

export function matchesMikaTaskRefPrefix(
  parsed: ParsedMikaTaskRef,
  siteName?: string | null,
  siteDomain?: string | null,
  fallback = 'OPS',
): boolean {
  if (!parsed.prefix) return true;
  return deriveSiteTaskPrefix(siteName, siteDomain, fallback) === parsed.prefix;
}

export type A2aTaskState = 'submitted' | 'working' | 'input-required' | 'completed' | 'canceled';

export function mikaTaskStatusToA2aState(status: string): A2aTaskState {
  switch (status) {
    case 'todo':
      return 'submitted';
    case 'in_progress':
      return 'working';
    case 'needs_review':
      return 'input-required';
    case 'done':
      return 'completed';
    case 'canceled':
    default:
      return 'canceled';
  }
}
