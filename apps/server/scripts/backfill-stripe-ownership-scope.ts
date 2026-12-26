import postgres from 'postgres';

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) {
  console.error('[backfill-stripe-ownership-scope] DATABASE_URL is required.');
  process.exit(2);
}
const sql = postgres(databaseUrl);

const BATCH_SIZE = 5000;

/**
 * Only native Stripe-prefixed rows with verifiable same-site relational
 * provenance from an already-scoped parent/linked row may be backfilled
 * automatically. Legacy native rows created across unrecorded pre-v2 key
 * rotations and external payment ingest rows (`waffo:*`, `oxapay:*`,
 * `boomfi:*`, `custom:*`) intentionally remain `ownership_id = NULL`.
 *
 * All prefix checks use `starts_with(...)` so underscores are matched
 * literally rather than as SQL `LIKE` single-character wildcards.
 */
type TableSpec = {
  name:
    | 'stripe_customers'
    | 'stripe_subscriptions'
    | 'stripe_invoices'
    | 'stripe_charges'
    | 'stripe_refunds'
    | 'stripe_webhook_events';
  nativeIdConditionSql: string;
  provenanceSelectSql: string | null;
};

const STRIPE_TABLES: readonly TableSpec[] = [
  {
    name: 'stripe_customers',
    nativeIdConditionSql: `starts_with(t.stripe_customer_id, 'cus_')`,
    provenanceSelectSql: null,
  },
  {
    name: 'stripe_subscriptions',
    nativeIdConditionSql: `starts_with(t.stripe_subscription_id, 'sub_')`,
    provenanceSelectSql: `
      SELECT t.id, c.ownership_id::int AS ownership_id
      FROM stripe_subscriptions t
      INNER JOIN stripe_customers c
        ON c.site_id = t.site_id
        AND c.stripe_customer_id = t.stripe_customer_id
        AND c.ownership_id IS NOT NULL
      WHERE t.site_id = $1
        AND t.ownership_id IS NULL
        AND starts_with(t.stripe_subscription_id, 'sub_')
    `,
  },
  {
    name: 'stripe_invoices',
    nativeIdConditionSql: `starts_with(t.stripe_invoice_id, 'in_')`,
    provenanceSelectSql: `
      SELECT t.id, resolved.ownership_id::int AS ownership_id
      FROM stripe_invoices t
      LEFT JOIN stripe_customers c
        ON c.site_id = t.site_id
        AND c.stripe_customer_id = t.stripe_customer_id
        AND c.ownership_id IS NOT NULL
      LEFT JOIN stripe_subscriptions sub
        ON sub.site_id = t.site_id
        AND sub.stripe_subscription_id = t.stripe_subscription_id
        AND sub.ownership_id IS NOT NULL
      CROSS JOIN LATERAL (
        SELECT CASE
          WHEN c.ownership_id IS NOT NULL AND sub.ownership_id IS NOT NULL THEN
            CASE WHEN c.ownership_id = sub.ownership_id THEN c.ownership_id ELSE NULL END
          ELSE COALESCE(c.ownership_id, sub.ownership_id)
        END AS ownership_id
      ) resolved
      WHERE t.site_id = $1
        AND t.ownership_id IS NULL
        AND starts_with(t.stripe_invoice_id, 'in_')
        AND resolved.ownership_id IS NOT NULL
    `,
  },
  {
    name: 'stripe_charges',
    nativeIdConditionSql: `(starts_with(t.stripe_charge_id, 'ch_') OR starts_with(t.stripe_charge_id, 'py_'))`,
    provenanceSelectSql: `
      SELECT t.id, resolved.ownership_id::int AS ownership_id
      FROM stripe_charges t
      LEFT JOIN stripe_customers c
        ON c.site_id = t.site_id
        AND c.stripe_customer_id = t.stripe_customer_id
        AND c.ownership_id IS NOT NULL
      LEFT JOIN stripe_invoices inv
        ON inv.site_id = t.site_id
        AND inv.stripe_invoice_id = t.stripe_invoice_id
        AND inv.ownership_id IS NOT NULL
      CROSS JOIN LATERAL (
        SELECT CASE
          WHEN c.ownership_id IS NOT NULL AND inv.ownership_id IS NOT NULL THEN
            CASE WHEN c.ownership_id = inv.ownership_id THEN c.ownership_id ELSE NULL END
          ELSE COALESCE(c.ownership_id, inv.ownership_id)
        END AS ownership_id
      ) resolved
      WHERE t.site_id = $1
        AND t.ownership_id IS NULL
        AND (starts_with(t.stripe_charge_id, 'ch_') OR starts_with(t.stripe_charge_id, 'py_'))
        AND resolved.ownership_id IS NOT NULL
    `,
  },
  {
    name: 'stripe_refunds',
    nativeIdConditionSql: `(starts_with(t.stripe_refund_id, 're_') OR starts_with(t.stripe_refund_id, 'pyr_') OR (starts_with(t.stripe_refund_id, 'dp_') AND position(':dispute_' in t.stripe_refund_id) > 0))`,
    provenanceSelectSql: `
      SELECT t.id, ch.ownership_id::int AS ownership_id
      FROM stripe_refunds t
      INNER JOIN stripe_charges ch
        ON ch.site_id = t.site_id
        AND ch.stripe_charge_id = t.stripe_charge_id
        AND ch.ownership_id IS NOT NULL
      WHERE t.site_id = $1
        AND t.ownership_id IS NULL
        AND (
          starts_with(t.stripe_refund_id, 're_')
          OR starts_with(t.stripe_refund_id, 'pyr_')
          OR (starts_with(t.stripe_refund_id, 'dp_') AND position(':dispute_' in t.stripe_refund_id) > 0)
        )
    `,
  },
  {
    name: 'stripe_webhook_events',
    nativeIdConditionSql: `starts_with(t.stripe_event_id, 'evt_')`,
    provenanceSelectSql: null,
  },
];

type TableReport = {
  alreadyScoped: number;
  provenanceFillable?: number;
  updated?: number;
  nativeStripeUnverifiedNull: number;
  externalOrCustomNull: number;
};

function arg(name: string): string | undefined {
  const index = process.argv.indexOf(`--${name}`);
  if (index === -1) return undefined;
  const value = process.argv[index + 1];
  return value && !value.startsWith('--') ? value : undefined;
}

function targetFingerprint(): string {
  const url = process.env.DATABASE_URL;
  if (!url) return 'unknown';
  try {
    const parsed = new URL(url);
    return `${parsed.hostname}/${parsed.pathname.replace(/^\//, '')}`;
  } catch {
    return 'unknown';
  }
}

async function queryTableCounts(table: TableSpec, siteId: number) {
  const rows = await sql.unsafe<
    Array<{
      already_scoped: number;
      native_null: number;
      external_null: number;
    }>
  >(
    `SELECT
       COUNT(*) FILTER (WHERE t.ownership_id IS NOT NULL)::int AS already_scoped,
       COUNT(*) FILTER (WHERE t.ownership_id IS NULL AND ${table.nativeIdConditionSql})::int AS native_null,
       COUNT(*) FILTER (WHERE t.ownership_id IS NULL AND NOT (${table.nativeIdConditionSql}))::int AS external_null
     FROM "${table.name}" t
     WHERE t.site_id = $1`,
    [siteId],
  );
  return {
    alreadyScoped: Number(rows[0]?.already_scoped ?? 0),
    nativeNull: Number(rows[0]?.native_null ?? 0),
    externalNull: Number(rows[0]?.external_null ?? 0),
  };
}

async function main() {
  const apply = process.argv.includes('--apply');
  const confirmTarget = arg('confirm-target');
  const liveTarget = targetFingerprint();

  if (apply && confirmTarget !== liveTarget) {
    throw new Error(
      `--confirm-target "${liveTarget}" is required with --apply (got "${confirmTarget ?? ''}").`,
    );
  }

  const siteRows = (await sql`SELECT id FROM sites ORDER BY id`) as Array<{ id: number }>;

  console.log(
    JSON.stringify({
      mode: apply ? 'apply' : 'dry-run',
      target: liveTarget,
      batchSize: BATCH_SIZE,
      sitesScanned: siteRows.length,
    }),
  );

  for (const site of siteRows) {
    const report: Record<string, TableReport> = {};
    let totalRowsForSite = 0;

    for (const table of STRIPE_TABLES) {
      const before = await queryTableCounts(table, site.id);
      totalRowsForSite += before.alreadyScoped + before.nativeNull + before.externalNull;

      let provenanceCount = 0;
      if (!apply) {
        if (table.provenanceSelectSql) {
          const fillableRows = await sql.unsafe<Array<{ n: number }>>(
            `SELECT COUNT(*)::int AS n FROM (${table.provenanceSelectSql}) prov`,
            [site.id],
          );
          provenanceCount = Number(fillableRows[0]?.n ?? 0);
        }
        report[table.name] = {
          alreadyScoped: before.alreadyScoped,
          provenanceFillable: provenanceCount,
          nativeStripeUnverifiedNull: Math.max(0, before.nativeNull - provenanceCount),
          externalOrCustomNull: before.externalNull,
        };
        continue;
      }

      let updatedTotal = 0;
      if (table.provenanceSelectSql) {
        for (;;) {
          const updatedRows = await sql.unsafe<Array<{ id: number }>>(
            `WITH batch AS (
               SELECT prov.id, prov.ownership_id
               FROM (${table.provenanceSelectSql}) prov
               ORDER BY prov.id
               LIMIT $2
             )
             UPDATE "${table.name}" t
             SET ownership_id = batch.ownership_id
             FROM batch
             WHERE t.id = batch.id
             RETURNING t.id`,
            [site.id, BATCH_SIZE],
          );
          updatedTotal += updatedRows.length;
          if (updatedRows.length < BATCH_SIZE) break;
        }
      }

      const after = await queryTableCounts(table, site.id);
      report[table.name] = {
        alreadyScoped: after.alreadyScoped,
        updated: updatedTotal,
        nativeStripeUnverifiedNull: after.nativeNull,
        externalOrCustomNull: after.externalNull,
      };
    }

    if (totalRowsForSite > 0) {
      console.log(
        JSON.stringify({
          siteId: site.id,
          tables: report,
        }),
      );
    }
  }
}

main()
  .then(async () => {
    await sql.end();
  })
  .catch(async (err) => {
    console.error(
      '[backfill-stripe-ownership-scope] failed:',
      err instanceof Error ? err.message : err,
    );
    await sql.end();
    process.exit(1);
  });
