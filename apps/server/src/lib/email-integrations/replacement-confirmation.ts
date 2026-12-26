export function replacementConfirmationMatches(
  planHash: string | null | undefined,
  confirmedPlanHash: string | null,
): boolean {
  return Boolean(planHash && planHash === confirmedPlanHash);
}
