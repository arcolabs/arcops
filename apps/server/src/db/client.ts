import postgres from 'postgres';
import { drizzle } from 'drizzle-orm/postgres-js';
import * as schema from './schema';

const connString = process.env.DATABASE_URL;
if (!connString) throw new Error('DATABASE_URL missing');

// prepare: false — pgbouncer transaction pool does not support server-side prepared statements
// idle_timeout / max_lifetime — Neon serverless compute suspends when idle; pooled
// connections that outlive it go stale and the next query errors with
// "connection terminated unexpectedly". Recycling idle (20s) and long-lived (30m)
// connections keeps the pool healthy. connect_timeout caps the wait on a cold Neon.
const client = postgres(connString, {
  max: 10,
  prepare: false,
  idle_timeout: 20,
  max_lifetime: 60 * 30,
  connect_timeout: 10,
});
export const db = drizzle(client, { schema });
