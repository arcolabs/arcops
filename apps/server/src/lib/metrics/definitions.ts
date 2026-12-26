/**
 * One place that says what each Evidence number means.
 *
 * The panels render numbers; this file owns the rule behind them, so a label in
 * the UI and the query that produces it can be checked against the same
 * sentence. Two reasons it exists rather than living in comments next to each
 * query:
 *
 *   1. A number a reader cannot explain is worse than no number. Every metric a
 *      panel shows gets an entry, and the panel surfaces it next to the label.
 *   2. Two panels disagreeing about one word is a defect, not a detail. Where
 *      that happens today the entry says so under `conflict` instead of letting
 *      each query quietly pick a side.
 *
 * The rule text is written for a reader of the dashboard, not for a developer
 * reading SQL. `source` names the thing actually queried so the two can be
 * reconciled.
 */

export type MetricId =
  | 'visitors'
  | 'sessions'
  | 'pageviews'
  | 'bounceRate'
  | 'avgDuration'
  | 'pagesPerSession'
  | 'dailyVisitors'
  | 'funnels'
  | 'entrants'
  | 'completions'
  | 'blendedConversion'
  | 'campaigns'
  | 'campaignSessions'
  | 'campaignConversions'
  | 'campaignRevenue'
  | 'organicClicks'
  | 'impressions'
  | 'averageCtr'
  | 'averagePosition'
  | 'liveVisitors'
  | 'conversions'
  | 'attributedRevenue'
  | 'averageOrder'
  | 'trackedSources'
  | 'mrr'
  | 'arr'
  | 'netRevenue'
  | 'arpu'
  | 'estimatedLtv'
  | 'customerChurn';

/**
 * Where a metric's rule is implemented, and which rule that place uses.
 *
 * A definition that exists only as prose drifts the moment someone edits SQL, so
 * every place that computes a metric declares itself here and the contract test
 * asserts the declared form is still present. What that buys is removal
 * detection: a surface that stops matching its stated rule fails the gate. It
 * does not detect a new undeclared surface, so a rule that has actually been
 * settled also gets an exhaustive negative check on the shape that must never
 * come back (see the pageview guard in definitions.test.ts). `file` is relative
 * to apps/server/src; `form` is the smallest fragment that proves which of the
 * stated rules that file uses.
 */
export type MetricSurface = {
  file: string;
  form: string;
  /** Which stated rule this surface implements, in the reader's words. */
  definition: string;
};

export type MetricDefinition = {
  /** What the reader sees next to the number. */
  label: string;
  /** The rule, in one sentence, in the reader's language. */
  rule: string;
  /** The window the number is summed over, in words. */
  window: string;
  /** What is actually queried, so the rule can be checked against the SQL. */
  source: string;
  /** Set when another panel defines the same word differently. */
  conflict?: string;
  /**
   * The places that compute this metric. The contract test asserts each still
   * contains `form`, which catches a surface drifting away from its stated
   * rule; a settled rule carries an exhaustive negative guard as well.
   */
  surfaces?: readonly MetricSurface[];
};

export const METRIC_DEFINITIONS: Record<MetricId, MetricDefinition> = {
  visitors: {
    label: 'Visitors',
    rule: 'Distinct first-party visitor ids seen in the window. A returning visitor counts once per window.',
    window: 'The selected range, compared with the range immediately before it.',
    source: 'sessions (count distinct visitor_id)',
    surfaces: [
      {
        file: 'routes/api/analytics/$siteId/overview.ts',
        form: 'COUNT(DISTINCT s.visitor_id) AS total_visitors',
        definition: 'Analytics counts distinct visitor ids in the window',
      },
      {
        file: 'lib/db/sites.ts',
        form: 'COUNT(DISTINCT se.visitor_id) AS v',
        definition: 'sparkline day buckets count distinct visitors per day',
      },
      {
        file: 'routes/api/collect.ts',
        form: 'visitors = visitors +',
        definition: 'daily_stats adds a visitor only the first time that visitor appears that day',
      },
    ],
  },
  sessions: {
    label: 'Sessions',
    rule: 'One session per visitor visit; a new session starts after 30 minutes without activity.',
    window: 'The selected range.',
    source: 'sessions (count)',
    surfaces: [
      {
        file: '../public/t.js',
        form: 'var TIMEOUT = 30 * 60 * 1000;',
        definition:
          'the tracker issues a new session id after 30 minutes idle, so the 30-minute rule lives in the shipped script',
      },
      {
        file: 'routes/api/collect.ts',
        form: 'isNewSession: sql<boolean>',
        definition:
          'ingest treats the tracker session id as authoritative and learns new-vs-existing from the upsert',
      },
      {
        file: 'routes/api/analytics/$siteId/overview.ts',
        form: 'COUNT(DISTINCT s.id) AS total_sessions',
        definition: 'Analytics counts session rows in the window',
      },
      {
        file: 'lib/db/sites.ts',
        form: 'COUNT(*) AS sessions,',
        definition: 'sparkline day buckets count session rows per day',
      },
    ],
  },
  pageviews: {
    label: 'Pageviews',
    rule: 'Pages opened, counted as pageview events received from the tracker.',
    window:
      'The selected range. A pageview lands in the bucket it happened in, which can be a bucket where no session started.',
    source:
      'page_views (count of rows whose timestamp falls in the window; the row is the record, so a retention purge shortens how far back this can count)',
    surfaces: [
      {
        file: 'routes/api/collect.ts',
        form: 'page_views = daily_stats.page_views + 1',
        definition: 'ingest writes one page_views row and bumps daily_stats per pageview event',
      },
      {
        file: 'lib/db/sites.ts',
        form: 'COUNT(*) FILTER (WHERE pv.timestamp >=',
        definition: 'evidence totals count page_views rows per window',
      },
      {
        file: 'lib/db/sites.ts',
        form: 'pv.timestamp::date AS d',
        definition: 'sparkline day buckets count pageview events per day',
      },
      {
        file: 'lib/db/sites.ts',
        form: 'count(*)::int AS page_views',
        definition: 'the 24-hour visitor tier counts pageview events',
      },
      {
        file: 'routes/api/analytics/$siteId/overview.ts',
        form: 'SELECT COUNT(*)::int AS total',
        definition: 'the Analytics KPI band and its trend buckets',
      },
      {
        file: 'routes/api/analytics/$siteId/overview.ts',
        form: 'FROM page_views',
        definition: 'the Pages list counts pageview events by pathname',
      },
      {
        file: 'routes/api/sites/$id/analytics/traffic.ts',
        form: 'FROM page_views',
        definition: 'the v1 traffic breakdown and its week/month buckets',
      },
      {
        file: 'lib/analytics.ts',
        form: 'FROM page_views pv',
        definition: 'getBreakdown pageviews counts pageview events per dimension',
      },
      {
        file: 'routes/api/analytics/$siteId/revenue-journey.ts',
        form: 'sessionPageviewsMap[r.session_id]',
        definition: 'the payment journey reports the paying session\u2019s pageviews',
      },
    ],
  },
  bounceRate: {
    label: 'Bounce rate',
    rule: 'Share of sessions that ended without a second interaction. A session starts as a bounce and stops being one as soon as any second event arrives, custom events included.',
    window: 'The selected range.',
    source: 'sessions (is_bounce)',
    surfaces: [
      {
        file: 'db/schema/analytics.ts',
        form: "isBounce: boolean('is_bounce').default(true)",
        definition: 'a session is counted as a bounce from the moment it is created',
      },
      {
        file: 'routes/api/collect.ts',
        form: 'isBounce: false,',
        definition: 'a second event of any kind clears the bounce flag',
      },
      {
        file: 'routes/api/analytics/$siteId/overview.ts',
        form: 'Number(current.total_bounces) / Number(current.total_sessions)',
        definition: 'the KPI divides bounced sessions by sessions',
      },
      {
        file: 'routes/api/analytics/$siteId/overview.ts',
        form: 'ROUND(AVG(CASE WHEN is_bounce THEN 1.0 ELSE 0.0 END) * 100, 1)',
        definition: 'the Sources breakdown computes bounce rate per source',
      },
    ],
  },
  avgDuration: {
    label: 'Avg. duration',
    rule: 'Mean time between a session start and its last recorded activity.',
    window: 'The selected range.',
    source: 'sessions (duration)',
  },
  pagesPerSession: {
    label: 'Pages / session',
    rule: 'Pageviews divided by sessions in the same window.',
    window: 'The selected range.',
    source: 'daily_stats (page_views / sessions)',
    surfaces: [
      {
        file: 'ui/site-dashboard/traffic-view.tsx',
        form: 'row.sessions ? row.pageviews / row.sessions : 0',
        definition: 'the per-source table divides that row\u2019s pageviews by its sessions',
      },
      {
        file: 'ui/site-dashboard/traffic-view.tsx',
        form: 'totals.sessions ? (totals.pageviews / totals.sessions).toFixed(1)',
        definition:
          'the KPI divides the same two totals, so the KPI is not a mean of the row values',
      },
    ],
  },
  dailyVisitors: {
    label: 'Daily visitors',
    rule: 'Sum of each day\u2019s distinct visitors, so one visitor across two days counts twice.',
    window: 'The selected range, bucketed by day.',
    source: 'daily_stats (visitors summed over buckets)',
    surfaces: [
      {
        file: 'ui/site-dashboard/traffic-view.tsx',
        form: 'visitors: acc.visitors + (bucket.visitors ?? 0),',
        definition:
          'the KPI sums per-bucket uniques, which is why it can exceed window-wide visitors',
      },
      {
        file: 'routes/api/sites/$id/analytics/traffic.ts',
        form: 'visitors: dailyStats.visitors,',
        definition: 'the day buckets come from daily_stats, one row per UTC day',
      },
    ],
  },
  funnels: {
    label: 'Funnels',
    rule: 'Funnels configured for this Product that count as active.',
    window: 'Configuration, not traffic.',
    source: 'funnels',
  },
  entrants: {
    label: 'Entrants',
    rule: 'Visitors who entered the first step of at least one active funnel.',
    window: 'The selected range.',
    source: 'page_views and events, matched against funnel steps',
  },
  completions: {
    label: 'Completions',
    rule: 'Entrants who reached every step of a funnel, in order.',
    window: 'The selected range.',
    source: 'page_views and events, matched against funnel steps',
  },
  blendedConversion: {
    label: 'Blended conversion',
    rule: 'Completions divided by entrants across all active funnels together.',
    window: 'The selected range.',
    source: 'derived from entrants and completions',
  },
  campaigns: {
    label: 'Campaigns',
    rule: 'Tracked campaign links saved for this Product.',
    window: 'Configuration, not traffic.',
    source: 'campaign links',
  },
  campaignSessions: {
    label: 'Sessions',
    rule: 'Sessions whose first touch was one of this Product\u2019s tracked campaign links.',
    window: 'The selected range.',
    source: 'sessions (utm first touch)',
  },
  campaignConversions: {
    label: 'Conversions',
    rule: 'Campaign-attributed sessions that converted, counted on the same first-touch rule.',
    window: 'The selected range.',
    source: 'sessions joined to conversions',
  },
  campaignRevenue: {
    label: 'Revenue',
    rule: 'Revenue from first-touch campaign sessions only; later sessions are not credited.',
    window: 'The selected range.',
    source: 'charges joined to first-touch sessions',
  },
  organicClicks: {
    label: 'Organic clicks',
    rule: 'Clicks Google Search Console reports for this property, as reported by Google.',
    window: 'The Search Console range, which lags the live tracker by days.',
    source: 'Google Search Console',
  },
  impressions: {
    label: 'Impressions',
    rule: 'Times a page appeared in Google search results, as reported by Google.',
    window: 'The Search Console range.',
    source: 'Google Search Console',
  },
  averageCtr: {
    label: 'Average CTR',
    rule: 'Clicks divided by impressions across the range.',
    window: 'The Search Console range.',
    source: 'Google Search Console',
  },
  averagePosition: {
    label: 'Average position',
    rule: 'Mean position Google reports for the queries the property appeared in.',
    window: 'The Search Console range.',
    source: 'Google Search Console',
  },
  liveVisitors: {
    label: 'Live visitors',
    rule: 'Visitors with activity in the last five minutes, read from the presence cache rather than the events table.',
    window: 'Rolling five minutes, refreshed every 30 seconds.',
    source: 'realtime presence',
  },
  conversions: {
    label: 'Conversions',
    rule: 'Sessions that completed a tracked conversion, counted once per session.',
    window: 'The selected range; the detail line shows them as a share of sessions.',
    source: 'conversions joined to sessions',
  },
  attributedRevenue: {
    label: 'Attributed revenue',
    rule: 'Revenue from tracked conversions only, so untracked payments are excluded rather than estimated.',
    window: 'The selected range.',
    source: 'charges joined to the conversion that produced them',
  },
  averageOrder: {
    label: 'Average order',
    rule: 'Attributed revenue divided by conversions in the same range.',
    window: 'The selected range.',
    source: 'derived from attributed revenue and conversions',
  },
  trackedSources: {
    label: 'Tracked sources',
    rule: 'Acquisition channels that produced at least one session, counted as distinct source names.',
    window: 'The selected range.',
    source: 'sessions (distinct source)',
  },
  mrr: {
    label: 'MRR',
    rule: 'Committed monthly recurring revenue from active subscriptions, in cents converted for display.',
    window: 'Current state, not a range.',
    source: 'Stripe subscriptions',
  },
  arr: {
    label: 'ARR',
    rule: 'MRR multiplied by twelve.',
    window: 'Current state, not a range.',
    source: 'derived from MRR',
  },
  netRevenue: {
    label: 'Net revenue',
    rule: 'Charges in the range minus refunds and withdrawn disputes.',
    window: 'The selected range.',
    source: 'Stripe charges',
  },
  arpu: {
    label: 'ARPU',
    rule: 'Net revenue divided by paying customers in the same range.',
    window: 'The selected range.',
    source: 'Stripe charges',
  },
  estimatedLtv: {
    label: 'Estimated LTV',
    rule: 'ARPU adjusted for the observed churn rate; an estimate, not a measured value.',
    window: 'The selected range.',
    source: 'derived from ARPU and churn',
  },
  customerChurn: {
    label: 'Customer churn',
    rule: 'Customers cancelled in the month divided by those active at its start.',
    window: 'Calendar month, not the selected range.',
    source: 'Stripe subscriptions',
  },
};

export function metricDefinition(id: MetricId): MetricDefinition {
  return METRIC_DEFINITIONS[id];
}
