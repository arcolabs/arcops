// src/lib/db/internal.ts
// Shared helpers for the lib/db domain modules, split out of tenant.ts.
// Not a public surface: only sibling modules under lib/db/ import from here.
// The raw db client may NOT be imported here (ESLint tenant guard); the db
// handle and org-scoped helpers arrive via TenantScope from tenant.ts.

import { sql, type SQL, type SQLWrapper } from 'drizzle-orm';
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js';
import type * as schema from '@/db/schema';
import type { TenantDB } from './tenant';
import { utcDayKey } from '@/lib/utc-day';

// Raw Drizzle client handle, typed via the schema (never via
// '@/db/client', which is banned outside tenant.ts by the tenant-guard
// ESLint rule) so transaction callbacks keep their original inference.
export type RawDb = PostgresJsDatabase<typeof schema>;

// Tenant scope threaded into every domain function: what the former
// TenantDB methods read via `this`. The helper implementations stay in
// tenant.ts (the sole module allowed to touch the raw client).
export interface TenantScope {
  orgId: string;
  // The facade instance. Cross-method calls go through it so the
  // original dynamic dispatch (this.X(...)) keeps working when a
  // caller monkey-patches an instance method.
  self: TenantDB;
  db: RawDb;
  exec<T = any>(query: SQL): Promise<T[]>;
  lockSiteInOrg(tx: any, siteId: number): Promise<void>;
  assertSiteInOrg(siteId: number): Promise<void>;
}

export function reasoningRunIsLive(status: SQLWrapper, leaseExpiresAt: SQLWrapper, now: Date): SQL {
  return sql`(${status} IN ('claimed', 'running') AND ${leaseExpiresAt} > ${timestamptzParam(now)})`;
}

export function reasoningRunIsPendingOrLive(
  status: SQLWrapper,
  leaseExpiresAt: SQLWrapper,
  now: Date,
): SQL {
  return sql`(${status} = 'queued' OR ${reasoningRunIsLive(status, leaseExpiresAt, now)})`;
}

export class TenantError extends Error {
  constructor(
    public readonly httpStatus: number,
    public readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'TenantError';
  }
}

export function utcDay(value: Date): string {
  return utcDayKey(value);
}

export function timestamptzParam(value: Date): SQL {
  // Raw SQL fragments do not inherit a Drizzle timestamp column encoder.
  // Bind an ISO string and cast explicitly so postgres.js never receives an
  // untyped Date parameter (Bun 1.3 rejects that during Bind encoding).
  return sql`${value.toISOString()}::timestamptz`;
}

export const BOOTSTRAP_PENDING = () =>
  new TenantError(
    503,
    'tenant_bootstrap_pending',
    'Tenant schema not yet migrated (M2/M3 window pending).',
  );

// Translate a Postgres "schema object missing/unknown" error - the shape a
// pre-M2/M3 deployment raises when a tenant table or column is absent - into
// the explicit bootstrap-pending 503. 42P01 = undefined_table, 42703 =
// undefined_column (e.g. sites.org_id absent pre-0020, legacy_token_org absent
// pre-0021). Always throws (never returns); non-schema errors are rethrown
// verbatim so genuine failures still surface as 500, not a masked 503.
export function translateSchemaDrift(err: any): never {
  if (err?.code === '42P01' || err?.code === '42703') throw BOOTSTRAP_PENDING();
  throw err;
}
