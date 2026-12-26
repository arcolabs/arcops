export interface WilsonInterval {
  successes: number;
  total: number;
  rate: number;
  lower: number;
  upper: number;
}

const Z_95 = 1.96;

function round4(n: number): number {
  return Math.round(n * 10_000) / 10_000;
}

/**
 * Computes the 95% Wilson Score confidence interval for a binomial proportion.
 * Handles small sample sizes cleanly without collapsing to [0, 0] or exceeding [0, 1].
 */
export function wilsonInterval95(successes: number, total: number): WilsonInterval {
  const n = Math.max(0, Math.floor(total));
  const k = Math.max(0, Math.min(n, Math.floor(successes)));
  if (n === 0) {
    return { successes: 0, total: 0, rate: 0, lower: 0, upper: 0 };
  }
  const p = k / n;
  const z2 = Z_95 * Z_95;
  const denom = 1 + z2 / n;
  const center = (p + z2 / (2 * n)) / denom;
  const margin = (Z_95 * Math.sqrt((p * (1 - p) + z2 / (4 * n)) / n)) / denom;
  return {
    successes: k,
    total: n,
    rate: round4(p),
    lower: round4(Math.max(0, center - margin)),
    upper: round4(Math.min(1, center + margin)),
  };
}

/**
 * Noise-gated visibility drop check: triggers only when the current rolling
 * 28d Wilson upper bound falls strictly below the previous 28d Wilson lower
 * bound (non-overlapping 95% CIs).
 */
export function hasNonOverlappingDrop(
  current: WilsonInterval,
  previous: WilsonInterval,
  minRuns = 8,
): boolean {
  if (current.total < minRuns || previous.total < minRuns) return false;
  return current.upper < previous.lower;
}

export interface GapPriorityInput {
  citations30d: number;
  enginesCount: number;
  bofuWeight: number;
  competitorCoMentionRate: number;
  dsAuthority: number | null;
  alreadyLivePlacement: boolean;
}

/**
 * Deterministic priority score ranking third-party cited URLs where competitors
 * appear and the target brand is absent or underrepresented.
 */
export function computeGapPriorityScore(input: GapPriorityInput): number {
  const citations = Math.max(1, input.citations30d);
  const engines = Math.max(1, input.enginesCount);
  const bofu = Math.max(0.5, input.bofuWeight);
  const compFactor = 1 + Math.max(0, Math.min(1, input.competitorCoMentionRate));
  const authorityScore =
    input.dsAuthority !== null && input.dsAuthority >= 0 ? 1 + input.dsAuthority * 0.45 : 1.25;
  const ownershipMultiplier = input.alreadyLivePlacement ? 0.2 : 1.0;
  const score = citations * engines * bofu * compFactor * authorityScore * ownershipMultiplier;
  return Math.round(score * 100) / 100;
}
