import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js';
import type { PgTransaction } from 'drizzle-orm/pg-core';
import type { ExtractTablesWithRelations } from 'drizzle-orm';
import type * as schema from './schema';

export type DB = PostgresJsDatabase<typeof schema>;
export type Tx = PgTransaction<any, typeof schema, ExtractTablesWithRelations<typeof schema>>;
export type DBOrTx = DB | Tx;
