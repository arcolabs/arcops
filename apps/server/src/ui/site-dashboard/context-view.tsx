import { useEffect, useMemo, useRef, useState, type CSSProperties } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { Badge } from '@cloudflare/kumo/components/badge';
import { Button } from '@cloudflare/kumo/components/button';
import { Empty } from '@cloudflare/kumo/components/empty';
import { LayerCard } from '@cloudflare/kumo/components/layer-card';
import { diffLines } from 'diff';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';

import { formatRelative } from '@/ui/format';
import { utcDayKey } from '@/lib/utc-day';
import { apiFetch } from '@/ui/query-request';
import {
  contextApprovalActionsQueryOptions,
  siteContextNodeQueryOptions,
  siteContextQueryOptions,
  siteFactsQueryOptions,
  type ContextApprovalAction,
  type SiteContextNode,
  type SiteContextVersion,
  type SiteFactPolicy,
} from '@/ui/query-options';
import './context-view.css';

function jsonRequest(method: 'POST' | 'PUT' | 'DELETE', body: unknown = {}): RequestInit {
  return { method, body: JSON.stringify(body) };
}

function errorMessage(error: unknown): string | null {
  return error instanceof Error ? error.message : null;
}

async function applyApprovedContextAction(actionId: number): Promise<void> {
  let current = (await apiFetch<{ action: ContextApprovalAction }>(`/api/actions/${actionId}`))
    .action;
  if (current.approvalState === 'required') {
    current = (
      await apiFetch<{ action: ContextApprovalAction }>(
        `/api/actions/${actionId}/approve`,
        jsonRequest('POST'),
      )
    ).action;
  }
  if (current.executionState === 'failed') {
    current = (
      await apiFetch<{ action: ContextApprovalAction }>(
        `/api/actions/${actionId}/retry`,
        jsonRequest('POST'),
      )
    ).action;
  }
  if (current.executionState === 'pending') {
    await apiFetch(`/api/actions/${actionId}/run`, jsonRequest('POST'));
    return;
  }
  if (current.executionState === 'running' || current.executionState === 'succeeded') return;
  throw new Error(`Context action cannot run from ${current.executionState}.`);
}

function statusBadge(status: SiteContextNode['status']) {
  if (status === 'active') return <Badge variant="neutral">Active</Badge>;
  if (status === 'stale')
    return (
      <Badge variant="warning" appearance="dot">
        Stale
      </Badge>
    );
  if (status === 'unavailable')
    return (
      <Badge variant="error" appearance="dot">
        Unavailable
      </Badge>
    );
  return <Badge variant="secondary">Archived</Badge>;
}

function ContextNavigator({
  nodes,
  selectedId,
  refreshing,
  refreshError,
  onSelect,
}: {
  nodes: SiteContextNode[];
  selectedId: number | null;
  refreshing: boolean;
  refreshError: boolean;
  onSelect: (id: number) => void;
}) {
  const mobilePickerRef = useRef<HTMLDetailsElement>(null);
  const documents = nodes.filter((node) => node.kind !== 'root');
  const selectedDocument = documents.find((node) => node.id === selectedId);
  const active = documents.filter((node) => node.status !== 'archived');
  const archived = documents.filter((node) => node.status === 'archived');

  const rows = (items: SiteContextNode[], closeMobilePicker = false) =>
    items.map((node) => {
      const depth = Math.max(0, node.path.split('/').length - 1);
      return (
        <li key={node.id} style={{ '--context-depth': depth } as CSSProperties}>
          <button
            type="button"
            className="arcops-contextual-sidebar-link arcops-context-tree-item"
            data-active={selectedId === node.id ? '' : undefined}
            aria-current={selectedId === node.id ? 'page' : undefined}
            onClick={() => {
              onSelect(node.id);
              if (closeMobilePicker && mobilePickerRef.current)
                mobilePickerRef.current.open = false;
            }}
          >
            <span>{node.title}</span>
          </button>
        </li>
      );
    });

  const tree = (closeMobilePicker = false) => (
    <nav className="arcops-context-tree" aria-label="Product Context documents">
      <section>
        {active.length > 0 ? (
          <ol>{rows(active, closeMobilePicker)}</ol>
        ) : (
          <p>No matching documents.</p>
        )}
      </section>
      {archived.length > 0 && (
        <section>
          <span className="arcops-contextual-sidebar-group-label">Archived</span>
          <ol>{rows(archived, closeMobilePicker)}</ol>
        </section>
      )}
    </nav>
  );

  return (
    <aside className="arcops-context-navigator">
      <header className="arcops-contextual-sidebar-header">
        <strong>Context</strong>
      </header>
      <div className="arcops-contextual-sidebar-list arcops-context-desktop-navigation">
        {tree()}
      </div>
      <details className="arcops-context-mobile-picker" ref={mobilePickerRef}>
        <summary>
          <span>
            <small>Document</small>
            <strong>{selectedDocument?.title ?? 'Choose document'}</strong>
          </span>
          <span aria-hidden="true">Change</span>
        </summary>
        <div className="arcops-context-mobile-picker-panel">{tree(true)}</div>
      </details>
      {refreshing && (
        <p className="arcops-context-refresh" role="status">
          Refreshing documents…
        </p>
      )}
      {refreshError && (
        <p className="arcops-context-draft-warning" role="alert">
          Document refresh failed. Cached documents remain available.
        </p>
      )}
    </aside>
  );
}

function MarkdownDocument({ node }: { node: SiteContextNode }) {
  const frontmatter = Object.entries(node.frontmatter ?? {});
  return (
    <article>
      {frontmatter.length > 0 && (
        <dl className="arcops-context-properties">
          {frontmatter.map(([key, value]) => (
            <div key={key}>
              <dt>{key}</dt>
              <dd>
                {Array.isArray(value)
                  ? value.join(', ')
                  : typeof value === 'object'
                    ? JSON.stringify(value)
                    : String(value)}
              </dd>
            </div>
          ))}
        </dl>
      )}
      {node.bodyMd?.trim() ? (
        <div className="arcops-context-markdown">
          <ReactMarkdown
            remarkPlugins={[remarkGfm]}
            components={{
              a: ({ href, children }) => (
                <a href={href} target="_blank" rel="noreferrer">
                  {children}
                </a>
              ),
            }}
          >
            {node.bodyMd}
          </ReactMarkdown>
        </div>
      ) : (
        <div className="arcops-context-empty-copy">
          <strong>No content yet</strong>
          <p>
            Add the stable facts and constraints this document should contribute to product
            decisions.
          </p>
        </div>
      )}
    </article>
  );
}

function ContextDocumentSurface({
  node,
  refreshing,
  refreshError,
}: {
  node: SiteContextNode;
  refreshing: boolean;
  refreshError: boolean;
}) {
  return (
    <main className="arcops-context-surface">
      <header className="arcops-context-document-header">
        <div>
          <div className="arcops-context-document-meta">
            {statusBadge(node.status)}
            <span>Version {node.version}</span>
            {node.writePolicy !== 'human_review' && (
              <span>{node.writePolicy === 'ci_sync' ? 'CI-synced' : 'Agent-owned'}</span>
            )}
            {refreshing && <span role="status">Refreshing…</span>}
            {refreshError && (
              <span className="arcops-context-refresh-error" role="alert">
                Refresh failed · cached version shown
              </span>
            )}
          </div>
          <h1>{node.title}</h1>
        </div>
      </header>
      <MarkdownDocument node={node} />
    </main>
  );
}

function proposalBody(node: SiteContextNode, action: ContextApprovalAction): string {
  const current = node.bodyMd ?? '';
  const payload = action.payloadJson ?? {};
  if (typeof payload.appendMd === 'string') {
    return [current.trim(), payload.appendMd.trim()].filter(Boolean).join('\n\n');
  }
  if (typeof payload.bodyMd === 'string') return payload.bodyMd;
  if (payload.bodyMd === null) return '';
  return current;
}

function ProposalDiff({ node, action }: { node: SiteContextNode; action: ContextApprovalAction }) {
  const current = node.bodyMd ?? '';
  const proposed = proposalBody(node, action);
  const changes = diffLines(current, proposed);
  const hasBodyChange = changes.some((change) => change.added || change.removed);
  return (
    <div className="arcops-context-proposal-diff" aria-label="Proposed unified diff">
      <div>
        <span>--- current</span>
        <span>+++ proposal</span>
      </div>
      {hasBodyChange ? (
        changes.map((change, changeIndex) => {
          const lines = change.value.split('\n');
          if (lines.at(-1) === '') lines.pop();
          const prefix = change.added ? '+' : change.removed ? '−' : ' ';
          return lines.map((line, lineIndex) => (
            <code
              className={change.added ? 'is-added' : change.removed ? 'is-removed' : undefined}
              key={`${changeIndex}-${lineIndex}`}
            >
              {prefix}
              {line || ' '}
            </code>
          ));
        })
      ) : (
        <p>No Markdown body change.</p>
      )}
    </div>
  );
}

function ContextProposals({
  workspaceSlug,
  siteId,
  node,
  actions,
  loading,
  queryError,
  canApprove,
  pendingId,
  mutationError,
  onRetry,
  onApprove,
  onReject,
}: {
  workspaceSlug: string;
  siteId: number;
  node: SiteContextNode;
  actions: ContextApprovalAction[];
  loading: boolean;
  queryError: string | null;
  canApprove: boolean;
  pendingId: number | null;
  mutationError: string | null;
  onRetry: () => void;
  onApprove: (action: ContextApprovalAction) => void;
  onReject: (action: ContextApprovalAction) => void;
}) {
  return (
    <section className="arcops-context-inspector-section" aria-labelledby="context-proposals-title">
      <header>
        <h2 id="context-proposals-title">Proposals</h2>
        {actions.length > 0 && (
          <Badge variant="warning" appearance="dot">
            {actions.length}
          </Badge>
        )}
      </header>
      {loading ? (
        <div
          className="arcops-context-mini-loading"
          role="status"
          aria-label="Loading Context proposals"
        >
          <span className="skeleton skeleton-row" />
        </div>
      ) : queryError ? (
        <div className="arcops-context-inline-state">
          <p role="alert">Proposals are unavailable. The document remains safe to read.</p>
          <Button type="button" variant="secondary" size="sm" onClick={onRetry}>
            Try again
          </Button>
        </div>
      ) : actions.length === 0 ? (
        <p className="arcops-context-section-empty">No pending proposals for this document.</p>
      ) : (
        <ol className="arcops-context-proposal-list">
          {actions.map((action) => {
            const payload = action.payloadJson ?? {};
            const baseVersion = Number(payload.baseVersion);
            const stale = !Number.isInteger(baseVersion) || baseVersion !== node.version;
            return (
              <li key={action.id}>
                <strong>{action.payloadPreview ?? `Context update #${action.id}`}</strong>
                <p>
                  {typeof payload.rationale === 'string'
                    ? payload.rationale
                    : 'No rationale supplied.'}
                </p>
                <dl>
                  <div>
                    <dt>Base</dt>
                    <dd>
                      v{Number.isInteger(baseVersion) ? baseVersion : 'unknown'} → current v
                      {node.version}
                    </dd>
                  </div>
                  {typeof payload.sourceWorkCardUid === 'string' && (
                    <div>
                      <dt>Source</dt>
                      <dd>
                        <Link
                          className="arcops-context-proposal-source"
                          to="/w/$workspaceSlug/sites/$id/$view"
                          params={{ workspaceSlug, id: String(siteId), view: 'work' }}
                          search={{ work: payload.sourceWorkCardUid }}
                        >
                          Linked Agent work
                        </Link>
                      </dd>
                    </div>
                  )}
                  {typeof payload.sourceThreadUid === 'string' &&
                    typeof payload.sourceWorkCardUid !== 'string' && (
                      <div>
                        <dt>Source</dt>
                        <dd>
                          <Link
                            className="arcops-context-proposal-source"
                            to="/w/$workspaceSlug/sites/$id/$view"
                            params={{ workspaceSlug, id: String(siteId), view: 'agent' }}
                            search={{ thread: payload.sourceThreadUid }}
                          >
                            Linked conversation
                          </Link>
                        </dd>
                      </div>
                    )}
                  {typeof payload.title === 'string' && (
                    <div>
                      <dt>Title</dt>
                      <dd>{payload.title}</dd>
                    </div>
                  )}
                  {typeof payload.status === 'string' && (
                    <div>
                      <dt>Status</dt>
                      <dd>{payload.status}</dd>
                    </div>
                  )}
                </dl>
                <ProposalDiff node={node} action={action} />
                {stale && (
                  <p className="arcops-context-conflict" role="alert">
                    This proposal was based on an older version. Reject it and ask the Agent to
                    re-read Context.
                  </p>
                )}
                <footer>
                  <Button
                    type="button"
                    variant="secondary"
                    size="sm"
                    disabled={!canApprove || pendingId === action.id}
                    onClick={() => onReject(action)}
                  >
                    Reject
                  </Button>
                  <Button
                    type="button"
                    variant="primary"
                    size="sm"
                    disabled={!canApprove || stale || pendingId === action.id}
                    onClick={() => onApprove(action)}
                  >
                    {pendingId === action.id ? 'Applying…' : 'Approve'}
                  </Button>
                </footer>
              </li>
            );
          })}
        </ol>
      )}
      {mutationError && (
        <p className="arcops-context-error" role="alert">
          {mutationError}
        </p>
      )}
      {!canApprove && actions.length > 0 && (
        <p className="arcops-context-section-empty">Workspace owner or admin access is required.</p>
      )}
    </section>
  );
}

function ContextHistory({
  node,
  versions,
}: {
  node: SiteContextNode;
  versions: SiteContextVersion[];
}) {
  const recent = [...versions].reverse().slice(0, 8);
  return (
    <section className="arcops-context-inspector-section" aria-labelledby="context-history-title">
      <header>
        <h2 id="context-history-title">Recent changes</h2>
      </header>
      <ol className="arcops-context-history">
        {recent.map((version) => (
          <li key={version.id}>
            <div>
              <strong>v{version.version}</strong>
              <span>{version.changeType}</span>
            </div>
            <time>{formatRelative(version.createdAt)}</time>
            <p>
              {version.changedByType === 'agent' ? 'Agent' : 'Human'}
              {version.changedByRef ? ` · ${version.changedByRef}` : ''}
            </p>
          </li>
        ))}
      </ol>
    </section>
  );
}

function ContextInspector({
  workspaceSlug,
  siteId,
  node,
  versions,
  proposals,
  proposalsLoading,
  proposalsError,
  canManageWorkspace,
  approvalPendingId,
  approvalError,
  onRetryProposals,
  onApprove,
  onReject,
}: {
  workspaceSlug: string;
  siteId: number;
  node: SiteContextNode;
  versions: SiteContextVersion[];
  proposals: ContextApprovalAction[];
  proposalsLoading: boolean;
  proposalsError: string | null;
  canManageWorkspace: boolean;
  approvalPendingId: number | null;
  approvalError: string | null;
  onRetryProposals: () => void;
  onApprove: (action: ContextApprovalAction) => void;
  onReject: (action: ContextApprovalAction) => void;
}) {
  return (
    <aside className="arcops-context-inspector" aria-label="Context document details">
      <section className="arcops-context-inspector-section">
        <header>
          <h2>Authority</h2>
        </header>
        <strong>
          {node.writePolicy === 'system_sync'
            ? 'Agent-owned Growth Memory'
            : node.writePolicy === 'ci_sync'
              ? 'CI-synced Fact Sheet'
              : 'Human-owned Brief'}
        </strong>
        <p>
          {node.writePolicy === 'system_sync'
            ? 'The Agent may append a learning only from completed Work with an explicit decision.'
            : node.writePolicy === 'ci_sync'
              ? 'Updated automatically from CI sync.'
              : 'The Agent can propose changes. A human must approve before a new version is written.'}
        </p>
        <dl className="arcops-context-facts">
          <div>
            <dt>Source</dt>
            <dd>{node.source === 'agent' ? 'Agent' : 'Human'}</dd>
          </div>
          <div>
            <dt>Updated</dt>
            <dd>{formatRelative(node.updatedAt)}</dd>
          </div>
          {node.updatedByEmail && (
            <div>
              <dt>Editor</dt>
              <dd>{node.updatedByEmail}</dd>
            </div>
          )}
        </dl>
      </section>

      <ContextProposals
        workspaceSlug={workspaceSlug}
        siteId={siteId}
        node={node}
        actions={proposals}
        loading={proposalsLoading}
        queryError={proposalsError}
        canApprove={canManageWorkspace}
        pendingId={approvalPendingId}
        mutationError={approvalError}
        onRetry={onRetryProposals}
        onApprove={onApprove}
        onReject={onReject}
      />

      <ContextHistory node={node} versions={versions} />
    </aside>
  );
}

export function ContextView({
  workspaceSlug,
  workspaceId,
  siteId,
  canManageWorkspace,
  initialNodeId,
  onSelectedNodeChange,
}: {
  workspaceSlug: string;
  workspaceId: string;
  siteId: number;
  canManageWorkspace: boolean;
  initialNodeId?: number;
  onSelectedNodeChange: (nodeId: number, replace?: boolean) => void;
}) {
  const queryClient = useQueryClient();
  const [selectedId, setSelectedId] = useState<number | null>(initialNodeId ?? null);
  const contextOptions = siteContextQueryOptions(workspaceId, siteId);
  const context = useQuery({ ...contextOptions, enabled: Boolean(workspaceId) });
  const nodes = context.data?.nodes ?? [];
  const documents = nodes.filter((node) => node.kind !== 'root');
  const initialNodeIsValid = Boolean(
    initialNodeId && documents.some((node) => node.id === initialNodeId),
  );
  const selectedNodeIsValid = Boolean(
    selectedId && documents.some((node) => node.id === selectedId),
  );
  const effectiveSelectedId =
    selectedId && documents.some((node) => node.id === selectedId)
      ? selectedId
      : (documents.find((node) => node.path === 'product' && node.status !== 'archived')?.id ??
        documents.find((node) => node.status !== 'archived')?.id ??
        documents[0]?.id ??
        null);
  const nodeOptions = siteContextNodeQueryOptions(workspaceId, siteId, effectiveSelectedId ?? 0);
  const detail = useQuery({ ...nodeOptions, enabled: Boolean(workspaceId && effectiveSelectedId) });
  const actionsOptions = contextApprovalActionsQueryOptions(workspaceId);
  const actions = useQuery({ ...actionsOptions, enabled: Boolean(workspaceId) });
  const contextActions = useMemo(
    () =>
      (actions.data?.actions ?? []).filter(
        (action) => action.siteId === siteId && action.actionType === 'apply_context_update',
      ),
    [actions.data?.actions, siteId],
  );

  useEffect(() => {
    if (initialNodeIsValid && initialNodeId !== selectedId) setSelectedId(initialNodeId ?? null);
  }, [initialNodeId, initialNodeIsValid, selectedId]);

  useEffect(() => {
    if (!effectiveSelectedId || initialNodeIsValid || selectedNodeIsValid) return;
    setSelectedId(effectiveSelectedId);
    onSelectedNodeChange(effectiveSelectedId, true);
  }, [effectiveSelectedId, initialNodeIsValid, onSelectedNodeChange, selectedNodeIsValid]);

  const selectNode = (nodeId: number) => {
    if (nodeId === effectiveSelectedId) return;
    setSelectedId(nodeId);
    onSelectedNodeChange(nodeId);
  };

  const refreshNode = async (nodeId: number) => {
    await Promise.all([
      queryClient.invalidateQueries({ queryKey: contextOptions.queryKey }),
      queryClient.invalidateQueries({
        queryKey: siteContextNodeQueryOptions(workspaceId, siteId, nodeId).queryKey,
      }),
    ]);
  };

  const approveAction = useMutation({
    mutationFn: (action: ContextApprovalAction) => applyApprovedContextAction(action.id),
    onSuccess: async (_data, action) => {
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: actionsOptions.queryKey }),
        ...(action.contextNodeId ? [refreshNode(action.contextNodeId)] : []),
      ]);
    },
  });
  const rejectAction = useMutation({
    mutationFn: (action: ContextApprovalAction) =>
      apiFetch(
        `/api/actions/${action.id}/reject`,
        jsonRequest('POST', { reason: 'Rejected in Product Context.' }),
      ),
    onSuccess: async () => queryClient.invalidateQueries({ queryKey: actionsOptions.queryKey }),
  });

  if (context.isPending) {
    return (
      <div
        className="arcops-context-layout"
        role="status"
        aria-label="Loading Product Context"
        aria-busy="true"
      >
        <aside className="arcops-context-navigator arcops-context-loading-nav">
          <div className="skeleton skeleton-row" />
          <div className="skeleton skeleton-row" />
          <div className="skeleton skeleton-row" />
        </aside>
        <main className="arcops-context-surface arcops-context-detail-loading">
          <div className="skeleton skeleton-title" />
          <div className="skeleton skeleton-row" />
          <div className="skeleton skeleton-row" />
        </main>
        <aside className="arcops-context-inspector arcops-context-loading-inspector">
          <div className="skeleton skeleton-row" />
          <div className="skeleton skeleton-row" />
        </aside>
      </div>
    );
  }
  if (context.isError && !context.data) {
    return (
      <LayerCard className="arcops-context-page-state">
        <Empty
          size="sm"
          title="Product Context is unavailable"
          description={context.error.message}
          contents={
            <Button type="button" onClick={() => void context.refetch()}>
              Try again
            </Button>
          }
        />
      </LayerCard>
    );
  }

  return (
    <>
      <ProductFactSheetSection
        workspaceId={workspaceId}
        siteId={siteId}
        canManageWorkspace={canManageWorkspace}
      />
      <div className="arcops-context-layout">
        <ContextNavigator
          nodes={nodes}
          selectedId={effectiveSelectedId}
          refreshing={context.isFetching && !context.isPending}
          refreshError={context.isError && Boolean(context.data)}
          onSelect={selectNode}
        />
        {detail.isPending ? (
          <main
            className="arcops-context-surface arcops-context-detail-loading"
            role="status"
            aria-label="Loading Context document"
          >
            <div className="skeleton skeleton-title" />
            <div className="skeleton skeleton-row" />
            <div className="skeleton skeleton-row" />
          </main>
        ) : detail.isError && !detail.data ? (
          <main className="arcops-context-surface arcops-context-detail-error">
            <Empty
              size="sm"
              title="Context document is unavailable"
              description={detail.error.message}
              contents={
                <Button type="button" onClick={() => void detail.refetch()}>
                  Try again
                </Button>
              }
            />
          </main>
        ) : detail.data ? (
          <>
            <ContextDocumentSurface
              key={detail.data.node.id}
              node={detail.data.node}
              refreshing={detail.isFetching && !detail.isPending}
              refreshError={detail.isError && Boolean(detail.data)}
            />
            <ContextInspector
              workspaceSlug={workspaceSlug}
              siteId={siteId}
              node={detail.data.node}
              versions={detail.data.versions}
              proposals={contextActions.filter(
                (action) => action.contextNodeId === detail.data.node.id,
              )}
              proposalsLoading={actions.isPending}
              proposalsError={actions.data ? null : errorMessage(actions.error)}
              canManageWorkspace={canManageWorkspace}
              approvalPendingId={
                approveAction.isPending
                  ? (approveAction.variables?.id ?? null)
                  : rejectAction.isPending
                    ? (rejectAction.variables?.id ?? null)
                    : null
              }
              approvalError={errorMessage(approveAction.error ?? rejectAction.error)}
              onRetryProposals={() => void actions.refetch()}
              onApprove={(action) => approveAction.mutate(action)}
              onReject={(action) => rejectAction.mutate(action)}
            />
          </>
        ) : (
          <main className="arcops-context-surface arcops-context-detail-error">
            <Empty
              size="sm"
              title="No Context documents"
              description="No Context documents are available for this product."
            />
          </main>
        )}
      </div>
    </>
  );
}

const POLICY_BODY_MAX_CHARS = 4096;

function defaultStaleAfterDate(): string {
  const dt = new Date(Date.now() + 90 * 24 * 60 * 60 * 1000);
  return utcDayKey(dt);
}

function ProductFactSheetSection({
  workspaceId,
  siteId,
  canManageWorkspace,
}: {
  workspaceId: string;
  siteId: number;
  canManageWorkspace: boolean;
}) {
  const queryClient = useQueryClient();
  const factsQuery = useQuery({
    ...siteFactsQueryOptions(workspaceId, siteId),
    enabled: Boolean(workspaceId && siteId > 0),
  });

  const [editing, setEditing] = useState(false);
  const [slugInput, setSlugInput] = useState('');
  const [titleInput, setTitleInput] = useState('');
  const [staleAfterInput, setStaleAfterInput] = useState(defaultStaleAfterDate);
  const [bodyInput, setBodyInput] = useState('');

  const beginNewPolicy = () => {
    setSlugInput('');
    setTitleInput('');
    setStaleAfterInput(defaultStaleAfterDate());
    setBodyInput('');
    setEditing(true);
  };

  const beginEditPolicy = (policy: SiteFactPolicy) => {
    setSlugInput(policy.slug);
    setTitleInput(policy.title);
    setStaleAfterInput(
      policy.stale_after ? policy.stale_after.slice(0, 10) : defaultStaleAfterDate(),
    );
    setBodyInput(policy.body_md);
    setEditing(true);
  };

  const savePolicy = useMutation({
    mutationFn: () => {
      const cleanSlug = slugInput
        .trim()
        .toLowerCase()
        .replace(/[^a-z0-9_-]+/g, '-');
      const isoDate = `${staleAfterInput.trim()}T23:59:59Z`;
      return apiFetch<{ policy: SiteFactPolicy }>(
        `/api/sites/${siteId}/facts/policies/${encodeURIComponent(cleanSlug)}`,
        {
          method: 'PUT',
          body: JSON.stringify({
            title: titleInput.trim(),
            body_md: bodyInput,
            stale_after: isoDate,
          }),
        },
      );
    },
    onSuccess: async () => {
      setEditing(false);
      await Promise.all([
        queryClient.invalidateQueries({
          queryKey: siteFactsQueryOptions(workspaceId, siteId).queryKey,
        }),
        queryClient.invalidateQueries({
          queryKey: siteContextQueryOptions(workspaceId, siteId).queryKey,
        }),
      ]);
    },
  });

  const sheet = factsQuery.data;
  const derived = sheet?.derived ?? [];
  const policies = sheet?.policies ?? [];
  const overLimit = bodyInput.length > POLICY_BODY_MAX_CHARS;

  return (
    <LayerCard style={{ marginBottom: 20, padding: 18 }}>
      <div
        style={{
          display: 'flex',
          flexWrap: 'wrap',
          justifyContent: 'space-between',
          alignItems: 'center',
          gap: 12,
          marginBottom: 14,
        }}
      >
        <div>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
            <h2 style={{ margin: 0, fontSize: '1rem', fontWeight: 650 }}>Product Fact Sheet</h2>
            {sheet?.has_stale_policies ? (
              <Badge variant="warning" appearance="dot">
                Stale policy review required
              </Badge>
            ) : sheet ? (
              <Badge variant="neutral">
                {derived.length} derived · {policies.length} policies
              </Badge>
            ) : null}
          </div>
          <p style={{ margin: '4px 0 0', fontSize: '0.82rem', color: 'var(--text-2)' }}>
            Auto-derived codebase facts (pushed via <code>arcops facts push</code>) and concise
            human-authored policy cards (max {POLICY_BODY_MAX_CHARS} chars, mandatory review date)
            passed to local <code>arcops daemon</code>.
          </p>
        </div>
        {canManageWorkspace && !editing && (
          <Button variant="secondary" type="button" onClick={beginNewPolicy}>
            New policy card
          </Button>
        )}
      </div>

      {factsQuery.isError && (
        <p style={{ color: '#b91c1c', fontSize: '0.82rem', margin: '0 0 12px' }}>
          {factsQuery.error instanceof Error
            ? factsQuery.error.message
            : 'Unable to load Product Fact Sheet.'}
        </p>
      )}

      {editing && (
        <form
          onSubmit={(event) => {
            event.preventDefault();
            if (overLimit || !slugInput.trim() || !titleInput.trim() || !staleAfterInput.trim())
              return;
            savePolicy.mutate();
          }}
          style={{
            padding: 14,
            borderRadius: 10,
            border: '1px solid var(--border-soft)',
            background: 'var(--surface-soft, #f8fafc)',
            marginBottom: 16,
            display: 'grid',
            gap: 10,
          }}
        >
          <div
            style={{
              display: 'grid',
              gridTemplateColumns: 'repeat(auto-fit, minmax(180px, 1fr))',
              gap: 10,
            }}
          >
            <label style={{ display: 'grid', gap: 4, fontSize: '0.8rem' }}>
              <span>Policy slug</span>
              <input
                type="text"
                value={slugInput}
                onChange={(e) => setSlugInput(e.target.value)}
                placeholder="refund-policy"
                required
                style={{
                  padding: '6px 10px',
                  borderRadius: 6,
                  border: '1px solid var(--border-strong)',
                }}
              />
            </label>
            <label style={{ display: 'grid', gap: 4, fontSize: '0.8rem' }}>
              <span>Title</span>
              <input
                type="text"
                value={titleInput}
                onChange={(e) => setTitleInput(e.target.value)}
                placeholder="Refund Policy"
                required
                style={{
                  padding: '6px 10px',
                  borderRadius: 6,
                  border: '1px solid var(--border-strong)',
                }}
              />
            </label>
            <label style={{ display: 'grid', gap: 4, fontSize: '0.8rem' }}>
              <span>Review / stale after</span>
              <input
                type="date"
                value={staleAfterInput}
                onChange={(e) => setStaleAfterInput(e.target.value)}
                required
                style={{
                  padding: '6px 10px',
                  borderRadius: 6,
                  border: '1px solid var(--border-strong)',
                }}
              />
            </label>
          </div>
          <label style={{ display: 'grid', gap: 4, fontSize: '0.8rem' }}>
            <span>
              Policy markdown ({bodyInput.length}/{POLICY_BODY_MAX_CHARS} chars)
            </span>
            <textarea
              rows={5}
              value={bodyInput}
              onChange={(e) => setBodyInput(e.target.value)}
              placeholder="Concise one-page policy rules for support agents..."
              required
              style={{
                padding: '8px 10px',
                borderRadius: 6,
                border: `1px solid ${overLimit ? '#dc2626' : 'var(--border-strong)'}`,
                fontFamily: 'inherit',
              }}
            />
          </label>
          {savePolicy.isError && (
            <span style={{ color: '#b91c1c', fontSize: '0.8rem' }}>
              {savePolicy.error instanceof Error
                ? savePolicy.error.message
                : 'Failed to save policy card.'}
            </span>
          )}
          <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
            <Button
              variant="secondary"
              type="button"
              disabled={savePolicy.isPending}
              onClick={() => setEditing(false)}
            >
              Cancel
            </Button>
            <Button
              variant="primary"
              type="submit"
              loading={savePolicy.isPending}
              disabled={
                savePolicy.isPending ||
                overLimit ||
                !slugInput.trim() ||
                !titleInput.trim() ||
                !staleAfterInput.trim() ||
                !bodyInput.trim()
              }
            >
              Save policy card
            </Button>
          </div>
        </form>
      )}

      <div
        style={{
          display: 'grid',
          gridTemplateColumns: 'repeat(auto-fit, minmax(300px, 1fr))',
          gap: 16,
        }}
      >
        <div>
          <h3 style={{ margin: '0 0 8px', fontSize: '0.86rem', fontWeight: 600 }}>
            Auto-Derived Code Facts ({derived.length})
          </h3>
          {derived.length === 0 ? (
            <p style={{ margin: 0, fontSize: '0.8rem', color: 'var(--text-2)' }}>
              None synced yet. Run <code>arcops facts push &lt;site&gt; --file facts.json</code> in
              CI.
            </p>
          ) : (
            <div style={{ display: 'grid', gap: 8 }}>
              {derived.map((fact) => (
                <div
                  key={fact.id}
                  style={{
                    padding: 12,
                    borderRadius: 8,
                    border: '1px solid var(--border-soft)',
                  }}
                >
                  <div
                    style={{
                      display: 'flex',
                      justifyContent: 'space-between',
                      alignItems: 'center',
                      gap: 8,
                      flexWrap: 'wrap',
                    }}
                  >
                    <strong>{fact.title}</strong>
                    <div style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
                      {fact.source_commit_sha && (
                        <Badge variant="neutral">{fact.source_commit_sha.slice(0, 8)}</Badge>
                      )}
                      {fact.is_stale && (
                        <Badge variant="warning" appearance="dot">
                          Stale
                        </Badge>
                      )}
                    </div>
                  </div>
                  <div style={{ fontSize: '0.75rem', color: 'var(--text-2)', marginTop: 2 }}>
                    <code>{fact.slug}</code> · synced {formatRelative(fact.updated_at)}
                  </div>
                  <div style={{ fontSize: '0.82rem', marginTop: 6 }}>
                    <ReactMarkdown remarkPlugins={[remarkGfm]}>{fact.body_md}</ReactMarkdown>
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>

        <div>
          <h3 style={{ margin: '0 0 8px', fontSize: '0.86rem', fontWeight: 600 }}>
            Policy Cards ({policies.length})
          </h3>
          {policies.length === 0 ? (
            <p style={{ margin: 0, fontSize: '0.8rem', color: 'var(--text-2)' }}>
              No policy cards yet. Add concise support redlines or refund policies with a review
              deadline.
            </p>
          ) : (
            <div style={{ display: 'grid', gap: 8 }}>
              {policies.map((policy) => (
                <div
                  key={policy.id}
                  style={{
                    padding: 12,
                    borderRadius: 8,
                    border: policy.is_stale ? '1px solid #f59e0b' : '1px solid var(--border-soft)',
                  }}
                >
                  <div
                    style={{
                      display: 'flex',
                      justifyContent: 'space-between',
                      alignItems: 'center',
                      gap: 8,
                      flexWrap: 'wrap',
                    }}
                  >
                    <strong>{policy.title}</strong>
                    <div style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
                      {policy.is_stale ? (
                        <Badge variant="warning" appearance="dot">
                          Stale (review past {policy.stale_after?.slice(0, 10)})
                        </Badge>
                      ) : (
                        <Badge variant="neutral">
                          Review by {policy.stale_after?.slice(0, 10) ?? '—'}
                        </Badge>
                      )}
                      {canManageWorkspace && (
                        <Button
                          variant="secondary"
                          type="button"
                          onClick={() => beginEditPolicy(policy)}
                        >
                          Edit
                        </Button>
                      )}
                    </div>
                  </div>
                  <div style={{ fontSize: '0.75rem', color: 'var(--text-2)', marginTop: 2 }}>
                    <code>{policy.slug}</code>
                    {policy.updated_by_email ? ` · by ${policy.updated_by_email}` : ''} ·{' '}
                    {formatRelative(policy.updated_at)}
                  </div>
                  <div style={{ fontSize: '0.82rem', marginTop: 6 }}>
                    <ReactMarkdown remarkPlugins={[remarkGfm]}>{policy.body_md}</ReactMarkdown>
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      </div>
    </LayerCard>
  );
}
