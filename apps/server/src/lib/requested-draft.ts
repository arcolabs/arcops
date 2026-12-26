export type RequestedDraftState = 'active' | 'sent' | 'rejected' | 'superseded';

export type RequestedDraftStatus = {
  id: number;
  approval_status: string;
  sent_at: string | null;
  approved_by_email: string | null;
  approved_at: string | null;
  body_text: string;
  state: RequestedDraftState;
};

export function parseRequestedDraftId(raw: unknown): number | undefined {
  const n = typeof raw === 'number' ? raw : typeof raw === 'string' ? Number(raw) : NaN;
  return Number.isInteger(n) && n > 0 ? n : undefined;
}

export function resolveRequestedDraftState(input: {
  sentAt: Date | string | null | undefined;
  approvalStatus: string | null | undefined;
  approvedByEmail?: string | null | undefined;
  isActive: boolean;
}): RequestedDraftState {
  if (input.sentAt != null) return 'sent';
  if (input.approvalStatus === 'rejected') {
    return input.approvedByEmail === 'system:superseded' ? 'superseded' : 'rejected';
  }
  if (input.isActive) return 'active';
  return 'superseded';
}
