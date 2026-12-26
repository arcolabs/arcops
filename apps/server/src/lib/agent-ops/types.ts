export const AGENT_SOURCE_TYPES = [
  'weekly_review',
  'email_inbox',
  'manual',
  'telegram_group',
  'analytics_anomaly',
  'billing_alert',
] as const;
export type AgentSourceType = (typeof AGENT_SOURCE_TYPES)[number];

export const AUTONOMY_LEVELS = ['observe', 'assist', 'operate', 'high_trust'] as const;
export type AutonomyLevel = (typeof AUTONOMY_LEVELS)[number];

export const RISK_LEVELS = ['low', 'medium', 'high', 'critical'] as const;
export type RiskLevel = (typeof RISK_LEVELS)[number];

export const APPROVAL_STATES = [
  'not_required',
  'required',
  'approved',
  'rejected',
  'expired',
] as const;
export type ApprovalState = (typeof APPROVAL_STATES)[number];

export const EXECUTION_STATES = ['pending', 'running', 'succeeded', 'failed', 'canceled'] as const;
export type ExecutionState = (typeof EXECUTION_STATES)[number];

export const ISSUE_STATUSES = [
  'open',
  'in_progress',
  'waiting_approval',
  'snoozed',
  'resolved',
  'canceled',
] as const;
export type IssueStatus = (typeof ISSUE_STATUSES)[number];

export type Actor = {
  type: 'human' | 'agent' | 'system';
  ref?: string | null;
};
