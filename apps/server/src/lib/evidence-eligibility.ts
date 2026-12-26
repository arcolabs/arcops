import { utcDayKey } from '@/lib/utc-day';

export type EvidenceKind =
  | 'catalog'
  | 'search_performance'
  | 'site_analytics'
  | 'public_site'
  | 'keyword_demand'
  | 'serp'
  | 'site_pages'
  | 'index_status'
  | 'authority';
export type EvidenceFreshness = 'fresh' | 'stale' | 'missing';
export type MeasurementGrade = 'measurable' | 'directional' | 'evidence_building';
export type EvidencePrimaryMetric =
  | 'search_ctr'
  | 'organic_clicks'
  | 'organic_sessions'
  | 'crawl_indexing'
  | 'qualified_conversion';

export type EvidenceLedgerSnapshot = {
  kind: EvidenceKind;
  freshness: EvidenceFreshness;
  rowCount: number;
  generatedAt: Date;
  snapshotJson: Record<string, unknown>;
};

export type EvidenceEligibility = {
  grade: MeasurementGrade;
  reason:
    | 'measurement_power_threshold_not_calibrated'
    | 'relevant_evidence_missing'
    | 'evidence_stale'
    | 'comparison_window_empty'
    | 'metric_source_not_supported'
    | 'validated_search_demand'
    | 'validated_index_health';
  metrics: {
    currentExposure: number;
    previousExposure: number;
    rowCount: number;
  };
};

const DAY_MS = 24 * 60 * 60 * 1_000;

function dateAtUtc(value: string): number {
  return Date.parse(`${value}T00:00:00.000Z`);
}

function utcDate(value: Date): string {
  return utcDayKey(value);
}

export function evidenceFreshness(input: {
  kind: EvidenceKind;
  dataThrough: string | null;
  generatedAt: Date;
}): EvidenceFreshness {
  if (!input.dataThrough) return 'missing';
  const actual = dateAtUtc(input.dataThrough);
  if (!Number.isFinite(actual)) return 'missing';
  const generatedDay = dateAtUtc(utcDate(input.generatedAt));
  // Search Console normally lands after a two-day provider lag and may trail
  // that expectation by three more days. First-party sessions have no provider
  // lag, so a two-day gap is the maximum honest freshness claim.
  const maximumAgeDays = input.kind === 'search_performance' || input.kind === 'catalog' ? 5 : 2;
  return generatedDay - actual <= maximumAgeDays * DAY_MS ? 'fresh' : 'stale';
}

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function finiteNumber(value: unknown): number {
  const parsed = typeof value === 'number' ? value : Number(value ?? 0);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
}

function searchExposure(snapshot: Record<string, unknown>): [number, number] {
  const rows = Array.isArray(snapshot.rows) ? snapshot.rows : [];
  return rows.reduce<[number, number]>(
    (total, candidate) => {
      const row = record(candidate);
      const current = record(row?.current);
      const previous = record(row?.previous);
      total[0] += finiteNumber(current?.impressions);
      total[1] += finiteNumber(previous?.impressions);
      return total;
    },
    [0, 0],
  );
}

function analyticsExposure(snapshot: Record<string, unknown>): [number, number] {
  const totals = record(snapshot.totals);
  const current = record(totals?.current);
  const previous = record(totals?.previous);
  return [finiteNumber(current?.sessions), finiteNumber(previous?.sessions)];
}

export function evaluateEvidenceEligibility(
  reads: EvidenceLedgerSnapshot[],
  primaryMetric: EvidencePrimaryMetric,
): EvidenceEligibility {
  const relevantKind: EvidenceKind | null =
    primaryMetric === 'search_ctr' || primaryMetric === 'organic_clicks'
      ? 'search_performance'
      : primaryMetric === 'organic_sessions'
        ? 'site_analytics'
        : null;
  if (!relevantKind) {
    return {
      grade: 'evidence_building',
      reason: 'metric_source_not_supported',
      metrics: { currentExposure: 0, previousExposure: 0, rowCount: 0 },
    };
  }
  const relevant = reads
    .filter((read) => read.kind === relevantKind)
    .sort((a, b) => b.generatedAt.getTime() - a.generatedAt.getTime())[0];
  if (!relevant) {
    return {
      grade: 'evidence_building',
      reason: 'relevant_evidence_missing',
      metrics: { currentExposure: 0, previousExposure: 0, rowCount: 0 },
    };
  }
  const exposures =
    relevantKind === 'search_performance'
      ? searchExposure(relevant.snapshotJson)
      : analyticsExposure(relevant.snapshotJson);
  const metrics = {
    currentExposure: exposures[0],
    previousExposure: exposures[1],
    rowCount: relevant.rowCount,
  };
  if (relevant.freshness === 'missing') {
    return { grade: 'evidence_building', reason: 'relevant_evidence_missing', metrics };
  }
  if (relevant.freshness === 'stale') {
    return { grade: 'evidence_building', reason: 'evidence_stale', metrics };
  }
  if (relevant.rowCount === 0 || exposures[0] === 0 || exposures[1] === 0) {
    return { grade: 'evidence_building', reason: 'comparison_window_empty', metrics };
  }
  return {
    grade: 'directional',
    reason: 'measurement_power_threshold_not_calibrated',
    metrics,
  };
}

export function requestedGradeAllowed(
  requested: MeasurementGrade,
  eligible: EvidenceEligibility,
): 'allowed' | 'evidence_not_eligible' | 'measurement_grade_overstated' {
  if (eligible.grade === 'evidence_building' || requested === 'evidence_building') {
    return 'evidence_not_eligible';
  }
  if (requested === 'measurable' && eligible.grade !== 'measurable') {
    return 'measurement_grade_overstated';
  }
  return 'allowed';
}
