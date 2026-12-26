export type PlatformAccessGrantKind = 'internal' | 'complimentary';

export interface PlatformAccessGrant {
  grantUid: string;
  kind: PlatformAccessGrantKind;
  startsAt: Date;
  expiresAt: Date;
}

export interface PlatformAccessGrantPeriod {
  start: Date;
  end: Date;
}

function daysInUtcMonth(year: number, month: number): number {
  return new Date(Date.UTC(year, month + 1, 0)).getUTCDate();
}

function addUtcMonthsClamped(anchor: Date, months: number): Date {
  const targetMonth = anchor.getUTCMonth() + months;
  const year = anchor.getUTCFullYear() + Math.floor(targetMonth / 12);
  const month = ((targetMonth % 12) + 12) % 12;
  const day = Math.min(anchor.getUTCDate(), daysInUtcMonth(year, month));
  return new Date(
    Date.UTC(
      year,
      month,
      day,
      anchor.getUTCHours(),
      anchor.getUTCMinutes(),
      anchor.getUTCSeconds(),
      anchor.getUTCMilliseconds(),
    ),
  );
}

export function platformAccessGrantIsActive(
  grant: PlatformAccessGrant | null,
  now: Date = new Date(),
): grant is PlatformAccessGrant {
  return grant !== null && grant.startsAt <= now && grant.expiresAt > now;
}

// Complimentary access exposes a subscription-shaped monthly period without
// pretending a Stripe billing period exists. Its windows are anchored to the
// explicit grant start and clipped by expiry.
export function platformAccessGrantPeriod(
  grant: PlatformAccessGrant,
  now: Date = new Date(),
): PlatformAccessGrantPeriod | null {
  if (!platformAccessGrantIsActive(grant, now)) return null;
  const monthDistance =
    (now.getUTCFullYear() - grant.startsAt.getUTCFullYear()) * 12 +
    now.getUTCMonth() -
    grant.startsAt.getUTCMonth();
  let index = Math.max(0, monthDistance);
  let start = addUtcMonthsClamped(grant.startsAt, index);
  if (start > now) {
    index = Math.max(0, index - 1);
    start = addUtcMonthsClamped(grant.startsAt, index);
  }
  const monthlyEnd = addUtcMonthsClamped(grant.startsAt, index + 1);
  const end = grant.expiresAt < monthlyEnd ? grant.expiresAt : monthlyEnd;
  return end > now && end > start ? { start, end } : null;
}
