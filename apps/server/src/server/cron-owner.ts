import postgres from 'postgres';

// One dedicated session per runtime. Never use a transaction pool or let a
// session lock escape into the application pool. PostgreSQL releases the
// lock on disconnect. Check ownership on every tick, including reconnects.
export function cronOwner(url: string) {
  const session = postgres(url, {
    max: 1,
    prepare: false,
    idle_timeout: 0,
    max_lifetime: null,
    connect_timeout: 5,
    connection: { application_name: 'arcops-cron-owner', statement_timeout: 5000 },
  });
  return {
    async ownsSchedule() {
      // Session locks are reentrant. Avoid adding a hold on every tick.
      const [row] = await session<{ owned: boolean }[]>`
        SELECT CASE WHEN EXISTS (
          SELECT 1 FROM pg_locks WHERE pid = pg_backend_pid() AND locktype = 'advisory'
          AND classid = 627 AND objid = 1 AND objsubid = 2 AND granted
        ) THEN true ELSE pg_try_advisory_lock(627, 1) END AS owned`;
      return row.owned;
    },
    close: () => session.end({ timeout: 2 }),
  };
}
