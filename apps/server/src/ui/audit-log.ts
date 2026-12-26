import { QueryRequestError } from '@/ui/query-request';
import type { AuditEvent } from '@/ui/query-options';

// Curated labels for the actions worth naming in prose. This is NOT the
// filter's option list: the filter is built from what the log actually holds
// (see `auditActionOptions`), because the audited surface is the product's
// whole call-site vocabulary and a second hand-maintained list is how
// `work_card.observation_closed` once appeared in the log while staying
// unselectable.
export const ACTION_LABELS: Record<string, string> = {
  'attention_record.opened': 'Decision record opened',
  'attention_record.resolved': 'Decision record resolved',
  'work_card.blocked': 'Work blocked',
  'work_card.observation_closed': 'Work observation closed',
};

const ACTOR_LABELS: Record<string, string> = {
  user: 'Human user',
  employee: 'Employee',
  system: 'System',
  server: 'Arcops server',
  api_key: 'API key',
};

export function auditActionLabel(action: string): string {
  // An action without a curated label renders verbatim: the identifiers are
  // what an operator greps for in the CLI, and rewriting them into prose would
  // hide the string they need to search for.
  return ACTION_LABELS[action] ?? action;
}

// The filter's options: what the log holds, plus the currently selected action
// even when it is not in the list (a stale link must not silently show "All
// actions" while filtering by one).
export function auditActionOptions(
  actions: readonly string[],
  selected?: string,
): Array<{ value: string; label: string }> {
  const values = selected && !actions.includes(selected) ? [...actions, selected] : [...actions];
  return [
    { value: '', label: 'All actions' },
    ...values.map((value) => ({ value, label: auditActionLabel(value) })),
  ];
}

export function auditActorLabel(actor: string): string {
  const separator = actor.indexOf(':');
  if (separator < 1) return actor;
  const namespace = actor.slice(0, separator);
  const identifier = actor.slice(separator + 1);
  return `${ACTOR_LABELS[namespace] ?? namespace} · ${identifier}`;
}

// The subject column, named rather than numbered when the log says "site": a
// ported row's subject is often the product it happened to, and `site · 2`
// tells an operator nothing. Falls back to the identifier, so a row whose site
// was since deleted (the ledger keeps it with a null site reference) still
// reads as something specific.
export function auditSubjectLabel(
  event: { subjectType: string; subjectId: string },
  sites: ReadonlyArray<{ id: number; name: string }>,
): string {
  if (event.subjectType === 'site') {
    const site = sites.find((candidate) => String(candidate.id) === event.subjectId);
    return site ? `Product · ${site.name}` : `Product · ${event.subjectId}`;
  }
  return `${event.subjectType} · ${event.subjectId}`;
}

export function mergeAuditEventPages(pages: AuditEvent[][]): AuditEvent[] {
  const events = new Map<string, AuditEvent>();
  for (const page of pages) {
    for (const event of page) events.set(event.eventUid, event);
  }
  return [...events.values()].sort(
    (left, right) => new Date(right.occurredAt).getTime() - new Date(left.occurredAt).getTime(),
  );
}

export function auditFilterError(error: unknown): string | null {
  if (!(error instanceof QueryRequestError) || error.status !== 422) return null;
  const code =
    error.body && typeof error.body === 'object' && 'error' in error.body
      ? (error.body.error as { code?: unknown } | undefined)?.code
      : undefined;
  if (code === 'invalid_time_range') return 'Enter valid start and end dates.';
  if (code === 'invalid_cursor') return 'This page cursor is no longer valid. Reload the log.';
  if (code === 'invalid_limit') return 'The requested page size is invalid.';
  return null;
}

export function auditReadErrorMessage(error: unknown, hasSiteFilter: boolean): string | null {
  if (error instanceof QueryRequestError && error.status === 404 && hasSiteFilter) {
    return 'The selected site is no longer available.';
  }
  return null;
}
