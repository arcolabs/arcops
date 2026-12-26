import type { ApprovalState, AutonomyLevel, RiskLevel } from './types';

const ARCHIVE_ACTIONS = new Set(['archive_email_thread']);
const REPLY_ACTIONS = new Set(['send_email_reply', 'telegram_reply']);
const INTERNAL_SAFE_ACTIONS = new Set(['update_issue_status', 'post_lark_report']);

export type PolicyInput = {
  autonomyLevel: AutonomyLevel;
  actionType: string;
  riskLevel: RiskLevel;
  confidence: number;
  category?: string;
  manualOnly?: boolean;
};

export type PolicyDecision = {
  approvalState: ApprovalState;
  blocked: boolean;
  reason: string;
};

function needsManualReview(input: PolicyInput): boolean {
  if (input.manualOnly) return true;
  return input.riskLevel === 'critical' || input.riskLevel === 'high';
}

function isRoutineReply(input: PolicyInput): boolean {
  if (!REPLY_ACTIONS.has(input.actionType)) return false;
  if (input.riskLevel !== 'low' && input.riskLevel !== 'medium') return false;
  return ['support', 'business', 'sales', 'unknown'].includes(input.category ?? 'support');
}

export function decidePolicy(input: PolicyInput): PolicyDecision {
  if (input.confidence < 0 || input.confidence > 1) {
    return { approvalState: 'required', blocked: true, reason: 'confidence_out_of_range' };
  }

  if (needsManualReview(input)) {
    return { approvalState: 'required', blocked: false, reason: 'manual_or_high_risk' };
  }

  if (INTERNAL_SAFE_ACTIONS.has(input.actionType)) {
    return { approvalState: 'not_required', blocked: false, reason: 'internal_safe_action' };
  }

  if (input.autonomyLevel === 'observe') {
    return { approvalState: 'required', blocked: false, reason: 'observe_requires_approval' };
  }

  if (ARCHIVE_ACTIONS.has(input.actionType)) {
    if (input.confidence >= 0.7) {
      return { approvalState: 'not_required', blocked: false, reason: 'archive_allowed' };
    }
    return { approvalState: 'required', blocked: false, reason: 'archive_low_confidence' };
  }

  if (input.autonomyLevel === 'assist') {
    return { approvalState: 'required', blocked: false, reason: 'assist_requires_reply_approval' };
  }

  if (input.autonomyLevel === 'operate') {
    if (isRoutineReply(input) && input.riskLevel === 'low' && input.confidence >= 0.85) {
      return { approvalState: 'not_required', blocked: false, reason: 'operate_routine_reply' };
    }
    return { approvalState: 'required', blocked: false, reason: 'operate_requires_review' };
  }

  if (input.autonomyLevel === 'high_trust') {
    if (isRoutineReply(input) && input.confidence >= 0.75) {
      return { approvalState: 'not_required', blocked: false, reason: 'high_trust_routine_reply' };
    }
    return { approvalState: 'required', blocked: false, reason: 'high_trust_requires_review' };
  }

  return { approvalState: 'required', blocked: true, reason: 'unsupported_autonomy_level' };
}
