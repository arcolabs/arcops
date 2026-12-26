import { useEffect, useRef, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { Badge } from '@cloudflare/kumo/components/badge';
import { Button } from '@cloudflare/kumo/components/button';
import { Input } from '@cloudflare/kumo/components/input';
import { Select } from '@cloudflare/kumo/components/select';
import {
  ArrowRightIcon,
  ArrowSquareOutIcon,
  CaretDownIcon,
  CaretRightIcon,
  CheckCircleIcon,
  CheckIcon,
  ClockIcon,
  CopyIcon,
  LockIcon,
  PlayIcon,
  ProhibitIcon,
  ShieldCheckIcon,
  XIcon,
} from '@phosphor-icons/react';

import { copyToClipboard } from '@/lib/clipboard';
import { DashboardError } from '@/ui/dashboard';
import {
  workspaceIssueDetailQueryOptions,
  type OpsIssueDto,
  type OpsIssueVerificationResultJson,
} from '@/ui/query-options';
import { apiFetch } from '@/ui/query-request';
import { SiteMark } from '@/ui/site-mark';
import { useWorkspaceRoute } from '@/ui/workspace-route';
import {
  agentJobStatusMeta,
  canDispatchIssueToRuntime,
  canMarkIssueResolved,
  canSnoozeOrDismissIssue,
  canVerifyIssueNow,
  formatRelativeAge,
  isActiveAgentJobStatus,
  isSafeHttpUrl,
  issueKindLabel,
  issueSeverityMeta,
  issueStatusMeta,
  parseIssueEvidence,
  verificationModeLabel,
} from './overview-view-state';
import {
  formatBlockedRuntimeExplanation,
  formatEligibleRuntimeOptionLabel,
  runtimeDispatchPolicyMeta,
} from './runtime-permissions-state';

function formatDateTime(iso: string | null | undefined): string {
  if (!iso) return '—';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '—';
  return new Intl.DateTimeFormat('en-US', {
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
  }).format(date);
}

export function IssueTriageDrawer({
  workspaceId,
  workspaceSlug: workspaceSlugProp,
  issueId,
  initialIssue,
  onClose,
}: {
  workspaceId: string;
  workspaceSlug?: string;
  issueId: number;
  initialIssue?: OpsIssueDto | null;
  onClose: () => void;
}) {
  const queryClient = useQueryClient();
  const route = useWorkspaceRoute();
  const workspaceSlug = workspaceSlugProp ?? route.slug ?? '';

  const [copiedPrompt, setCopiedPrompt] = useState(false);
  const [copiedCommandIdx, setCopiedCommandIdx] = useState<number | null>(null);
  const [playbookOpen, setPlaybookOpen] = useState(true);
  const [selectedRuntimeId, setSelectedRuntimeId] = useState<number | null>(null);
  const [showDismissForm, setShowDismissForm] = useState(false);
  const [dismissReason, setDismissReason] = useState('');
  const [actionFeedback, setActionFeedback] = useState<string | null>(null);

  const detailQuery = useQuery({
    ...workspaceIssueDetailQueryOptions(workspaceId, issueId),
    enabled: Boolean(workspaceId && issueId > 0),
    placeholderData: initialIssue
      ? {
          issue: initialIssue,
          handoff_prompt: initialIssue.handoff_prompt,
          active_job: null,
          recent_jobs: [],
          eligible_runtimes: [],
          blocked_runtimes: [],
        }
      : undefined,
    refetchInterval: (query) => {
      const data = query.state.data;
      if (!data) return false;
      const job = data.active_job ?? data.recent_jobs?.[0] ?? null;
      return isActiveAgentJobStatus(job?.status) ? 4_000 : false;
    },
    retry: false,
  });

  useEffect(() => {
    setCopiedPrompt(false);
    setCopiedCommandIdx(null);
    setPlaybookOpen(true);
    setSelectedRuntimeId(null);
    setShowDismissForm(false);
    setDismissReason('');
    setActionFeedback(null);
  }, [issueId]);

  useEffect(() => {
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', closeOnEscape);
    return () => window.removeEventListener('keydown', closeOnEscape);
  }, [onClose]);

  const issue = detailQuery.data?.issue ?? initialIssue ?? null;
  const handoffPrompt = detailQuery.data?.handoff_prompt || issue?.handoff_prompt || '';
  const activeJob = detailQuery.data?.active_job ?? null;
  const recentJobs = detailQuery.data?.recent_jobs ?? [];
  const latestJob = activeJob ?? recentJobs[0] ?? null;
  const eligibleRuntimes = detailQuery.data?.eligible_runtimes ?? [];
  const blockedRuntimes = detailQuery.data?.blocked_runtimes ?? [];
  const resolvedRuntimeId = eligibleRuntimes.some((r) => r.id === selectedRuntimeId)
    ? selectedRuntimeId
    : (eligibleRuntimes[0]?.id ?? null);

  const prevJobStatusRef = useRef<string | null | undefined>(latestJob?.status);
  useEffect(() => {
    const prev = prevJobStatusRef.current;
    const next = latestJob?.status;
    prevJobStatusRef.current = next;
    if (
      prev &&
      (prev === 'queued' || prev === 'claimed' || prev === 'running') &&
      next &&
      next !== 'queued' &&
      next !== 'claimed' &&
      next !== 'running'
    ) {
      void Promise.all([
        queryClient.invalidateQueries({ queryKey: ['workspace', workspaceId, 'issues'] }),
        queryClient.invalidateQueries({
          queryKey: ['workspace', workspaceId, 'portfolio-overview'],
        }),
      ]);
    }
  }, [latestJob?.status, queryClient, workspaceId]);

  const invalidateIssueQueries = async () => {
    await Promise.all([
      queryClient.invalidateQueries({ queryKey: ['workspace', workspaceId, 'issues'] }),
      queryClient.invalidateQueries({
        queryKey: ['workspace', workspaceId, 'portfolio-overview'],
      }),
      queryClient.invalidateQueries({
        queryKey: workspaceIssueDetailQueryOptions(workspaceId, issueId).queryKey,
      }),
    ]);
  };

  const dispatchMutation = useMutation({
    mutationFn: (runtimeId: number | null) =>
      apiFetch<{ job: Record<string, unknown>; issue: OpsIssueDto }>(
        `/api/workspace/issues/${issueId}/dispatch`,
        {
          method: 'POST',
          body: JSON.stringify(runtimeId ? { runtime_id: runtimeId } : {}),
        },
      ),
    onSuccess: async () => {
      setActionFeedback('Dispatched fix job to local coding worker.');
      await invalidateIssueQueries();
    },
  });

  const verifyMutation = useMutation({
    mutationFn: () =>
      apiFetch<{
        passed: boolean | null;
        issue: OpsIssueDto;
        verification_result: OpsIssueVerificationResultJson;
      }>(`/api/workspace/issues/${issueId}/verify`, {
        method: 'POST',
        body: JSON.stringify({}),
      }),
    onSuccess: async (result) => {
      setActionFeedback(
        result.passed === true
          ? 'Verification passed — issue marked resolved.'
          : result.verification_result?.detail || 'Verification probe completed.',
      );
      await invalidateIssueQueries();
    },
  });

  const resolveMutation = useMutation({
    mutationFn: () =>
      apiFetch<{ issue: OpsIssueDto }>(`/api/workspace/issues/${issueId}/submit`, {
        method: 'POST',
        body: JSON.stringify({ mark_resolved: true }),
      }),
    onSuccess: async () => {
      await invalidateIssueQueries();
      onClose();
    },
  });

  const dismissMutation = useMutation({
    mutationFn: (payload: { snooze_hours?: number; reason?: string }) =>
      apiFetch<{ issue: OpsIssueDto }>(`/api/workspace/issues/${issueId}/dismiss`, {
        method: 'POST',
        body: JSON.stringify(payload),
      }),
    onSuccess: async () => {
      await invalidateIssueQueries();
      onClose();
    },
  });

  const mutationPending =
    dispatchMutation.isPending ||
    verifyMutation.isPending ||
    resolveMutation.isPending ||
    dismissMutation.isPending;
  const mutationError =
    dispatchMutation.error ??
    verifyMutation.error ??
    resolveMutation.error ??
    dismissMutation.error ??
    null;

  const handleCopyPrompt = async () => {
    if (!handoffPrompt) return;
    if (!(await copyToClipboard(handoffPrompt))) return;
    setCopiedPrompt(true);
    window.setTimeout(() => {
      setCopiedPrompt(false);
    }, 2000);
  };

  const handleCopyCommand = async (command: string, index: number) => {
    if (!command) return;
    if (!(await copyToClipboard(command))) return;
    setCopiedCommandIdx(index);
    window.setTimeout(() => {
      setCopiedCommandIdx((current) => (current === index ? null : current));
    }, 1800);
  };

  const severityMeta = issue ? issueSeverityMeta(issue.severity) : null;
  const statusMeta = issue ? issueStatusMeta(issue.status) : null;
  const evidence = issue ? parseIssueEvidence(issue.evidence_json) : null;
  const safePrUrl = issue ? isSafeHttpUrl(issue.pr_url) : null;
  const safeJobPrUrl = latestJob?.result_pr_url ? isSafeHttpUrl(latestJob.result_pr_url) : null;
  const verification = issue?.verification_result_json ?? null;
  const playbook = issue?.playbook ?? null;
  const hasActiveJob = Boolean(activeJob || isActiveAgentJobStatus(latestJob?.status));
  const showDispatchControls = Boolean(issue && canDispatchIssueToRuntime(issue) && !hasActiveJob);
  const latestJobStatusMeta = latestJob ? agentJobStatusMeta(latestJob.status) : null;

  const evidenceMetrics = evidence
    ? [
        { label: 'Metric', value: evidence.metric },
        { label: 'Observed', value: evidence.observed },
        { label: 'Threshold', value: evidence.threshold },
        { label: 'Window', value: evidence.window },
        { label: 'Provider', value: evidence.provider },
      ].filter((item): item is { label: string; value: string } => Boolean(item.value))
    : [];

  return (
    <div
      className="arcops-issue-backdrop"
      role="presentation"
      onMouseDown={(event) => {
        if (event.currentTarget === event.target) onClose();
      }}
    >
      <aside
        className="arcops-issue-drawer"
        role="dialog"
        aria-modal="true"
        aria-labelledby="arcops-issue-drawer-title"
      >
        <header className="arcops-issue-drawer-head">
          <div className="arcops-issue-drawer-title-wrap">
            {issue ? (
              <div className="arcops-issue-drawer-product">
                <SiteMark
                  name={issue.site_name}
                  domain={issue.site_domain}
                  logoUrl={issue.site_logo_url}
                  size="small"
                />
                <span>
                  {issue.site_name} · {issue.site_domain}
                </span>
              </div>
            ) : (
              <div className="arcops-issue-drawer-product">
                <span>Ops Issue #{issueId}</span>
              </div>
            )}
            <h2 id="arcops-issue-drawer-title" className="arcops-issue-drawer-title">
              {issue ? issue.title : 'Loading issue…'}
            </h2>
          </div>
          <button
            type="button"
            className="arcops-issue-drawer-close"
            aria-label="Close issue details"
            onClick={onClose}
          >
            <XIcon size={16} aria-hidden="true" />
          </button>
        </header>

        {detailQuery.isPending && !issue ? (
          <div className="arcops-issue-drawer-state">Loading issue details…</div>
        ) : detailQuery.isError && !issue ? (
          <div className="arcops-issue-drawer-state">
            <DashboardError
              title="Issue details are unavailable"
              error={detailQuery.error}
              onRetry={() => void detailQuery.refetch()}
            />
          </div>
        ) : issue && severityMeta && statusMeta && evidence ? (
          <div className="arcops-issue-drawer-body">
            <div className="arcops-issue-badges">
              <Badge variant={severityMeta.badgeVariant}>{severityMeta.label}</Badge>
              <Badge variant={statusMeta.badgeVariant}>{statusMeta.label}</Badge>
              <Badge variant="neutral">{issueKindLabel(issue.kind)}</Badge>
              <Badge variant="secondary">{verificationModeLabel(issue.verification_mode)}</Badge>
            </div>

            <div className="arcops-issue-timestamps">
              <span>
                First seen {formatDateTime(issue.first_seen_at)} (
                {formatRelativeAge(issue.first_seen_at) || 'just now'})
              </span>
              <span>
                Last seen {formatDateTime(issue.last_seen_at)} (
                {formatRelativeAge(issue.last_seen_at) || 'just now'})
              </span>
              {issue.snoozed_until && (
                <span>Snoozed until {formatDateTime(issue.snoozed_until)}</span>
              )}
              {issue.resolved_at && <span>Resolved {formatDateTime(issue.resolved_at)}</span>}
            </div>

            <p className="arcops-issue-summary">{issue.summary}</p>

            {/* Primary Handoff CTA */}
            <section className="arcops-issue-handoff-box" aria-label="Agent handoff">
              <div className="arcops-issue-handoff-head">
                <div>
                  <strong>Hand off to local coding agent</strong>
                  <span>
                    Copies the issue context, evidence, and <code>arcops issue</code> loop command
                    for Claude Code or Codex.
                  </span>
                </div>
                <Button
                  variant="primary"
                  size="sm"
                  icon={copiedPrompt ? CheckIcon : CopyIcon}
                  type="button"
                  disabled={!handoffPrompt}
                  onClick={() => void handleCopyPrompt()}
                >
                  {copiedPrompt ? 'Prompt copied' : 'Hand off to Agent'}
                </Button>
              </div>
              {handoffPrompt && <pre className="arcops-issue-handoff-pre">{handoffPrompt}</pre>}
            </section>

            {/* Gear 3: Dispatch to Local Agent */}
            {(showDispatchControls || latestJob) && (
              <section className="arcops-issue-dispatch-box" aria-label="Dispatch to local agent">
                <div className="arcops-issue-dispatch-head">
                  <div>
                    <strong>Dispatch to local coding worker</strong>
                    <span>
                      Runs an isolated <code>git worktree</code> fix on a bound machine and opens a
                      Draft PR.
                    </span>
                  </div>
                </div>

                {showDispatchControls && (
                  <>
                    {detailQuery.isPending && !detailQuery.data ? (
                      <div className="arcops-issue-dispatch-hint">
                        Checking eligible coding runtimes…
                      </div>
                    ) : eligibleRuntimes.length > 0 ? (
                      <div className="arcops-issue-dispatch-controls">
                        <div className="arcops-issue-dispatch-select">
                          <Select<string>
                            aria-label="Coding worker runtime"
                            value={resolvedRuntimeId ? String(resolvedRuntimeId) : ''}
                            items={eligibleRuntimes.map((rt) => ({
                              value: String(rt.id),
                              label: formatEligibleRuntimeOptionLabel(rt),
                            }))}
                            onValueChange={(value) => {
                              const parsed = Number(value);
                              setSelectedRuntimeId(
                                Number.isInteger(parsed) && parsed > 0 ? parsed : null,
                              );
                            }}
                          />
                        </div>
                        <Button
                          variant="primary"
                          size="sm"
                          icon={PlayIcon}
                          type="button"
                          loading={dispatchMutation.isPending}
                          disabled={mutationPending || !resolvedRuntimeId}
                          onClick={() => {
                            setActionFeedback(null);
                            dispatchMutation.mutate(resolvedRuntimeId);
                          }}
                        >
                          Dispatch to Agent
                        </Button>
                      </div>
                    ) : (
                      <div className="arcops-issue-dispatch-hint">
                        <span>
                          {blockedRuntimes.length > 0
                            ? 'Online runtimes for this domain are private or unowned. Connect your own local coding worker, or use Hand off to Agent above.'
                            : 'Bind this repo on your local coding daemon to enable 1-click worktree dispatch, or use Hand off to Agent above.'}
                        </span>
                        {workspaceSlug && (
                          <Link
                            className="arcops-issue-dispatch-link"
                            to="/w/$workspaceSlug/agents"
                            params={{ workspaceSlug }}
                          >
                            <span>Configure Coding Worker</span>
                            <ArrowRightIcon size={12} aria-hidden="true" />
                          </Link>
                        )}
                      </div>
                    )}

                    {blockedRuntimes.length > 0 && (
                      <div className="arcops-issue-blocked-runtimes" role="status">
                        <div className="arcops-issue-blocked-head">
                          <LockIcon size={13} aria-hidden="true" />
                          <span>
                            {eligibleRuntimes.length > 0
                              ? `${blockedRuntimes.length} other online ${blockedRuntimes.length === 1 ? 'runtime' : 'runtimes'} restricted`
                              : 'Online runtimes unavailable to your account'}
                          </span>
                        </div>
                        <ul className="arcops-issue-blocked-list">
                          {blockedRuntimes.map((rt) => {
                            const policyMeta = runtimeDispatchPolicyMeta(rt.dispatch_policy);
                            return (
                              <li key={rt.runtime_uid} className="arcops-issue-blocked-item">
                                <div className="arcops-issue-blocked-item-head">
                                  <strong>{rt.machine_name}</strong>
                                  <Badge
                                    variant={
                                      rt.denied_code === 'runtime_owner_required'
                                        ? 'warning'
                                        : policyMeta.badgeVariant
                                    }
                                  >
                                    {rt.denied_code === 'runtime_owner_required'
                                      ? 'Unowned'
                                      : policyMeta.shortLabel}
                                  </Badge>
                                </div>
                                <p className="arcops-issue-blocked-item-reason">
                                  {formatBlockedRuntimeExplanation(rt)}
                                </p>
                              </li>
                            );
                          })}
                        </ul>
                      </div>
                    )}
                  </>
                )}

                {latestJob && latestJobStatusMeta && (
                  <div className="arcops-issue-job-card">
                    <div className="arcops-issue-job-head">
                      <div className="arcops-issue-job-meta">
                        <Badge variant={latestJobStatusMeta.badgeVariant}>
                          {latestJobStatusMeta.label}
                        </Badge>
                        <span>
                          {latestJob.runtime_name || 'Unassigned'}
                          {latestJob.driver ? ` · ${latestJob.driver}` : ''}
                        </span>
                      </div>
                      <span className="arcops-issue-job-time">
                        {isActiveAgentJobStatus(latestJob.status)
                          ? 'Live · polling every 4s'
                          : formatRelativeAge(latestJob.updated_at) || 'just now'}
                      </span>
                    </div>

                    {latestJob.error_message && (
                      <div className="arcops-issue-error" role="alert">
                        {latestJob.error_message}
                      </div>
                    )}

                    {latestJob.result_summary && (
                      <p className="arcops-issue-job-summary">{latestJob.result_summary}</p>
                    )}

                    {(safeJobPrUrl || latestJob.result_pr_url) && (
                      <div className="arcops-issue-job-pr">
                        {safeJobPrUrl ? (
                          <a
                            href={safeJobPrUrl}
                            target="_blank"
                            rel="noopener noreferrer"
                            className="arcops-issue-ext-link"
                          >
                            <span>{safeJobPrUrl}</span>
                            <ArrowSquareOutIcon size={12} aria-hidden="true" />
                          </a>
                        ) : (
                          <span>{latestJob.result_pr_url}</span>
                        )}
                      </div>
                    )}

                    {latestJob.log_tail && (
                      <pre className="arcops-issue-job-log">{latestJob.log_tail}</pre>
                    )}
                  </div>
                )}
              </section>
            )}

            {/* Recommended Playbook */}
            {playbook && (
              <section className="arcops-issue-playbook-card" aria-label="Recommended playbook">
                <button
                  type="button"
                  className="arcops-issue-playbook-toggle"
                  aria-expanded={playbookOpen}
                  onClick={() => setPlaybookOpen((prev) => !prev)}
                >
                  <span className="arcops-issue-playbook-title-wrap">
                    {playbookOpen ? (
                      <CaretDownIcon size={14} aria-hidden="true" />
                    ) : (
                      <CaretRightIcon size={14} aria-hidden="true" />
                    )}
                    <strong>Recommended Playbook</strong>
                  </span>
                  <span className="arcops-issue-playbook-count">
                    {playbook.steps.length} {playbook.steps.length === 1 ? 'step' : 'steps'}
                  </span>
                </button>

                {playbookOpen && (
                  <div className="arcops-issue-playbook-body">
                    <p className="arcops-issue-playbook-summary">{playbook.summary}</p>

                    {playbook.steps.length > 0 && (
                      <ol className="arcops-issue-playbook-steps">
                        {playbook.steps.map((step, idx) => (
                          <li key={idx}>{step}</li>
                        ))}
                      </ol>
                    )}

                    {playbook.recommended_commands.length > 0 && (
                      <div className="arcops-issue-playbook-commands">
                        <span className="arcops-issue-sublabel">Recommended commands</span>
                        <ul>
                          {playbook.recommended_commands.map((cmd, idx) => (
                            <li key={idx} className="arcops-issue-playbook-cmd-row">
                              <code>{cmd}</code>
                              <Button
                                variant="ghost"
                                size="sm"
                                icon={copiedCommandIdx === idx ? CheckIcon : CopyIcon}
                                type="button"
                                onClick={() => void handleCopyCommand(cmd, idx)}
                              >
                                {copiedCommandIdx === idx ? 'Copied' : 'Copy'}
                              </Button>
                            </li>
                          ))}
                        </ul>
                      </div>
                    )}

                    {playbook.verification_hint && (
                      <div className="arcops-issue-playbook-verify">
                        <strong>Verification:</strong> {playbook.verification_hint}
                      </div>
                    )}
                  </div>
                )}
              </section>
            )}

            {/* Action Feedback / Errors */}
            {actionFeedback && (
              <div className="arcops-issue-feedback" role="status">
                {actionFeedback}
              </div>
            )}
            {mutationError && (
              <div className="arcops-issue-error" role="alert">
                {mutationError instanceof Error ? mutationError.message : 'Action failed.'}
              </div>
            )}

            {/* Secondary Triage Actions */}
            {(canVerifyIssueNow(issue) ||
              canMarkIssueResolved(issue) ||
              canSnoozeOrDismissIssue(issue)) && (
              <section className="arcops-issue-actions-bar" aria-label="Issue actions">
                <div className="arcops-issue-actions-row">
                  {canVerifyIssueNow(issue) && (
                    <Button
                      variant="secondary"
                      size="sm"
                      icon={ShieldCheckIcon}
                      type="button"
                      loading={verifyMutation.isPending}
                      disabled={mutationPending}
                      onClick={() => {
                        setActionFeedback(null);
                        verifyMutation.mutate();
                      }}
                    >
                      Verify now
                    </Button>
                  )}
                  {canMarkIssueResolved(issue) && (
                    <Button
                      variant="secondary"
                      size="sm"
                      icon={CheckCircleIcon}
                      type="button"
                      loading={resolveMutation.isPending}
                      disabled={mutationPending}
                      onClick={() => resolveMutation.mutate()}
                    >
                      Mark resolved
                    </Button>
                  )}
                  {canSnoozeOrDismissIssue(issue) && (
                    <Button
                      variant="ghost"
                      size="sm"
                      icon={ClockIcon}
                      type="button"
                      loading={
                        dismissMutation.isPending && dismissMutation.variables?.snooze_hours === 24
                      }
                      disabled={mutationPending}
                      onClick={() => dismissMutation.mutate({ snooze_hours: 24 })}
                    >
                      Snooze 24h
                    </Button>
                  )}
                  {canSnoozeOrDismissIssue(issue) && (
                    <Button
                      variant="ghost"
                      size="sm"
                      icon={ProhibitIcon}
                      type="button"
                      disabled={mutationPending}
                      onClick={() => setShowDismissForm((prev) => !prev)}
                    >
                      Dismiss
                    </Button>
                  )}
                </div>

                {showDismissForm && canSnoozeOrDismissIssue(issue) && (
                  <form
                    className="arcops-issue-dismiss-form"
                    onSubmit={(event) => {
                      event.preventDefault();
                      const trimmed = dismissReason.trim();
                      dismissMutation.mutate(trimmed ? { reason: trimmed } : {});
                    }}
                  >
                    <Input
                      label="Dismiss reason (optional)"
                      value={dismissReason}
                      onChange={(event) => setDismissReason(event.target.value)}
                      placeholder="Intentional change or false positive…"
                      maxLength={300}
                    />
                    <div className="arcops-issue-dismiss-actions">
                      <Button
                        variant="secondary"
                        size="sm"
                        type="button"
                        disabled={dismissMutation.isPending}
                        onClick={() => setShowDismissForm(false)}
                      >
                        Cancel
                      </Button>
                      <Button
                        variant="destructive"
                        size="sm"
                        type="submit"
                        loading={
                          dismissMutation.isPending && !dismissMutation.variables?.snooze_hours
                        }
                        disabled={mutationPending}
                      >
                        Confirm dismiss
                      </Button>
                    </div>
                  </form>
                )}
              </section>
            )}

            {/* Structured Evidence */}
            <section className="arcops-issue-section" aria-label="Evidence">
              <h3 className="arcops-issue-section-title">Evidence</h3>
              {evidenceMetrics.length > 0 && (
                <dl className="arcops-issue-evidence-grid">
                  {evidenceMetrics.map((item) => (
                    <div key={item.label} className="arcops-issue-evidence-card">
                      <dt>{item.label}</dt>
                      <dd>{item.value}</dd>
                    </div>
                  ))}
                </dl>
              )}

              {evidence.detail && <div className="arcops-issue-detail-note">{evidence.detail}</div>}

              {evidence.urls.length > 0 && (
                <div className="arcops-issue-url-list">
                  <span className="arcops-issue-sublabel">Affected URLs</span>
                  <ul>
                    {evidence.urls.map((entry) => (
                      <li key={entry.raw}>
                        {entry.safeHref ? (
                          <a
                            href={entry.safeHref}
                            target="_blank"
                            rel="noopener noreferrer"
                            className="arcops-issue-ext-link"
                          >
                            <span>{entry.raw}</span>
                            <ArrowSquareOutIcon size={12} aria-hidden="true" />
                          </a>
                        ) : (
                          <span>{entry.raw}</span>
                        )}
                      </li>
                    ))}
                  </ul>
                </div>
              )}

              {evidence.stalePaths.length > 0 && (
                <div className="arcops-issue-url-list">
                  <span className="arcops-issue-sublabel">Stale Fact Sheet paths</span>
                  <ul>
                    {evidence.stalePaths.map((path) => (
                      <li key={path}>
                        <code>{path}</code>
                      </li>
                    ))}
                  </ul>
                </div>
              )}

              {evidence.extra.length > 0 && (
                <dl className="arcops-issue-kv-list">
                  {evidence.extra.map((item) => (
                    <div key={item.key}>
                      <dt>{item.key}</dt>
                      <dd>{item.value}</dd>
                    </div>
                  ))}
                </dl>
              )}

              {evidenceMetrics.length === 0 &&
                !evidence.detail &&
                evidence.urls.length === 0 &&
                evidence.stalePaths.length === 0 &&
                evidence.extra.length === 0 && (
                  <p className="arcops-issue-empty-copy">No structured evidence attached.</p>
                )}
            </section>

            {/* Ownership, PR & Verification */}
            {(issue.claimed_by_label ||
              issue.claimed_by_type ||
              safePrUrl ||
              issue.pr_url ||
              issue.resolution_note ||
              verification) && (
              <section className="arcops-issue-section" aria-label="Resolution and verification">
                <h3 className="arcops-issue-section-title">Progress &amp; Verification</h3>
                <dl className="arcops-issue-kv-list">
                  {(issue.claimed_by_label || issue.claimed_by_type) && (
                    <div>
                      <dt>Claimed by</dt>
                      <dd>
                        {issue.claimed_by_label || 'Agent'}
                        {issue.claimed_by_type ? ` (${issue.claimed_by_type})` : ''}
                        {issue.claimed_at ? ` · ${formatRelativeAge(issue.claimed_at)}` : ''}
                      </dd>
                    </div>
                  )}
                  {(safePrUrl || issue.pr_url) && (
                    <div>
                      <dt>Pull request</dt>
                      <dd>
                        {safePrUrl ? (
                          <a
                            href={safePrUrl}
                            target="_blank"
                            rel="noopener noreferrer"
                            className="arcops-issue-ext-link"
                          >
                            <span>{safePrUrl}</span>
                            <ArrowSquareOutIcon size={12} aria-hidden="true" />
                          </a>
                        ) : (
                          <span>{issue.pr_url}</span>
                        )}
                      </dd>
                    </div>
                  )}
                  {issue.resolution_note && (
                    <div>
                      <dt>Resolution note</dt>
                      <dd>{issue.resolution_note}</dd>
                    </div>
                  )}
                </dl>

                {verification && (
                  <div
                    className="arcops-issue-verify-card"
                    data-status={
                      verification.passed === true
                        ? 'passed'
                        : verification.passed === false
                          ? 'failed'
                          : 'pending'
                    }
                  >
                    <div className="arcops-issue-verify-head">
                      <strong>
                        {verification.passed === true
                          ? 'Verification passed'
                          : verification.passed === false
                            ? 'Verification failed'
                            : verification.pending_window
                              ? 'Awaiting verification window'
                              : 'Verification checked'}
                      </strong>
                      <span>{formatDateTime(verification.checked_at)}</span>
                    </div>
                    <p>{verification.detail}</p>
                    {verification.verify_after && (
                      <small>
                        Scheduled check after {formatDateTime(verification.verify_after)}
                      </small>
                    )}
                  </div>
                )}
              </section>
            )}
          </div>
        ) : null}
      </aside>
    </div>
  );
}
