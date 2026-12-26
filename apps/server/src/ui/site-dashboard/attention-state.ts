import type { AttentionRecord } from '@/ui/query-options';
import { QueryRequestError } from '@/ui/query-request';

export function attentionRecordCanResolve(record: Pick<AttentionRecord, 'resolved_at'>): boolean {
  return record.resolved_at === null;
}

export function attentionRecordAge(createdAt: string, now = new Date()): string {
  const created = new Date(createdAt).getTime();
  const elapsed = now.getTime() - created;
  if (!Number.isFinite(created) || elapsed < 0) return 'Age unavailable';
  const minutes = Math.floor(elapsed / 60_000);
  if (minutes < 1) return 'Just now';
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.floor(hours / 24);
  return `${days}d ago`;
}

export function attentionRecordErrorMessage(error: unknown): string {
  if (!(error instanceof QueryRequestError)) {
    return error instanceof Error ? error.message : 'Arcops could not load the decision queue.';
  }
  const code =
    error.body && typeof error.body === 'object' && 'error' in error.body
      ? ((error.body as { error?: { code?: unknown } }).error?.code ?? null)
      : null;
  if (code === 'workspace_admin_required')
    return 'Only a workspace admin can resolve this decision.';
  if (code === 'attention_record_not_found') return 'This decision is no longer available.';
  if (code === 'invalid_attention_resolution')
    return 'Choose an approved resolution before saving.';
  if (code === 'invalid_attention_status') return 'The decision queue filter is invalid.';
  if (code === 'invalid_cursor' || code === 'invalid_limit')
    return 'The decision queue request was invalid.';
  return error.message;
}
