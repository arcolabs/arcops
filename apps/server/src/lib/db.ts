import { sql } from 'drizzle-orm';

export { db } from '@/db/client';

// Postgres won't take `${jsArray}::int[]` — the sql template expands the
// array into a row constructor `($1, $2, …)` which pg then refuses to
// cast to int[]. Build an explicit `ARRAY[$1, $2, …]` instead. Trusts
// that the caller passes a non-empty array of integers.
export function intArray(ids: readonly number[]) {
  return sql`ARRAY[${sql.join(
    ids.map((i) => sql`${i}`),
    sql`, `,
  )}]::int[]`;
}

export function textArray(strs: readonly string[]) {
  return sql`ARRAY[${sql.join(
    strs.map((s) => sql`${s}`),
    sql`, `,
  )}]::text[]`;
}
