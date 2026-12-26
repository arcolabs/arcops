import { z } from 'zod';
import { getNode, renderContextMarkdown } from '@/lib/site-context';
import { listThreads, getThread, type ThreadStatus } from '@/lib/inbox';
import { createIssueAction } from '@/lib/agent-ops/actions';
import { logAudit } from '@/lib/audit';

// Tool logic ONCE. Each function is a pure `(ctx, args) => string`; the Agent
// SDK wrapper (tools.ts) and the external MCP endpoint (/api/mcp) are thin
// adapters over these. Keeping the cage (siteId binding, approval-gated writes)
// here means it can't drift between the two surfaces.

export type QuayToolContext = {
  orgId: string;
  // legacy users.id for the ts_ path; null on the BA api-key path (org-scoped
  // key, no user). Audit (logAudit) tolerates a null user.
  userId: number | null;
  userEmail: string | null;
  siteId: number | null; // bound site (null = portfolio scope; BA key siteConstraint pins this)
  actor: string;
};

// Cage: in site scope the bound site wins over any caller-supplied siteId, so an
// injected prompt (or a misbehaving external client) can't steer a tool at
// another site. In portfolio scope the caller names the site (v1: all team
// members are trusted and can already read every site).
const boundSite = (ctx: QuayToolContext, argSiteId: number) => ctx.siteId ?? argSiteId;

// ── Shared zod raw shapes (consumed by both tool() and server.registerTool) ──
export const emptyShape = {} as const;
export const siteIdShape = { siteId: z.number().describe('site id') };
export const listThreadsShape = {
  siteId: z.number(),
  status: z.enum(['open', 'waiting', 'snoozed', 'closed', 'all']).optional(),
};
export const getThreadShape = { siteId: z.number(), threadId: z.number() };
export const proposeContextShape = {
  siteId: z.number(),
  nodeId: z.number().describe('the context node id to edit'),
  rationale: z.string().trim().min(1).max(5_000),
  title: z.string().optional(),
  bodyMd: z.string().optional(),
  appendMd: z.string().trim().min(1).max(20_000).optional(),
  status: z.enum(['active', 'stale', 'unavailable']).optional(),
};

// ── Implementations ──

export async function getSiteContextImpl(
  ctx: QuayToolContext,
  args: { siteId: number },
): Promise<string> {
  return (await renderContextMarkdown(boundSite(ctx, args.siteId))) || '(no context yet)';
}

export async function listInboxThreadsImpl(
  ctx: QuayToolContext,
  args: { siteId: number; status?: string },
): Promise<string> {
  const { threads } = await listThreads(boundSite(ctx, args.siteId), {
    status: (args.status ?? 'open') as ThreadStatus | 'all',
    limit: 30,
  });
  return (
    threads
      .map((t) => `- thread#${t.id} [${t.status}] ${t.subject ?? '(no subject)'}`)
      .join('\n') || '(no threads)'
  );
}

export async function getInboxThreadImpl(
  ctx: QuayToolContext,
  args: { siteId: number; threadId: number },
): Promise<string> {
  const t = await getThread(boundSite(ctx, args.siteId), args.threadId);
  return t ? JSON.stringify(t) : '(thread not found)';
}

export async function proposeContextUpdateImpl(
  ctx: QuayToolContext,
  args: {
    siteId: number;
    nodeId: number;
    rationale: string;
    title?: string;
    bodyMd?: string;
    appendMd?: string;
    status?: string;
  },
): Promise<string> {
  // Files an approvable action (never applies directly). The action carries the
  // bound siteId + nodeId; execution reloads by that pair and a human approves.
  // NOTE (P2-4): issue-less actions aren't yet surfaced in the approval UI —
  // inert until P3 adds a pending-actions queue. Safe meanwhile (no auto-exec).
  const siteId = boundSite(ctx, args.siteId);
  const node = await getNode(siteId, args.nodeId);
  if (!node) return '(context node not found)';
  if (node.status === 'archived') return '(archived context nodes must be restored before editing)';
  if (args.bodyMd !== undefined && args.appendMd !== undefined) {
    return '(bodyMd and appendMd cannot be combined)';
  }
  if (
    args.title === undefined &&
    args.bodyMd === undefined &&
    args.appendMd === undefined &&
    args.status === undefined
  ) {
    return '(at least one Context field is required)';
  }
  const action = await createIssueAction({
    orgId: ctx.orgId,
    siteId,
    contextNodeId: args.nodeId,
    actionType: 'apply_context_update',
    payloadJson: {
      baseVersion: node.version,
      rationale: args.rationale,
      ...(args.title !== undefined ? { title: args.title } : {}),
      ...(args.bodyMd !== undefined ? { bodyMd: args.bodyMd } : {}),
      ...(args.appendMd !== undefined ? { appendMd: args.appendMd } : {}),
      ...(args.status !== undefined ? { status: args.status } : {}),
    },
    payloadPreview: `Context update to node #${args.nodeId}`,
    approvalState: 'required',
  });
  // Attribute the proposal to the caller (agent_actions has no actor column and
  // createdByRunId is null for chat/MCP-filed actions) so there's an audit trail.
  void logAudit({
    user: { userId: ctx.userId, email: ctx.userEmail },
    req: { org: { orgId: ctx.orgId } },
    siteId,
    action: 'agent.context_update_proposed',
    targetType: 'site',
    targetId: siteId,
    metadata: { actionId: action.id, nodeId: args.nodeId, via: ctx.actor },
  });
  return `Filed action #${action.id} to update context node #${args.nodeId} — pending human approval.`;
}
