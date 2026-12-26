// Funnel definition + computation. A funnel is a strictly ordered list of
// steps (pageview pathname OR custom event name). For each visitor we
// walk their chronological event stream and advance the step pointer
// only on a match — so step N counts a visitor who hit step N AFTER
// hitting step N-1, not just whoever happens to have visited N at any time.

import { db } from './db';
import { pageViews, events } from '@/db/schema';
import { and, between, eq, inArray, sql } from 'drizzle-orm';

export type FunnelStep = {
  type: 'pageview' | 'event';
  value: string;
  label?: string;
};

export type FunnelResult = FunnelStep & {
  index: number;
  visitors: number;
  conv_from_first: number;
  conv_from_prev: number;
  drop_off: number;
};

export function normalizeSteps(input: any): FunnelStep[] | null {
  if (!Array.isArray(input)) return null;
  const out: FunnelStep[] = [];
  for (const s of input) {
    if (!s || typeof s !== 'object') return null;
    if (s.type !== 'pageview' && s.type !== 'event') return null;
    const value = typeof s.value === 'string' ? s.value.trim() : '';
    if (!value) return null;
    out.push({
      type: s.type,
      value,
      label: typeof s.label === 'string' && s.label.trim() ? s.label.trim() : undefined,
    });
  }
  return out.length >= 2 ? out : null;
}

// Hard ceiling on rows pulled into memory for the funnel walk. On a
// high-traffic site a wide window (e.g. ?period=12m or a custom from/to
// range) can otherwise stream millions of matched page_views/events into the
// process and OOM it. The cap samples the earliest visitors (rows are ordered
// by visitor_id); `truncated` is surfaced to both callers so the dashboard can
// flag the counts and ratios as a partial sample instead of presenting them as
// authoritative ground-truth integers. Mirrors the `flow` endpoint's 500k cap
// + `truncated` contract. `cap` is parameterized (defaulting to the documented
// 500k ceiling) so production keeps the guard while tests exercise a small cap.
export const FUNNEL_ROW_CAP = 500_000;

export async function computeFunnel(
  siteId: number,
  steps: FunnelStep[],
  range: { fromDt: string; toDt: string },
  cap: number = FUNNEL_ROW_CAP,
): Promise<{ results: FunnelResult[]; truncated: boolean }> {
  const pageviewValues = [
    ...new Set(steps.filter((s) => s.type === 'pageview').map((s) => s.value)),
  ];
  const eventValues = [...new Set(steps.filter((s) => s.type === 'event').map((s) => s.value))];

  const stepCounts = new Array(steps.length).fill(0);

  if (pageviewValues.length === 0 && eventValues.length === 0) {
    return { results: buildResults(steps, stepCounts), truncated: false };
  }

  // Build UNION ALL query with sql tag to stream rows ordered by visitor + time.
  // sql.raw is safe here — all dynamic values (siteId, pathnames, timestamps)
  // are passed as parameterized bindings via drizzle sql``.
  const parts: ReturnType<typeof sql>[] = [];

  if (pageviewValues.length > 0) {
    parts.push(sql`
      SELECT visitor_id, 'pageview' as type, pathname as name, timestamp
      FROM page_views
      WHERE site_id = ${siteId}
        AND pathname = ANY(${sql`ARRAY[${sql.join(
          pageviewValues.map((v) => sql`${v}`),
          sql`, `,
        )}]`})
        AND timestamp BETWEEN ${range.fromDt} AND ${range.toDt}
    `);
  }

  if (eventValues.length > 0) {
    parts.push(sql`
      SELECT visitor_id, 'event' as type, name, timestamp
      FROM events
      WHERE site_id = ${siteId}
        AND name = ANY(${sql`ARRAY[${sql.join(
          eventValues.map((v) => sql`${v}`),
          sql`, `,
        )}]`})
        AND timestamp BETWEEN ${range.fromDt} AND ${range.toDt}
    `);
  }

  const unionSql = sql.join(parts, sql` UNION ALL `);
  const finalSql = sql`SELECT * FROM (${unionSql}) sub ORDER BY visitor_id, timestamp ASC LIMIT ${cap}`;

  const rows: Array<{ visitor_id: string; type: string; name: string; timestamp: Date }> =
    (await db.execute(finalSql)) as any;
  // `>=` (not `>`) is the conservative signal: a result of exactly `cap` rows
  // may still have a dropped tail we can't distinguish from a complete set,
  // so we surface partial-data either way (mirrors `flow`).
  const truncated = rows.length >= cap;

  let currentVisitor: string | null = null;
  let stepIdx = 0;
  for (const row of rows) {
    if (row.visitor_id !== currentVisitor) {
      currentVisitor = row.visitor_id;
      stepIdx = 0;
    }
    if (stepIdx >= steps.length) continue;
    const step = steps[stepIdx];
    if (step.type === row.type && step.value === row.name) {
      stepCounts[stepIdx]++;
      stepIdx++;
    }
  }

  return { results: buildResults(steps, stepCounts), truncated };
}

function buildResults(steps: FunnelStep[], stepCounts: number[]): FunnelResult[] {
  const baseline = stepCounts[0] || 0;
  return steps.map((s, i) => ({
    index: i,
    ...s,
    visitors: stepCounts[i],
    conv_from_first: baseline > 0 ? stepCounts[i] / baseline : 0,
    conv_from_prev: i === 0 ? 1 : stepCounts[i - 1] > 0 ? stepCounts[i] / stepCounts[i - 1] : 0,
    drop_off: i === 0 ? 0 : Math.max(0, stepCounts[i - 1] - stepCounts[i]),
  }));
}
