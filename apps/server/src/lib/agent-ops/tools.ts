import { and, eq } from 'drizzle-orm';

import { growthWorkCards } from '@/db/schema';
import { systemDb as db } from '@/lib/db/tenant';
import { closeThread, isInboxAsyncDeliveryEnabled, sendReply } from '@/lib/inbox';
import { notifyLarkReview } from '@/lib/lark-notify';
import {
  getNode as getContextNode,
  updateNode as updateContextNode,
  type UpdateNodePatch,
  type ContextNodeStatus,
} from '@/lib/site-context';

export type ToolExecutionContext = {
  actionId: number;
  orgId: string | null;
  runId?: number | null;
  actor?: string | null;
  // The action row's own natural-parent columns (workflow-set, never LLM-set).
  // Side-effecting tools that target a parent must read these, not the payload.
  siteId?: number | null;
  inboxThreadId?: number | null;
  contextNodeId?: number | null;
  approvalState?: string;
};

const CONTEXT_STATUSES = new Set<ContextNodeStatus>(['active', 'stale', 'unavailable']);

export type ToolDefinition = {
  actionType: string;
  sideEffect: boolean;
  manualOnly: boolean;
  retryable: boolean;
  validatePayload(payload: unknown): void;
  execute(payload: unknown, context: ToolExecutionContext): Promise<unknown>;
};

function objectPayload(payload: unknown): Record<string, unknown> {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    throw new Error('payload_must_be_object');
  }
  return payload as Record<string, unknown>;
}

function requiredString(payload: Record<string, unknown>, key: string): string {
  const value = payload[key];
  if (typeof value !== 'string' || !value.trim()) throw new Error(`payload_${key}_required`);
  return value;
}

function requiredNumber(payload: Record<string, unknown>, key: string): number {
  const value = payload[key];
  if (typeof value !== 'number' || !Number.isFinite(value))
    throw new Error(`payload_${key}_required`);
  return value;
}

export const toolRegistry: Record<string, ToolDefinition> = {
  post_lark_report: {
    actionType: 'post_lark_report',
    sideEffect: true,
    manualOnly: false,
    retryable: true,
    validatePayload(payload) {
      const p = objectPayload(payload);
      requiredString(p, 'markdown');
      requiredString(p, 'weekLabel');
    },
    async execute(payload) {
      const p = objectPayload(payload);
      const ok = await notifyLarkReview(
        requiredString(p, 'markdown'),
        requiredString(p, 'weekLabel'),
      );
      if (!ok) throw new Error('lark_review_post_failed');
      return { sent: true };
    },
  },
  archive_email_thread: {
    actionType: 'archive_email_thread',
    sideEffect: true,
    manualOnly: false,
    retryable: false,
    validatePayload(payload) {
      const p = objectPayload(payload);
      requiredNumber(p, 'siteId');
      requiredNumber(p, 'threadId');
    },
    async execute(_payload, context) {
      if (context.siteId == null || context.inboxThreadId == null) {
        throw new Error('archive_email_thread_requires_action_site_and_thread');
      }
      await closeThread(context.siteId, context.inboxThreadId);
      return { archived: true };
    },
  },
  // Context Tree write-back - the self-upgrade loop. The server chooses the
  // approval lane and execution applies the mutation as a version. Cage:
  // the payload carries only siteId + nodeId + whitelisted content fields; the
  // node is reloaded server-side by (siteId, nodeId) inside updateContextNode,
  // so a bad nodeId simply fails rather than touching another site's context.
  apply_context_update: {
    actionType: 'apply_context_update',
    sideEffect: true,
    manualOnly: false,
    // Durable state mutation - like send_email_reply, a blind retry could double-
    // apply a stale patch (and pollute version history), so retries are disabled.
    retryable: false,
    validatePayload(payload) {
      // Payload is content-only; the target node is taken from the action's own
      // siteId + contextNodeId columns at execution time (not from the payload).
      // The real cage is two-layered: (1) execution reloads the node by the
      // (siteId, nodeId) PAIR - a mismatched pair simply fails; (2) every such
      // non-review execution is independently restricted below to a verified
      // append on the Employee-owned Growth Memory lane.
      // (The chat emitter sets those columns from tool args, bound to ctx.siteId
      // in site scope; in portfolio scope the pair+approval still contain it.)
      const p = objectPayload(payload);
      const baseVersion = requiredNumber(p, 'baseVersion');
      if (!Number.isInteger(baseVersion) || baseVersion <= 0) {
        throw new Error('payload_baseVersion_invalid');
      }
      requiredString(p, 'rationale');
      if (typeof p.rationale === 'string' && p.rationale.length > 5_000) {
        throw new Error('payload_rationale_too_long');
      }
      if (p.title !== undefined && typeof p.title !== 'string') {
        throw new Error('payload_title_invalid');
      }
      if (typeof p.title === 'string' && (!p.title.trim() || p.title.length > 500)) {
        throw new Error('payload_title_invalid');
      }
      if (p.bodyMd !== undefined && p.bodyMd !== null && typeof p.bodyMd !== 'string') {
        throw new Error('payload_bodyMd_invalid');
      }
      if (typeof p.bodyMd === 'string' && p.bodyMd.length > 100_000) {
        throw new Error('payload_bodyMd_too_long');
      }
      if (typeof p.appendMd === 'string' && (!p.appendMd.trim() || p.appendMd.length > 20_000)) {
        throw new Error('payload_appendMd_invalid');
      }
      if (p.appendMd !== undefined && typeof p.appendMd !== 'string') {
        throw new Error('payload_appendMd_invalid');
      }
      if (p.bodyMd !== undefined && p.appendMd !== undefined) {
        throw new Error('payload_context_update_mode_conflict');
      }
      if (typeof p.status === 'string' && !CONTEXT_STATUSES.has(p.status as ContextNodeStatus)) {
        throw new Error(`invalid_status:${p.status}`);
      }
      if (p.status !== undefined && typeof p.status !== 'string') {
        throw new Error('payload_status_invalid');
      }
      if (p.sourceWorkCardUid !== undefined && typeof p.sourceWorkCardUid !== 'string') {
        throw new Error('payload_sourceWorkCardUid_invalid');
      }
      if (
        typeof p.title !== 'string' &&
        p.bodyMd !== null &&
        typeof p.bodyMd !== 'string' &&
        typeof p.appendMd !== 'string' &&
        typeof p.status !== 'string'
      ) {
        throw new Error('payload_context_update_requires_change');
      }
    },
    async execute(payload, context) {
      const p = objectPayload(payload);
      if (context.siteId == null || context.contextNodeId == null) {
        throw new Error('apply_context_update_requires_action_site_and_node');
      }
      const patch: UpdateNodePatch = {};
      if (typeof p.title === 'string') patch.title = p.title;
      if (p.bodyMd === null || typeof p.bodyMd === 'string')
        patch.bodyMd = p.bodyMd as string | null;
      if (typeof p.appendMd === 'string') patch.appendMd = p.appendMd;
      if (typeof p.status === 'string') {
        if (!CONTEXT_STATUSES.has(p.status as ContextNodeStatus))
          throw new Error(`invalid_status:${p.status}`);
        patch.status = p.status as ContextNodeStatus;
      }
      const sourceWorkCardUid =
        typeof p.sourceWorkCardUid === 'string' ? p.sourceWorkCardUid : null;
      if (context.approvalState === 'not_required') {
        if (
          typeof p.appendMd !== 'string' ||
          p.title !== undefined ||
          p.bodyMd !== undefined ||
          p.status !== undefined ||
          !sourceWorkCardUid
        ) {
          throw new Error('employee_auto_context_update_must_be_work_card_append');
        }
        const [currentNode, workCards] = await Promise.all([
          getContextNode(context.siteId, context.contextNodeId),
          db
            .select({ status: growthWorkCards.status, decision: growthWorkCards.decision })
            .from(growthWorkCards)
            .where(
              and(
                eq(growthWorkCards.siteId, context.siteId),
                eq(growthWorkCards.workCardUid, sourceWorkCardUid),
              ),
            )
            .limit(1),
        ]);
        const workCard = workCards[0];
        if (
          !currentNode ||
          currentNode.path !== 'growth-memory' ||
          currentNode.writePolicy !== 'system_sync' ||
          currentNode.status !== 'active' ||
          workCard?.status !== 'done' ||
          workCard.decision === null
        ) {
          throw new Error('employee_auto_context_policy_no_longer_satisfied');
        }
      }
      const node = await updateContextNode(
        context.siteId,
        context.contextNodeId,
        patch,
        {
          type: 'agent',
          ref: sourceWorkCardUid ?? context.actor,
          agentRunId: context.runId ?? null,
        },
        { expectedVersion: requiredNumber(p, 'baseVersion') },
      );
      return { nodeId: node.id, version: node.version };
    },
  },
  send_email_reply: {
    actionType: 'send_email_reply',
    sideEffect: true,
    manualOnly: false,
    retryable: false,
    validatePayload(payload) {
      const p = objectPayload(payload);
      requiredNumber(p, 'siteId');
      requiredNumber(p, 'threadId');
      requiredString(p, 'body');
      requiredString(p, 'operatorEmail');
    },
    async execute(payload, context) {
      const p = objectPayload(payload);
      if (context.siteId == null || context.inboxThreadId == null) {
        throw new Error('send_email_reply_requires_action_site_and_thread');
      }
      const durableDelivery = isInboxAsyncDeliveryEnabled();
      if (durableDelivery && !context.orgId) {
        throw new Error('send_email_reply_requires_action_org_for_durable_delivery');
      }
      const result = await sendReply(context.siteId, context.inboxThreadId, {
        body: requiredString(p, 'body'),
        operatorEmail: requiredString(p, 'operatorEmail'),
        ...(durableDelivery
          ? {
              deliveryOrgId: context.orgId!,
              deliveryDedupeKey: `agent-action:${context.actionId}`,
            }
          : {}),
      });
      if (result.delivery) {
        void import('@/lib/inbox-delivery-runner')
          .then(({ kickInboxDeliveryRunner }) => kickInboxDeliveryRunner())
          .catch((error) => console.error('[Inbox Delivery] agent kick failed:', error));
      }
      return { messageId: result.messageId, delivery: result.delivery ?? null };
    },
  },
};

export function getTool(actionType: string): ToolDefinition {
  const tool = toolRegistry[actionType];
  if (!tool) throw new Error(`unknown_action_type:${actionType}`);
  return tool;
}
