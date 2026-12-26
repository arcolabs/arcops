/**
 * The one place that turns an instant into a UTC calendar day.
 *
 * Eight modules each reimplemented this as `value.toISOString().slice(0, 10)`
 * behind their own name (`utcDay`, `dateOnly`, `fmtDate`, `isoDate`, ...). Same
 * rule, eight copies, which is exactly how two surfaces start bucketing the same
 * event into different days - a comparability bug no type can catch, because
 * every copy is individually correct.
 *
 * The rule: a day is the UTC calendar day of the instant, formatted YYYY-MM-DD.
 * It is deliberately UTC and not local time, because the rollups (`daily_stats`),
 * the range windows (`utcCalendarWindow`) and the evidence labels all join on
 * these keys, and a local-time day would shift under DST.
 */
export function utcDayKey(value: Date | string | number): string {
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) {
    throw new Error(`utcDayKey: not a valid instant (${String(value)})`);
  }
  return date.toISOString().slice(0, 10);
}
