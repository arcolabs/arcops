import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useEffect, useMemo, useRef, useState } from 'react';
import { Badge } from '@cloudflare/kumo/components/badge';
import { Button } from '@cloudflare/kumo/components/button';
import { LayerCard } from '@cloudflare/kumo/components/layer-card';
import {
  ArrowRightIcon,
  CheckCircleIcon,
  PaperPlaneRightIcon,
  PencilSimpleIcon,
  WarningCircleIcon,
  XIcon,
} from '@phosphor-icons/react';

import { formatCount } from '@/ui/format';
import { channelBadgeLabel } from '@/ui/inbox';
import type { PortfolioPendingApproval } from '@/ui/query-options';
import { apiFetch, QueryRequestError } from '@/ui/query-request';
import { SiteMark } from '@/ui/site-mark';
import { formatRelativeAge, orderPendingApprovals } from './overview-view-state';

type SafetyBlockDetails = {
  message: string;
  flags: string[];
  details: string[];
};

function parseSafetyBlockError(err: unknown): SafetyBlockDetails | null {
  if (
    !(err instanceof QueryRequestError) ||
    err.status !== 422 ||
    !err.body ||
    typeof err.body !== 'object'
  ) {
    return null;
  }
  const envelope = (err.body as { error?: unknown }).error;
  if (!envelope || typeof envelope !== 'object') return null;
  const errObj = envelope as {
    code?: unknown;
    message?: unknown;
    detail?: { safety_flags?: unknown; details?: unknown };
  };
  if (errObj.code !== 'outbound_safety_blocked') return null;
  const flags = Array.isArray(errObj.detail?.safety_flags)
    ? errObj.detail.safety_flags.filter(
        (v): v is string => typeof v === 'string' && v.trim() !== '',
      )
    : [];
  const details = Array.isArray(errObj.detail?.details)
    ? errObj.detail.details.filter((v): v is string => typeof v === 'string' && v.trim() !== '')
    : [];
  return {
    message:
      typeof errObj.message === 'string'
        ? errObj.message
        : 'Draft approval blocked by outbound safety checks.',
    flags,
    details,
  };
}

function shouldOfferInboundExpand(text: string): boolean {
  if (text.length > 260) return true;
  let lines = 1;
  for (let i = 0; i < text.length; i += 1) {
    if (text.charCodeAt(i) === 10) {
      lines += 1;
      if (lines > 4) return true;
    }
  }
  return false;
}

function ApprovalDecisionCard({
  workspaceId,
  approval,
  highlighted,
  onOpenInbox,
  onClearSelectedApproval,
  onActionDone,
}: {
  workspaceId: string;
  approval: PortfolioPendingApproval;
  highlighted: boolean;
  onOpenInbox: (siteId: number, threadId: number, draftId: number) => void;
  onClearSelectedApproval: () => void;
  onActionDone: (message: string) => void;
}) {
  const queryClient = useQueryClient();
  const cardRef = useRef<HTMLElement>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);

  const initialDraftBody = approval.draft_body || approval.draft_preview || '';
  const [editing, setEditing] = useState(false);
  const [editedText, setEditedText] = useState(initialDraftBody);
  const [inboundExpanded, setInboundExpanded] = useState(false);
  const [notesExpanded, setNotesExpanded] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [safetyBlock, setSafetyBlock] = useState<SafetyBlockDetails | null>(null);

  useEffect(() => {
    setEditedText(approval.draft_body || approval.draft_preview || '');
  }, [approval.draft_body, approval.draft_id, approval.draft_preview]);

  useEffect(() => {
    if (!highlighted) return;
    cardRef.current?.scrollIntoView({ behavior: 'smooth', block: 'center' });
  }, [highlighted]);

  useEffect(() => {
    if (!editing) return;
    window.requestAnimationFrame(() => {
      textareaRef.current?.focus();
    });
  }, [editing]);

  const invalidateApprovalQueries = async () => {
    await Promise.all([
      queryClient.invalidateQueries({ queryKey: ['workspace', workspaceId, 'portfolio-overview'] }),
      queryClient.invalidateQueries({ queryKey: ['workspace', workspaceId, 'issues'] }),
      queryClient.invalidateQueries({ queryKey: ['workspace', workspaceId, 'inbox'] }),
    ]);
  };

  const approveMutation = useMutation({
    mutationFn: (payload: { bodyText?: string }) =>
      apiFetch<Record<string, unknown>>(
        `/api/sites/${approval.site_id}/inbox/threads/${approval.thread_id}/drafts/${approval.draft_id}/approve`,
        {
          method: 'POST',
          body: JSON.stringify({
            send: true,
            ...(payload.bodyText !== undefined ? { body_text: payload.bodyText } : {}),
          }),
        },
      ),
    onMutate: () => {
      setActionError(null);
      setSafetyBlock(null);
    },
    onSuccess: async (data) => {
      if (highlighted) onClearSelectedApproval();
      const queued = Boolean(
        data && typeof data === 'object' && 'delivery' in data && data.delivery,
      );
      onActionDone(
        queued
          ? `Approved and queued reply to ${approval.customer_label} (${approval.site_name}) for delivery.`
          : `Sent reply to ${approval.customer_label} (${approval.site_name}).`,
      );
      await invalidateApprovalQueries();
    },
    onError: (err) => {
      const blocked = parseSafetyBlockError(err);
      if (blocked) {
        setSafetyBlock(blocked);
        setEditing(true);
        return;
      }
      setActionError(err instanceof Error ? err.message : 'Failed to send reply.');
    },
  });

  const rejectMutation = useMutation({
    mutationFn: () =>
      apiFetch<Record<string, unknown>>(
        `/api/sites/${approval.site_id}/inbox/threads/${approval.thread_id}/drafts/${approval.draft_id}/reject`,
        {
          method: 'POST',
          body: JSON.stringify({}),
        },
      ),
    onMutate: () => {
      setActionError(null);
      setSafetyBlock(null);
    },
    onSuccess: async () => {
      if (highlighted) onClearSelectedApproval();
      onActionDone(`Rejected draft for ${approval.customer_label} (${approval.site_name}).`);
      await invalidateApprovalQueries();
    },
    onError: (err) => {
      setActionError(err instanceof Error ? err.message : 'Failed to reject draft.');
    },
  });

  const busy = approveMutation.isPending || rejectMutation.isPending;
  const isTg = approval.channel === 'telegram';
  const displayedSafetyFlags = safetyBlock?.flags.length
    ? safetyBlock.flags
    : approval.safety_flags;
  const hasSafetyWarning = displayedSafetyFlags.length > 0 || Boolean(safetyBlock);
  const inboundText = approval.latest_inbound_text?.trim() || '';
  const showExpandInbound = inboundText ? shouldOfferInboundExpand(inboundText) : false;
  const distinctEmail =
    approval.customer_email &&
    approval.customer_email.toLowerCase() !== approval.customer_label.toLowerCase()
      ? approval.customer_email
      : null;

  const handleSend = () => {
    if (editing) {
      const trimmed = editedText.trim();
      if (!trimmed) {
        setActionError('Reply text cannot be empty.');
        return;
      }
      approveMutation.mutate({ bodyText: trimmed });
      return;
    }
    approveMutation.mutate({});
  };

  return (
    <article
      ref={cardRef}
      className="arcops-approval-card"
      data-highlighted={highlighted ? 'true' : undefined}
      data-safety={hasSafetyWarning ? 'warning' : undefined}
    >
      <div className="arcops-approval-card-head">
        <div className="arcops-approval-card-meta">
          <SiteMark
            name={approval.site_name}
            domain={approval.site_domain}
            logoUrl={approval.site_logo_url}
            size="small"
          />
          <span className="arcops-approval-card-site">{approval.site_name}</span>
          <span className="arcops-overview-badge" data-tone={isTg ? 'telegram' : 'muted'}>
            {channelBadgeLabel(approval.channel, approval.visibility)}
          </span>
          {approval.draft_source !== 'human' && (
            <span className="arcops-overview-badge">Agent draft</span>
          )}
          {hasSafetyWarning && (
            <Badge variant="warning">
              {displayedSafetyFlags.length > 0
                ? `${displayedSafetyFlags.length} safety ${displayedSafetyFlags.length === 1 ? 'flag' : 'flags'}`
                : 'Safety check'}
            </Badge>
          )}
          <span className="arcops-overview-thread-time">
            {formatRelativeAge(approval.created_at)}
          </span>
        </div>

        <button
          type="button"
          className="arcops-approval-open-link"
          onClick={() => onOpenInbox(approval.site_id, approval.thread_id, approval.draft_id)}
        >
          <span>Open in Inbox</span>
          <ArrowRightIcon size={12} aria-hidden="true" />
        </button>
      </div>

      <div className="arcops-approval-subject-row">
        <strong className="arcops-approval-subject">
          {approval.subject || approval.customer_label}
        </strong>
        <span className="arcops-approval-customer">
          {approval.customer_label}
          {distinctEmail ? ` · ${distinctEmail}` : ''}
        </span>
      </div>

      {inboundText && (
        <div className="arcops-approval-customer-box">
          <div className="arcops-approval-box-label">
            <span>Customer</span>
            {showExpandInbound && (
              <button
                type="button"
                className="arcops-approval-inline-toggle"
                onClick={() => setInboundExpanded((prev) => !prev)}
              >
                {inboundExpanded ? 'Show less' : 'Show more'}
              </button>
            )}
          </div>
          <p
            className={
              inboundExpanded
                ? 'arcops-approval-customer-text'
                : 'arcops-approval-customer-text is-clamped'
            }
          >
            {inboundText}
          </p>
        </div>
      )}

      {approval.investigation_summary && (
        <div className="arcops-approval-notes-wrap">
          <button
            type="button"
            className="arcops-approval-inline-toggle"
            onClick={() => setNotesExpanded((prev) => !prev)}
          >
            {notesExpanded ? 'Hide agent investigation notes' : 'Show agent investigation notes'}
          </button>
          {notesExpanded && (
            <p className="arcops-approval-notes-body">{approval.investigation_summary}</p>
          )}
        </div>
      )}

      <div className="arcops-approval-reply-box">
        <div className="arcops-approval-box-label">
          <span>{editing ? 'Edit reply' : 'Proposed reply'}</span>
        </div>
        {editing ? (
          <textarea
            ref={textareaRef}
            className="arcops-approval-textarea"
            aria-label={`Edit reply for ${approval.customer_label}`}
            rows={6}
            value={editedText}
            disabled={busy}
            onChange={(e) => setEditedText(e.target.value)}
          />
        ) : (
          <div className="arcops-approval-reply-body">{initialDraftBody}</div>
        )}
      </div>

      {hasSafetyWarning && (
        <div className="arcops-approval-safety" role="alert">
          <WarningCircleIcon size={16} aria-hidden="true" />
          <div className="arcops-approval-safety-text">
            <strong>
              {safetyBlock
                ? safetyBlock.message
                : 'Outbound safety flag detected — review wording before sending'}
            </strong>
            {safetyBlock && safetyBlock.details.length > 0 ? (
              <span>{safetyBlock.details.join(' · ')}</span>
            ) : (
              displayedSafetyFlags.length > 0 && (
                <span>Flags: {displayedSafetyFlags.join(', ')}</span>
              )
            )}
          </div>
        </div>
      )}

      {actionError && (
        <div className="arcops-approval-error" role="alert">
          {actionError}
        </div>
      )}

      <div className="arcops-approval-actions">
        <div className="arcops-approval-actions-left">
          <Button
            variant="primary"
            size="sm"
            icon={PaperPlaneRightIcon}
            type="button"
            loading={approveMutation.isPending}
            disabled={busy}
            onClick={handleSend}
          >
            {editing ? 'Save & Send' : hasSafetyWarning ? 'Review & Send' : 'Approve & Send'}
          </Button>
          {editing ? (
            <Button
              variant="secondary"
              size="sm"
              type="button"
              disabled={busy}
              onClick={() => {
                setEditing(false);
                setEditedText(initialDraftBody);
                setActionError(null);
              }}
            >
              Cancel edit
            </Button>
          ) : (
            <Button
              variant="secondary"
              size="sm"
              icon={PencilSimpleIcon}
              type="button"
              disabled={busy}
              onClick={() => setEditing(true)}
            >
              Edit
            </Button>
          )}
        </div>

        <Button
          variant="ghost"
          size="sm"
          icon={XIcon}
          type="button"
          loading={rejectMutation.isPending}
          disabled={busy}
          onClick={() => rejectMutation.mutate()}
        >
          Reject
        </Button>
      </div>
    </article>
  );
}

export function ApprovalCardsSection({
  sectionRef,
  workspaceId,
  approvals,
  selectedApprovalDraftId,
  onOpenInbox,
  onClearSelectedApproval,
}: {
  sectionRef?: React.RefObject<HTMLDivElement | null>;
  workspaceId: string;
  approvals: readonly PortfolioPendingApproval[];
  selectedApprovalDraftId?: number;
  onOpenInbox: (siteId: number, threadId: number, draftId: number) => void;
  onClearSelectedApproval: () => void;
}) {
  const [feedbackBanner, setFeedbackBanner] = useState<string | null>(null);
  const [dismissedMissingId, setDismissedMissingId] = useState<number | null>(null);

  const orderedApprovals = useMemo(
    () => orderPendingApprovals(approvals, selectedApprovalDraftId),
    [approvals, selectedApprovalDraftId],
  );

  useEffect(() => {
    if (!feedbackBanner) return undefined;
    const timer = window.setTimeout(() => setFeedbackBanner(null), 6_000);
    return () => window.clearTimeout(timer);
  }, [feedbackBanner]);

  const showMissingNotice =
    Boolean(selectedApprovalDraftId && selectedApprovalDraftId > 0) &&
    dismissedMissingId !== selectedApprovalDraftId &&
    !orderedApprovals.some((a) => a.draft_id === selectedApprovalDraftId);

  if (orderedApprovals.length === 0 && !feedbackBanner && !showMissingNotice) {
    return null;
  }

  return (
    <LayerCard
      ref={sectionRef}
      id="pending-approvals"
      className="arcops-overview-panel"
      render={<section aria-label="Pending Approvals" />}
    >
      <div className="arcops-overview-panel-head">
        <div className="arcops-overview-queue-title-wrap">
          <h2 className="arcops-overview-panel-title">Pending Approvals</h2>
          <Badge variant={orderedApprovals.length > 0 ? 'warning' : 'success'}>
            {formatCount(orderedApprovals.length)}
          </Badge>
        </div>
        <span className="arcops-overview-panel-desc">
          Approve, edit, or reject queued customer replies directly without leaving Overview.
        </span>
      </div>

      {feedbackBanner && (
        <div className="arcops-approval-feedback" role="status">
          <span className="arcops-approval-feedback-main">
            <CheckCircleIcon size={16} weight="fill" aria-hidden="true" />
            <span>{feedbackBanner}</span>
          </span>
          <button
            type="button"
            className="arcops-approval-inline-toggle"
            onClick={() => setFeedbackBanner(null)}
          >
            Dismiss
          </button>
        </div>
      )}

      {showMissingNotice && selectedApprovalDraftId && (
        <div className="arcops-approval-missing" role="status">
          <span>
            Draft #{selectedApprovalDraftId} is not in the active pending queue (it may already be
            sent, rejected, or outside the latest 100 items — check Inbox to confirm).
          </span>
          <button
            type="button"
            className="arcops-approval-inline-toggle"
            onClick={() => {
              setDismissedMissingId(selectedApprovalDraftId);
              onClearSelectedApproval();
            }}
          >
            Dismiss
          </button>
        </div>
      )}

      {orderedApprovals.length > 0 && (
        <div className="arcops-approval-list">
          {orderedApprovals.map((approval) => (
            <ApprovalDecisionCard
              key={approval.draft_id}
              workspaceId={workspaceId}
              approval={approval}
              highlighted={approval.draft_id === selectedApprovalDraftId}
              onOpenInbox={onOpenInbox}
              onClearSelectedApproval={onClearSelectedApproval}
              onActionDone={(msg) => setFeedbackBanner(msg)}
            />
          ))}
        </div>
      )}
    </LayerCard>
  );
}
