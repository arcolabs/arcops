import { resolveRuntimeOrigin } from '@/ui/runtime-origin';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import {
  getInboxThreadImpl,
  getSiteContextImpl,
  listInboxThreadsImpl,
  proposeContextShape,
  proposeContextUpdateImpl,
  siteIdShape,
  listThreadsShape,
  getThreadShape,
  type QuayToolContext,
} from '@/lib/agent/tool-impl';
import { logAudit } from '@/lib/audit';
import { legacyUserMapToBa, resolveBaUserOrgMembership } from '@/lib/auth';
import type { AuthorityPlacementUpsertInput } from '@/lib/db/site-authority';
import { TenantDB, TenantError } from '@/lib/db/tenant';
import { isSelfHosted } from '@/lib/features/contracts';
import { featureAllowedForOrgId } from '@/lib/features/request-gate';
import {
  doctorIntegrationReadback,
  IntegrationReadbackError,
  listIntegrationReadback,
} from '@/lib/integration-control-plane/readback';
import {
  OPS_PULSE_APP_ONLY_META,
  OPS_PULSE_APP_URI,
  OPS_PULSE_MIME_TYPE,
  OPS_PULSE_RESOURCE_META,
  OPS_PULSE_TOOL_META,
  renderOpsPulseAppHtml,
} from '@/lib/mcp-app';
import { OPS_ISSUE_KINDS, type OpsIssueKind } from '@/lib/ops-issues';
import { readPlatformBillingConfig } from '@/lib/platform-billing/contracts';
import { assertWorkspaceCapability } from '@/lib/platform-billing/service';
import {
  checkSiteConstraint,
  errorJson,
  makeAnnotations,
  McpScopeError,
  McpSiteConstraintError,
  normalizeSiteConstraints,
  okJson,
  okStructured,
  okText,
  toolErrorResult,
} from './compliance';
import {
  buildGrowthAttribution,
  buildOpsPulsePayload,
  buildProductMetrics,
  buildSearchHealth,
  buildSupportThreadResult,
  createSafeSocialDraft,
  createSafeSupportDraft,
  formatOpsPulseSummaryText,
  managePendingSupportDraft,
  type OpsPulseDeps,
} from './ops-helpers';

export type McpServerMode = 'connector' | 'legacy';

export type McpPrincipal = {
  orgId: string;
  userId: number | null; // legacy users.id (null when unmapped)
  baUserId?: string | null; // Better Auth user id when authenticated via OAuth
  orgRole?: string | null; // live workspace role verified at auth time when available
  email: string | null;
  keyId: string | null; // BA key id, ts token id, or OAuth token id
  scope: 'read' | 'write' | 'send';
  oauthScopes?: readonly string[] | null; // exact OAuth scopes granted in connector mode
  actor: string;
  siteConstraint: number | null;
  siteConstraints?: number[] | null;
  source: 'ts-token' | 'ba-key' | 'oauth';
};

export type McpServerFactoryDeps = {
  forOrgFn?: typeof TenantDB.forOrg;
  featureAllowedForOrgIdFn?: typeof featureAllowedForOrgId;
  logAuditFn?: typeof logAudit;
  getSiteContextImplFn?: typeof getSiteContextImpl;
  listInboxThreadsImplFn?: typeof listInboxThreadsImpl;
  getInboxThreadImplFn?: typeof getInboxThreadImpl;
  proposeContextUpdateImplFn?: typeof proposeContextUpdateImpl;
  listIntegrationReadbackFn?: typeof listIntegrationReadback;
  doctorIntegrationReadbackFn?: typeof doctorIntegrationReadback;
  assertWorkspaceCapabilityFn?: typeof assertWorkspaceCapability;
  requireAdminActorFn?: (principal: McpPrincipal) => Promise<boolean>;
  opsDeps?: OpsPulseDeps;
};

const authorityPlacementKindSchema = z.enum(['registry', 'article', 'directory']);
const authorityPlacementStatusSchema = z.enum([
  'planned',
  'submitted',
  'needs_verification',
  'live',
  'lost',
  'rejected',
]);
const authorityPlacementLinkRelSchema = z.enum(['dofollow', 'nofollow', 'unknown']);

const listAuthorityPlacementsShape = {
  siteId: z.number().int().positive().describe('Product site id'),
  status: z
    .enum([
      'all',
      'planned',
      'submitted',
      'needs_verification',
      'live',
      'lost',
      'rejected',
      'unclaimed',
    ])
    .optional()
    .describe('Optional placement status filter; defaults to all'),
};

const authorityPlacementItemSchema = z
  .object({
    placementKey: z.string().trim().max(300).optional(),
    kind: authorityPlacementKindSchema,
    sourceDomain: z.string().trim().min(1).max(255),
    title: z.string().trim().min(1).max(300),
    listingUrl: z.string().trim().max(1000).nullable().optional(),
    targetUrls: z.array(z.string().trim().max(1000)).max(100).optional(),
    status: authorityPlacementStatusSchema.optional(),
    linkRel: authorityPlacementLinkRelSchema.optional(),
    directoryId: z.number().int().positive().nullable().optional(),
    utmCampaignId: z.number().int().positive().nullable().optional(),
    costCents: z.number().int().min(0).nullable().optional(),
    badgeRequired: z.boolean().optional(),
    followUpAt: z.string().trim().max(64).nullable().optional(),
    ownerChannel: z.string().trim().max(120).nullable().optional(),
    inboxThreadId: z.number().int().positive().nullable().optional(),
    notes: z.string().trim().max(1000).nullable().optional(),
    submittedAt: z.string().trim().max(64).nullable().optional(),
    verifiedAt: z.string().trim().max(64).nullable().optional(),
  })
  .strict();

const upsertAuthorityPlacementsShape = {
  siteId: z.number().int().positive().describe('Product site id'),
  action: z.enum(['upsert', 'verify_live']).optional().describe('upsert (default) or verify_live'),
  placements: z.array(authorityPlacementItemSchema).max(200).optional(),
  retirePlacementKeys: z.array(z.string().trim().min(1).max(300)).max(200).optional(),
  placementIds: z.array(z.number().int().positive()).max(200).optional(),
  verifyLive: z.boolean().optional(),
};

const integrationListShape = {
  siteId: z
    .number()
    .int()
    .positive()
    .optional()
    .describe('Optional product site id; omit for workspace scope'),
};

const integrationDoctorShape = {
  provider: z.string().min(1).describe('email, search-console, bing, or stripe'),
  grantUid: z
    .string()
    .min(1)
    .optional()
    .describe('Opaque workspace grant id when multiple grants exist'),
  siteId: z
    .number()
    .int()
    .positive()
    .optional()
    .describe('Optional product site id; omit for workspace scope'),
};

const connectorMemoryRulesShape = {
  siteId: z.number().int().positive().describe('Product site id'),
  action: z.enum(['list', 'add']).describe('Action to perform: list or add'),
  text: z.string().trim().min(1).max(300).optional().describe('Rule text when action is add'),
};

const legacyMemoryRulesShape = {
  siteId: z.number().int().positive().describe('Product site id'),
  action: z.enum(['list', 'add', 'delete']).describe('Action to perform: list, add, or delete'),
  text: z.string().trim().min(1).max(300).optional().describe('Rule text when action is add'),
  ruleUid: z
    .string()
    .trim()
    .min(1)
    .max(120)
    .optional()
    .describe('Rule uid (slr_...) when action is delete'),
};

const VALID_DOMAIN_RE = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+$/i;

function isSiteDomainConflict(error: unknown): boolean {
  let current: unknown = error;
  for (let depth = 0; depth < 4 && current && typeof current === 'object'; depth += 1) {
    const candidate = current as {
      code?: unknown;
      constraint?: unknown;
      constraint_name?: unknown;
      cause?: unknown;
    };
    const constraint = candidate.constraint ?? candidate.constraint_name;
    if (
      candidate.code === '23505' &&
      (constraint === 'sites_org_domain_uq' || constraint === 'sites_domain_unique')
    ) {
      return true;
    }
    current = candidate.cause;
  }
  return false;
}

const SEVERITY_ORDER: Record<string, number> = {
  critical: 0,
  warning: 1,
  info: 2,
};

export function createArcopsMcpServer(input: {
  mode: McpServerMode;
  principal: McpPrincipal;
  inboxEnabled: boolean;
  deps?: McpServerFactoryDeps;
}): McpServer {
  const { mode, principal, inboxEnabled } = input;
  const deps = input.deps ?? {};
  const forOrg = deps.forOrgFn ?? TenantDB.forOrg;
  const audit = deps.logAuditFn ?? logAudit;
  const siteContextImpl = deps.getSiteContextImplFn ?? getSiteContextImpl;
  const inboxThreadsLegacyImpl = deps.listInboxThreadsImplFn ?? listInboxThreadsImpl;
  const inboxThreadLegacyImpl = deps.getInboxThreadImplFn ?? getInboxThreadImpl;
  const proposeContextImpl = deps.proposeContextUpdateImplFn ?? proposeContextUpdateImpl;
  const listIntegrations = deps.listIntegrationReadbackFn ?? listIntegrationReadback;
  const doctorIntegration = deps.doctorIntegrationReadbackFn ?? doctorIntegrationReadback;
  const assertCapability = deps.assertWorkspaceCapabilityFn ?? assertWorkspaceCapability;
  const requireAdminActor =
    deps.requireAdminActorFn ??
    (async (p: McpPrincipal): Promise<boolean> => {
      // Mirrors requireCurrentOrgAdminActor (lib/org-admin.ts): org-wide BA API keys
      // carry no attributable human identity and are always denied.
      if (p.source === 'ba-key') return false;
      if (p.source === 'oauth') {
        if (p.orgRole === 'owner' || p.orgRole === 'admin') return true;
        if (p.orgRole !== undefined && p.orgRole !== null) return false;
        if (typeof p.baUserId === 'string' && p.baUserId.length > 0) {
          const membership = await resolveBaUserOrgMembership(p.baUserId, p.orgId);
          return membership?.role === 'owner' || membership?.role === 'admin';
        }
        return false;
      }
      if (typeof p.userId === 'number') {
        const baUserId = await legacyUserMapToBa(p.userId);
        if (!baUserId) return false;
        const membership = await resolveBaUserOrgMembership(baUserId, p.orgId);
        return membership?.role === 'owner' || membership?.role === 'admin';
      }
      return false;
    });
  const opsDeps = deps.opsDeps ?? {};

  const canWrite = principal.scope === 'write' || principal.scope === 'send';
  const canManage =
    mode === 'connector' ? Boolean(principal.oauthScopes?.includes('arcops:manage')) : canWrite;
  const assertWorkspaceAdminActor = async (actionLabel: string) => {
    if (principal.source === 'ba-key') {
      throw new McpScopeError(
        `${actionLabel} requires an attributable workspace owner or admin identity; organization API keys are not permitted.`,
      );
    }
    const isAdmin = await requireAdminActor(principal);
    if (!isAdmin) {
      throw new McpScopeError(`${actionLabel} requires a current workspace owner or admin.`);
    }
  };
  const siteConstraints = normalizeSiteConstraints(
    principal.siteConstraint,
    principal.siteConstraints,
  );
  const isSiteConstrained = Boolean(siteConstraints && siteConstraints.length > 0);
  const ctx: QuayToolContext = {
    orgId: principal.orgId,
    userId: principal.userId,
    userEmail: principal.email,
    siteId: principal.siteConstraint,
    actor: principal.actor,
  };

  const growthDb = forOrg(principal.orgId);
  const effectiveSite = (requested: number) => principal.siteConstraint ?? requested;

  const assertSiteAllowed = async (siteId: number) => {
    if (!checkSiteConstraint(siteConstraints, siteId)) {
      throw new McpSiteConstraintError('API key is constrained to different site(s).');
    }
    await growthDb.assertSiteInOrg(siteId);
  };

  const atSite = async <T>(requested: number, impl: (siteId: number) => Promise<T>) => {
    const siteId = effectiveSite(requested);
    await assertSiteAllowed(siteId);
    return impl(siteId);
  };

  const resolveOptionalSiteId = async (
    requested: number | null | undefined,
    opts: { allowPortfolioWhenConstrained?: boolean } = {},
  ): Promise<number | null> => {
    const resolved = requested == null ? principal.siteConstraint : effectiveSite(requested);
    if (resolved != null) {
      if (!checkSiteConstraint(siteConstraints, resolved)) {
        throw new McpSiteConstraintError('API key is constrained to different site(s).');
      }
      try {
        await growthDb.assertSiteInOrg(resolved);
      } catch (err) {
        if (err instanceof TenantError && err.code === 'not_found') {
          throw new IntegrationReadbackError('site_not_found', 404);
        }
        throw err;
      }
      return resolved;
    }
    if (isSiteConstrained && !opts.allowPortfolioWhenConstrained) {
      throw new McpSiteConstraintError(
        'This credential is restricted to specific products; provide an authorized siteId.',
      );
    }
    return null;
  };

  // Authorization strictly precedes telemetry so cross-org probes never stamp
  // an org A / site B telemetry row.
  const track = async <T>(
    tool: string,
    siteId: number | null,
    impl: () => Promise<T>,
  ): Promise<T> => {
    const telemetrySiteId = principal.siteConstraint ?? siteId;
    if (telemetrySiteId != null) {
      await assertSiteAllowed(telemetrySiteId);
    } else if (
      isSiteConstrained &&
      tool !== 'list_sites' &&
      tool !== 'get_ops_pulse' &&
      tool !== 'list_support_threads' &&
      tool !== 'manage_ops_issues'
    ) {
      throw new McpSiteConstraintError(
        'This credential is restricted to specific products; provide an authorized siteId.',
      );
    }
    try {
      await growthDb.recordMcpToolCall({
        apiKeyId: principal.keyId,
        actor: principal.actor,
        tool,
        siteId: telemetrySiteId,
      });
    } catch (err) {
      console.error('[mcp] telemetry failed:', err);
    }
    return impl();
  };

  const server = new McpServer({
    name: 'arcops',
    version: mode === 'connector' ? '2.0.0' : '1.0.0',
  });

  // ── 1. Curated MCP App Resource (connector mode) ─────────────────────────
  if (mode === 'connector') {
    server.registerResource(
      'ops-pulse-app',
      OPS_PULSE_APP_URI,
      {
        title: 'Arcops Ops Pulse',
        description: 'Interactive multi-product operations pulse and draft approval card.',
        mimeType: OPS_PULSE_MIME_TYPE,
        _meta: OPS_PULSE_RESOURCE_META,
      },
      async () => ({
        contents: [
          {
            uri: OPS_PULSE_APP_URI,
            mimeType: OPS_PULSE_MIME_TYPE,
            text: renderOpsPulseAppHtml(),
            _meta: OPS_PULSE_RESOURCE_META,
          },
        ],
      }),
    );
  }

  // ── 2. Curated 14 Model-Visible Tools (shared by connector & legacy) ───────

  server.registerTool(
    'get_ops_pulse',
    {
      title: 'Get Portfolio Ops Pulse',
      description:
        'Returns a multi-product operations snapshot covering traffic, revenue, search clicks, open support threads, pending reply drafts, and integration health.',
      inputSchema: {
        siteId: z
          .number()
          .int()
          .positive()
          .optional()
          .describe('Optional product site id to focus the snapshot on one product'),
      },
      annotations: makeAnnotations('Get Portfolio Ops Pulse', {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      }),
      ...(mode === 'connector' ? { _meta: OPS_PULSE_TOOL_META } : {}),
    },
    async (args) => {
      try {
        const siteId = await resolveOptionalSiteId(args.siteId, {
          allowPortfolioWhenConstrained: true,
        });
        return await track('get_ops_pulse', siteId, async () => {
          const payload = await buildOpsPulsePayload(growthDb, { siteId, siteConstraints });
          return okStructured(formatOpsPulseSummaryText(payload), payload);
        });
      } catch (err) {
        return toolErrorResult(err, 'ops_pulse_failed');
      }
    },
  );

  server.registerTool(
    'get_product_metrics',
    {
      title: 'Get Product Traffic and Revenue',
      description:
        'Returns traffic, session trends, gross and net revenue, refunds, disputes, and churn metrics for one product over a selected time window.',
      inputSchema: {
        siteId: z.number().int().positive().describe('Product site id'),
        period: z
          .enum(['24h', '7d', '30d', '90d'])
          .optional()
          .describe('Reporting window; defaults to 30d'),
      },
      annotations: makeAnnotations('Get Product Traffic and Revenue', {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      }),
    },
    async (args) => {
      try {
        const siteId = effectiveSite(args.siteId);
        return await track('get_product_metrics', siteId, async () =>
          atSite(siteId, async () =>
            okJson(await buildProductMetrics(growthDb, siteId, args.period ?? '30d')),
          ),
        );
      } catch (err) {
        return toolErrorResult(err, 'product_metrics_failed');
      }
    },
  );

  server.registerTool(
    'get_search_health',
    {
      title: 'Get Multi-Engine Search Health',
      description:
        'Returns Google Search Console metrics, Bing Webmaster data, cached Yandex Webmaster snapshots, technical SEO audit findings, AI Search / GEO citation gaps, AI crawler access checks, and organic opportunities for a product.',
      inputSchema: {
        siteId: z.number().int().positive().describe('Product site id'),
        days: z
          .number()
          .int()
          .min(7)
          .max(90)
          .optional()
          .describe('Lookback window in days; defaults to 30'),
      },
      annotations: makeAnnotations('Get Multi-Engine Search Health', {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      }),
    },
    async (args) => {
      try {
        const siteId = effectiveSite(args.siteId);
        return await track('get_search_health', siteId, async () =>
          atSite(siteId, async () =>
            okJson(await buildSearchHealth(growthDb, siteId, args.days ?? 30, opsDeps)),
          ),
        );
      } catch (err) {
        return toolErrorResult(err, 'search_health_failed');
      }
    },
  );

  server.registerTool(
    'get_product_context',
    {
      title: 'Get Product Context and Rules',
      description:
        "Returns a product's accumulated context document and saved learned rules for advisory, content, and support work.",
      inputSchema: {
        siteId: z.number().int().positive().describe('Product site id'),
      },
      annotations: makeAnnotations('Get Product Context and Rules', {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      }),
    },
    async (args) => {
      try {
        const siteId = effectiveSite(args.siteId);
        return await track('get_product_context', siteId, async () =>
          atSite(siteId, async () => {
            const [contextMarkdown, rules] = await Promise.all([
              siteContextImpl(ctx, { siteId }),
              growthDb.listSiteLearnedRules(siteId),
            ]);
            return okJson({ siteId, contextMarkdown, rules });
          }),
        );
      } catch (err) {
        return toolErrorResult(err, 'product_context_failed');
      }
    },
  );

  if (inboxEnabled) {
    server.registerTool(
      'list_support_threads',
      {
        title: 'List Support Inbox Threads',
        description:
          'Lists customer support threads across email and Telegram for the workspace or a single product, with optional status, channel, unread, and search filters.',
        inputSchema: {
          siteId: z
            .number()
            .int()
            .positive()
            .optional()
            .describe('Optional product site id; omit to query all accessible products'),
          channel: z.enum(['all', 'email', 'telegram']).optional().describe('Channel filter'),
          status: z
            .enum(['open', 'waiting', 'snoozed', 'closed', 'all'])
            .optional()
            .describe('Thread status filter'),
          unreadOnly: z.boolean().optional().describe('When true, returns only unread threads'),
          search: z.string().trim().max(200).optional().describe('Optional text search query'),
          limit: z
            .number()
            .int()
            .min(1)
            .max(50)
            .optional()
            .describe('Maximum number of threads to return; defaults to 20'),
        },
        annotations: makeAnnotations('List Support Inbox Threads', {
          readOnlyHint: true,
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: false,
        }),
      },
      async (args) => {
        try {
          const siteId = await resolveOptionalSiteId(args.siteId, {
            allowPortfolioWhenConstrained: true,
          });
          return await track('list_support_threads', siteId, async () => {
            const result = await growthDb.inboxQueue({
              ...(siteId != null
                ? { siteId }
                : siteConstraints && siteConstraints.length > 0
                  ? { siteIds: siteConstraints }
                  : {}),
              ...(args.channel ? { channel: args.channel } : {}),
              ...(args.status ? { status: args.status } : {}),
              ...(args.unreadOnly !== undefined ? { unread: args.unreadOnly } : {}),
              ...(args.search ? { search: args.search } : {}),
              limit: args.limit ?? 20,
            });
            return okJson(result);
          });
        } catch (err) {
          return toolErrorResult(err, 'support_threads_list_failed');
        }
      },
    );

    server.registerTool(
      'get_support_thread',
      {
        title: 'Get Support Thread and Customer 360',
        description:
          'Returns messages, unsent drafts, and optional customer history for one support thread belonging to a product.',
        inputSchema: {
          siteId: z.number().int().positive().describe('Product site id'),
          threadId: z.number().int().positive().describe('Support thread id'),
          includeCustomerDossier: z
            .boolean()
            .optional()
            .describe('Include customer history dossier when available; defaults to true'),
        },
        annotations: makeAnnotations('Get Support Thread and Customer 360', {
          readOnlyHint: true,
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: false,
        }),
      },
      async (args) => {
        try {
          const siteId = effectiveSite(args.siteId);
          return await track('get_support_thread', siteId, async () =>
            atSite(siteId, async () => {
              const result = await buildSupportThreadResult(
                growthDb,
                siteId,
                args.threadId,
                args.includeCustomerDossier ?? true,
                opsDeps,
              );
              if (!result) {
                return errorJson('thread_not_found', 'Support thread not found for this product.');
              }
              return okJson(result);
            }),
          );
        } catch (err) {
          return toolErrorResult(err, 'support_thread_failed');
        }
      },
    );

    if (canWrite) {
      server.registerTool(
        'draft_support_reply',
        {
          title: 'Draft Support Reply for Approval',
          description:
            'Validates a reply against outbound safety checks and saves a pending approval draft on a support thread. Does not send email or Telegram messages.',
          inputSchema: {
            siteId: z.number().int().positive().describe('Product site id'),
            threadId: z.number().int().positive().describe('Support thread id'),
            bodyText: z
              .string()
              .trim()
              .min(1)
              .max(50_000)
              .describe('Customer-facing reply text to validate and store as a draft'),
            investigationSummary: z
              .string()
              .trim()
              .max(2_000)
              .optional()
              .describe('Optional internal summary shown alongside the draft for human review'),
          },
          annotations: makeAnnotations('Draft Support Reply for Approval', {
            readOnlyHint: false,
            destructiveHint: false,
            idempotentHint: false,
            openWorldHint: false,
          }),
        },
        async (args) => {
          try {
            const siteId = effectiveSite(args.siteId);
            return await track('draft_support_reply', siteId, async () =>
              atSite(siteId, async () => {
                const outcome = await createSafeSupportDraft(
                  growthDb,
                  {
                    siteId,
                    threadId: args.threadId,
                    bodyText: args.bodyText,
                    investigationSummary: args.investigationSummary,
                    authorLegacyUserId: principal.userId,
                  },
                  opsDeps,
                );
                if (!outcome.ok) {
                  return errorJson(
                    outcome.code,
                    outcome.message,
                    outcome.safety
                      ? {
                          safetyFlags: outcome.safety.safetyFlags,
                          details: outcome.safety.details,
                        }
                      : undefined,
                  );
                }
                void audit({
                  req: {
                    org: { orgId: principal.orgId },
                    apiKey: principal.keyId
                      ? { id: principal.keyId, scope: principal.scope }
                      : undefined,
                  },
                  user: { userId: principal.userId, email: principal.email },
                  siteId,
                  action: 'inbox.draft.create',
                  targetType: 'inbox_draft',
                  targetId: outcome.draft.id,
                  metadata: {
                    threadId: args.threadId,
                    source: outcome.draft.source,
                    approvalStatus: outcome.draft.approvalStatus,
                    via: principal.actor,
                  },
                });
                return okJson({ ok: true, draft: outcome.draft });
              }),
            );
          } catch (err) {
            return toolErrorResult(err, 'draft_support_reply_failed');
          }
        },
      );
    }
  }

  server.registerTool(
    'list_authority_placements',
    {
      title: 'List Authority Placements',
      description:
        'Lists directory, registry, and article placements, unclaimed channels, and referral summary metrics for a product.',
      inputSchema: listAuthorityPlacementsShape,
      annotations: makeAnnotations('List Authority Placements', {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      }),
    },
    async (args) => {
      try {
        const siteId = effectiveSite(args.siteId);
        return await track('list_authority_placements', siteId, async () =>
          atSite(siteId, async () => {
            const overview = await growthDb.listSiteAuthorityPlacements(siteId, {
              readOnly: true,
              includeSiblingChannels: !isSiteConstrained,
            });
            const status = args.status;
            if (!status || status === 'all') {
              return okJson(overview);
            }
            if (status === 'unclaimed') {
              return okJson({
                siteDomain: overview.siteDomain,
                unclaimedChannels: overview.unclaimedChannels,
                summary: overview.summary,
              });
            }
            return okJson({
              siteDomain: overview.siteDomain,
              placements: overview.placements.filter((p) => p.status === status),
              summary: overview.summary,
            });
          }),
        );
      } catch (err) {
        return toolErrorResult(err, 'authority_request_failed');
      }
    },
  );

  server.registerTool(
    'check_integration_health',
    {
      title: 'Check Integration Health',
      description:
        'Returns cached integration grants, bindings, health checks, and freshness diagnostics for email, Search Console, Bing, or Stripe. Performs no external provider calls.',
      inputSchema: {
        siteId: z
          .number()
          .int()
          .positive()
          .optional()
          .describe('Optional product site id; omit for workspace scope'),
        provider: z
          .enum(['email', 'search-console', 'bing', 'stripe'])
          .optional()
          .describe('Optional provider name to return a detailed doctor snapshot'),
        grantUid: z
          .string()
          .min(1)
          .optional()
          .describe('Opaque workspace grant id when multiple grants exist'),
      },
      annotations: makeAnnotations('Check Integration Health', {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      }),
    },
    async (args) => {
      try {
        const siteId = await resolveOptionalSiteId(args.siteId);
        if (args.provider) {
          return okJson(
            await doctorIntegration({
              orgId: principal.orgId,
              provider: args.provider,
              grantUid: args.grantUid,
              siteId,
            }),
          );
        }
        return okJson(await listIntegrations({ orgId: principal.orgId, siteId }));
      } catch (err) {
        return toolErrorResult(err, 'provider_request_failed');
      }
    },
  );

  const registerLegacyMemoryRulesTool = (
    toolName: 'site_memory_rules' | 'mika_memory_rules',
    title: string,
    description: string,
  ) => {
    server.registerTool(
      toolName,
      {
        title,
        description,
        inputSchema: legacyMemoryRulesShape,
        annotations: makeAnnotations(title, {
          readOnlyHint: false,
          destructiveHint: true,
          idempotentHint: false,
          openWorldHint: false,
        }),
      },
      async (args) => {
        try {
          const siteId = effectiveSite(args.siteId);
          return await track(toolName, siteId, async () =>
            atSite(siteId, async () => {
              if (args.action === 'list') {
                const rules = await growthDb.listSiteLearnedRules(siteId);
                return okJson({ rules });
              }
              if (!canWrite) {
                throw new McpScopeError('Modifying product memory rules requires write scope.');
              }
              if (args.action === 'add') {
                if (!args.text?.trim()) {
                  return errorJson('rule_text_invalid', 'Rule text is required.');
                }
                const rule = await growthDb.createSiteLearnedRule(siteId, args.text, ctx.actor);
                return okJson({ ok: true, rule });
              }
              if (!args.ruleUid?.trim()) {
                return errorJson('rule_uid_required', 'ruleUid is required.');
              }
              await growthDb.deleteSiteLearnedRule(siteId, args.ruleUid);
              return okJson({ ok: true, deletedRuleUid: args.ruleUid });
            }),
          );
        } catch (err) {
          return toolErrorResult(err, 'memory_rules_failed');
        }
      },
    );
  };

  if (mode === 'connector') {
    server.registerTool(
      'site_memory_rules',
      {
        title: 'Manage Product Memory Rules',
        description:
          'Lists or adds durable operational preference rules for a product. Adding rules requires write scope. Remove rules from the Arcops dashboard.',
        inputSchema: connectorMemoryRulesShape,
        annotations: makeAnnotations('Manage Product Memory Rules', {
          readOnlyHint: false,
          destructiveHint: false,
          idempotentHint: false,
          openWorldHint: false,
        }),
      },
      async (args) => {
        try {
          const siteId = effectiveSite(args.siteId);
          return await track('site_memory_rules', siteId, async () =>
            atSite(siteId, async () => {
              if (args.action === 'list') {
                const rules = await growthDb.listSiteLearnedRules(siteId);
                return okJson({ rules });
              }
              if (!canWrite) {
                throw new McpScopeError('Adding product memory rules requires write scope.');
              }
              if (!args.text?.trim()) {
                return errorJson('rule_text_invalid', 'Rule text is required.');
              }
              const rule = await growthDb.createSiteLearnedRule(siteId, args.text, ctx.actor);
              return okJson({ ok: true, rule });
            }),
          );
        } catch (err) {
          return toolErrorResult(err, 'memory_rules_failed');
        }
      },
    );
  } else {
    registerLegacyMemoryRulesTool(
      'site_memory_rules',
      'Manage Product Memory Rules',
      'Lists, adds, or deletes durable content preference rules for a product. Adding or deleting rules requires write scope.',
    );
  }

  server.registerTool(
    'manage_ops_issues',
    {
      title: 'Manage Product Ops Issues',
      description:
        'Lists operational issues across the workspace or for one product, or logs a new operational issue for a product. Creating issues requires write scope.',
      inputSchema: {
        action: z.enum(['list', 'create']).describe('Action to perform: list or create'),
        siteId: z
          .number()
          .int()
          .positive()
          .optional()
          .describe(
            'Product site id; optional for list across accessible products, required for create',
          ),
        status: z
          .enum(['open', 'in_progress', 'verifying', 'resolved', 'dismissed', 'all'])
          .optional()
          .describe('Issue status filter for list; defaults to open'),
        severity: z
          .enum(['critical', 'warning', 'info'])
          .optional()
          .describe('Severity filter for list, or severity when action is create'),
        title: z
          .string()
          .trim()
          .min(1)
          .max(300)
          .optional()
          .describe('Short issue title when action is create'),
        summary: z
          .string()
          .trim()
          .min(1)
          .max(4000)
          .optional()
          .describe('Detailed issue summary when action is create'),
        category: z
          .string()
          .trim()
          .min(1)
          .max(80)
          .optional()
          .describe('Optional issue category or kind'),
        limit: z
          .number()
          .int()
          .min(1)
          .max(50)
          .optional()
          .describe('Maximum number of issues to return for list; defaults to 20'),
      },
      annotations: makeAnnotations('Manage Product Ops Issues', {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      }),
    },
    async (args) => {
      try {
        const matchedKind =
          args.category && OPS_ISSUE_KINDS.includes(args.category as OpsIssueKind)
            ? (args.category as OpsIssueKind)
            : undefined;

        if (args.action === 'list') {
          const siteId = await resolveOptionalSiteId(args.siteId, {
            allowPortfolioWhenConstrained: true,
          });
          const status = args.status ?? 'open';
          const limit = args.limit ?? 20;

          return await track('manage_ops_issues', siteId, async () => {
            if (siteId == null && siteConstraints && siteConstraints.length > 0) {
              const perSite = await Promise.all(
                siteConstraints.map((allowedId) =>
                  growthDb.listOpsIssues({
                    siteId: allowedId,
                    status,
                    ...(args.severity ? { severity: args.severity } : {}),
                    ...(matchedKind ? { kind: matchedKind } : {}),
                    limit,
                  }),
                ),
              );
              const mergedIssues = perSite
                .flatMap((entry) => entry.issues)
                .sort((a, b) => {
                  const sevDiff =
                    (SEVERITY_ORDER[a.severity] ?? 9) - (SEVERITY_ORDER[b.severity] ?? 9);
                  if (sevDiff !== 0) return sevDiff;
                  const timeDiff = Date.parse(b.last_seen_at) - Date.parse(a.last_seen_at);
                  if (!Number.isNaN(timeDiff) && timeDiff !== 0) return timeDiff;
                  return b.id - a.id;
                })
                .slice(0, limit);
              const counts = perSite.reduce(
                (acc, entry) => ({
                  attention: acc.attention + (entry.counts?.attention ?? 0),
                  in_progress: acc.in_progress + (entry.counts?.in_progress ?? 0),
                  verifying: acc.verifying + (entry.counts?.verifying ?? 0),
                  resolved: acc.resolved + (entry.counts?.resolved ?? 0),
                }),
                { attention: 0, in_progress: 0, verifying: 0, resolved: 0 },
              );
              return okJson({ issues: mergedIssues, counts });
            }

            const result = await growthDb.listOpsIssues({
              ...(siteId != null ? { siteId } : {}),
              status,
              ...(args.severity ? { severity: args.severity } : {}),
              ...(matchedKind ? { kind: matchedKind } : {}),
              limit,
            });
            return okJson(result);
          });
        }

        if (!canWrite) {
          throw new McpScopeError('Creating operational issues requires write scope.');
        }
        const requestedSiteId = args.siteId ?? principal.siteConstraint;
        if (requestedSiteId == null) {
          return errorJson(
            'site_id_required',
            'siteId is required when creating an operational issue.',
          );
        }
        const siteId = effectiveSite(requestedSiteId);
        return await track('manage_ops_issues', siteId, async () =>
          atSite(siteId, async () => {
            const title = args.title?.trim() ?? '';
            const summary = args.summary?.trim() ?? '';
            if (!title) {
              return errorJson('issue_title_required', 'title is required when action is create.');
            }
            if (!summary) {
              return errorJson(
                'issue_summary_required',
                'summary is required when action is create.',
              );
            }
            const kind: OpsIssueKind = matchedKind ?? 'manual';
            const severity = args.severity ?? 'warning';
            const { issue, created } = await growthDb.createOpsIssue({
              siteId,
              kind,
              severity,
              title,
              summary,
              evidenceJson: args.category && !matchedKind ? { category: args.category.trim() } : {},
              verificationMode: 'manual',
            });
            void audit({
              req: {
                org: { orgId: principal.orgId },
                apiKey: principal.keyId
                  ? { id: principal.keyId, scope: principal.scope }
                  : undefined,
              },
              user: { userId: principal.userId, email: principal.email },
              siteId,
              action: 'ops_issue.created',
              targetType: 'ops_issue',
              targetId: String(issue.id),
              metadata: {
                kind: issue.kind,
                severity: issue.severity,
                category: args.category ?? null,
                created,
                via: principal.actor,
              },
            });
            return okJson({ ok: true, created, issue });
          }),
        );
      } catch (err) {
        return toolErrorResult(err, 'ops_issues_failed');
      }
    },
  );

  server.registerTool(
    'get_growth_attribution',
    {
      title: 'Get Growth Attribution and Funnels',
      description:
        'Returns UTM campaign performance, conversion funnel progress, and first-touch attribution health diagnostics for a product over a selected lookback window.',
      inputSchema: {
        siteId: z.number().int().positive().describe('Product site id'),
        days: z
          .number()
          .int()
          .min(7)
          .max(90)
          .optional()
          .describe('Lookback window in days; defaults to 30'),
      },
      annotations: makeAnnotations('Get Growth Attribution and Funnels', {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      }),
    },
    async (args) => {
      try {
        const siteId = effectiveSite(args.siteId);
        return await track('get_growth_attribution', siteId, async () =>
          atSite(siteId, async () =>
            okJson(await buildGrowthAttribution(growthDb, siteId, args.days ?? 30, opsDeps)),
          ),
        );
      } catch (err) {
        return toolErrorResult(err, 'growth_attribution_failed');
      }
    },
  );

  if (canWrite) {
    server.registerTool(
      'draft_social_post',
      {
        title: 'Draft Social Post for Approval',
        description:
          'Validates social post copy against public outbound safety guardrails and saves a draft for human review. Never publishes to X or YouTube.',
        inputSchema: {
          siteId: z.number().int().positive().describe('Product site id'),
          platform: z
            .enum(['x', 'youtube'])
            .optional()
            .describe('Target social platform; defaults to x'),
          tweets: z
            .array(z.string().trim().min(1).max(4000))
            .min(1)
            .max(12)
            .describe('Post items to validate and store as a draft'),
          campaignSlug: z
            .string()
            .trim()
            .min(1)
            .max(80)
            .optional()
            .describe('Optional campaign slug associated with the social draft'),
        },
        annotations: makeAnnotations('Draft Social Post for Approval', {
          readOnlyHint: false,
          destructiveHint: false,
          idempotentHint: false,
          openWorldHint: false,
        }),
      },
      async (args) => {
        try {
          const siteId = effectiveSite(args.siteId);
          return await track('draft_social_post', siteId, async () =>
            atSite(siteId, async () => {
              const outcome = await createSafeSocialDraft(
                growthDb,
                {
                  siteId,
                  platform: args.platform ?? 'x',
                  tweets: args.tweets,
                  campaignSlug: args.campaignSlug,
                },
                opsDeps,
              );
              if (!outcome.ok) {
                return errorJson(outcome.code, outcome.message, {
                  safetyFlags: outcome.safety.safetyFlags,
                  details: outcome.safety.details,
                });
              }
              void audit({
                req: {
                  org: { orgId: principal.orgId },
                  apiKey: principal.keyId
                    ? { id: principal.keyId, scope: principal.scope }
                    : undefined,
                },
                user: { userId: principal.userId, email: principal.email },
                siteId,
                action: 'site.social.draft.create',
                targetType: 'site_social_post',
                targetId: outcome.post.uid,
                metadata: {
                  platform: args.platform ?? 'x',
                  tweetCount: args.tweets.length,
                  campaignSlug: args.campaignSlug ?? null,
                  via: principal.actor,
                },
              });
              return okJson({
                ok: true,
                published: false,
                status: 'draft',
                post: outcome.post,
              });
            }),
          );
        } catch (err) {
          return toolErrorResult(err, 'draft_social_post_failed');
        }
      },
    );
  }

  server.registerTool(
    'manage_product_setup',
    {
      title: 'Manage Product Setup and Share Links',
      description:
        'Retrieves first-party tracking snippets, lists or creates read-only report share links, or registers a new product in the workspace. Creating share links or products requires write scope.',
      inputSchema: {
        action: z
          .enum(['get_snippet', 'list_share_links', 'create_share_link', 'create_product'])
          .describe('Setup action to perform'),
        siteId: z
          .number()
          .int()
          .positive()
          .optional()
          .describe(
            'Product site id; required for get_snippet, list_share_links, and create_share_link',
          ),
        name: z
          .string()
          .trim()
          .min(1)
          .max(120)
          .optional()
          .describe('Product display name when action is create_product'),
        domain: z
          .string()
          .trim()
          .min(1)
          .max(255)
          .optional()
          .describe('Product domain when action is create_product'),
        label: z
          .string()
          .trim()
          .max(80)
          .optional()
          .describe('Optional share link label when action is create_share_link'),
      },
      annotations: makeAnnotations('Manage Product Setup and Share Links', {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      }),
    },
    async (args) => {
      try {
        const appUrl = resolveRuntimeOrigin();

        if (args.action === 'create_product') {
          if (isSiteConstrained) {
            throw new McpSiteConstraintError(
              'This credential is restricted to specific products and cannot create new products.',
            );
          }
          if (!canManage) {
            throw new McpScopeError(
              mode === 'connector'
                ? 'Creating products requires the arcops:manage scope. Re-authorize to grant product management access.'
                : 'Creating products requires write scope.',
            );
          }
          const name = args.name?.trim() ?? '';
          const rawDomain = args.domain?.trim() ?? '';
          if (!name || !rawDomain) {
            return errorJson(
              'invalid_product_input',
              'Both name and domain are required to create a product.',
            );
          }
          const cleanDomain = rawDomain
            .toLowerCase()
            .replace(/^https?:\/\//i, '')
            .replace(/\/+$/, '');
          if (!VALID_DOMAIN_RE.test(cleanDomain)) {
            return errorJson(
              'invalid_domain',
              'Provide a valid product domain such as app.example.com.',
            );
          }

          return await track('manage_product_setup', null, async () => {
            let maxProducts: number | undefined;
            let limitErrorMessage: string | undefined;
            const enforceCapability =
              Boolean(deps.assertWorkspaceCapabilityFn) ||
              (!isSelfHosted() && readPlatformBillingConfig().enforcementEnabled);
            if (enforceCapability) {
              const cap = await assertCapability(principal.orgId, 'add_product');
              if (!cap.allowed) {
                const limitMessage =
                  mode === 'connector' ? 'Workspace active product limit reached.' : cap.message;
                return errorJson(cap.code, limitMessage);
              }
              maxProducts = cap.usage.product_limit;
              limitErrorMessage = 'Workspace active product limit reached.';
            }

            try {
              const site = await growthDb.createSite({
                domain: cleanDomain,
                name,
                userId: principal.userId,
                ...(maxProducts !== undefined ? { maxProducts, limitErrorMessage } : {}),
              });
              void audit({
                req: {
                  org: { orgId: principal.orgId },
                  apiKey: principal.keyId
                    ? { id: principal.keyId, scope: principal.scope }
                    : undefined,
                },
                user: { userId: principal.userId, email: principal.email },
                siteId: site.id,
                action: 'site.created',
                targetType: 'site',
                targetId: site.id,
                metadata: { domain: cleanDomain, name, via: principal.actor },
              });
              const trackingSnippet = `<!-- Arcops Analytics -->\n<script defer src="${appUrl}/t.js" data-site="${site.id}"></script>`;
              return okJson({
                ok: true,
                site: { id: site.id, name: site.name, domain: site.domain },
                trackingSnippet,
              });
            } catch (err) {
              if (isSiteDomainConflict(err)) {
                return errorJson(
                  'site_domain_exists',
                  'A product with this domain already exists in this workspace.',
                );
              }
              throw err;
            }
          });
        }

        const requestedSiteId = args.siteId ?? principal.siteConstraint;
        if (requestedSiteId == null) {
          return errorJson('site_id_required', `siteId is required for ${args.action}.`);
        }
        const siteId = effectiveSite(requestedSiteId);

        if (args.action === 'get_snippet') {
          return await track('manage_product_setup', siteId, async () =>
            atSite(siteId, async () => {
              const site = (await growthDb.siteWithSignals(siteId)) as {
                id: number;
                name: string;
                domain: string;
              } | null;
              if (!site) {
                throw new TenantError(404, 'not_found', 'Product not found.');
              }
              const trackingSnippet = `<!-- Arcops Analytics -->\n<script defer src="${appUrl}/t.js" data-site="${site.id}"></script>`;
              const stripeSnippet = `// Optional: link trusted billing records to visitor attribution & product identity.\nconst customer = await stripe.customers.create({\n  email: currentUser.email,\n  metadata: {\n    ts_visitor_id: req.cookies._ts_vid,\n    ts_session_id: req.cookies._ts_sid,\n    arcops_user_id: currentUser.id,\n    arcops_account_id: currentWorkspace.id,\n  },\n});`;
              return okJson({
                site: { id: site.id, name: site.name, domain: site.domain },
                trackingSnippet,
                stripeSnippet,
              });
            }),
          );
        }

        if (args.action === 'list_share_links') {
          if (mode === 'connector' && !canManage) {
            throw new McpScopeError(
              'Listing share links requires the arcops:manage scope. Re-authorize to grant product management access.',
            );
          }
          await assertWorkspaceAdminActor('Listing share links');
          return await track('manage_product_setup', siteId, async () =>
            atSite(siteId, async () => {
              const state = await growthDb.listSiteShareLinks(siteId);
              // Multi-site share links grant access to every id in link.siteIds.
              // Hide any link whose covered sites extend beyond a constrained credential.
              const visibleLinks = isSiteConstrained
                ? state.links.filter((link) => {
                    const covered =
                      Array.isArray(link.siteIds) && link.siteIds.length > 0
                        ? [siteId, ...link.siteIds]
                        : [siteId];
                    return covered.every((coveredId) =>
                      checkSiteConstraint(siteConstraints, coveredId),
                    );
                  })
                : state.links;
              return okJson({
                siteId,
                links: visibleLinks.map((link) => ({
                  ...link,
                  shareUrl: `${appUrl}/s/${link.token}`,
                })),
              });
            }),
          );
        }

        if (!canManage) {
          throw new McpScopeError(
            mode === 'connector'
              ? 'Creating share links requires the arcops:manage scope. Re-authorize to grant product management access.'
              : 'Creating share links requires write scope.',
          );
        }
        await assertWorkspaceAdminActor('Creating share links');
        return await track('manage_product_setup', siteId, async () =>
          atSite(siteId, async () => {
            const created = await growthDb.createSiteShareLink(siteId, {
              label: args.label,
            });
            void audit({
              req: {
                org: { orgId: principal.orgId },
                apiKey: principal.keyId
                  ? { id: principal.keyId, scope: principal.scope }
                  : undefined,
              },
              user: { userId: principal.userId, email: principal.email },
              siteId,
              action: 'site.share_link_created',
              targetType: 'site_share_link',
              targetId: created.link.uid,
              metadata: {
                label: created.link.label,
                sections: created.link.sections,
                siteIds: created.link.siteIds ?? [siteId],
                maskEmails: created.link.maskEmails,
                expiresAt: created.link.expiresAt ?? null,
                via: principal.actor,
              },
            });
            return okJson({
              ok: true,
              link: created.link,
              shareUrl: `${appUrl}/s/${created.link.token}`,
            });
          }),
        );
      } catch (err) {
        return toolErrorResult(err, 'product_setup_failed');
      }
    },
  );

  // ── 3. App-Only Tool for MCP App Pending Drafts (connector mode only) ──────
  if (mode === 'connector' && inboxEnabled) {
    server.registerTool(
      'app_manage_pending_draft',
      {
        title: 'Manage Pending Support Draft',
        description:
          'Edits or rejects a pending support draft after outbound safety validation. Never approves or sends outbound messages over OAuth.',
        inputSchema: {
          siteId: z.number().int().positive().describe('Product site id'),
          threadId: z.number().int().positive().describe('Support thread id'),
          draftId: z.number().int().positive().describe('Pending draft id'),
          action: z.enum(['edit', 'reject']).describe('Draft action: edit or reject'),
          bodyText: z
            .string()
            .trim()
            .min(1)
            .max(50_000)
            .optional()
            .describe('Updated reply body when action is edit'),
          expectedBodySha256: z
            .string()
            .regex(/^[a-f0-9]{64}$/)
            .optional()
            .describe('SHA-256 hex digest of the full draft body loaded before editing/rejecting'),
          reason: z.string().trim().max(500).optional().describe('Optional operator note'),
        },
        annotations: makeAnnotations('Manage Pending Support Draft', {
          readOnlyHint: false,
          destructiveHint: false,
          idempotentHint: false,
          openWorldHint: false,
        }),
        _meta: OPS_PULSE_APP_ONLY_META,
      },
      async (args) => {
        try {
          if (!canWrite) {
            throw new McpScopeError('Managing pending drafts requires write scope.');
          }
          const siteId = effectiveSite(args.siteId);
          return await track('app_manage_pending_draft', siteId, async () =>
            atSite(siteId, async () => {
              const outcome = await managePendingSupportDraft(
                growthDb,
                {
                  siteId,
                  threadId: args.threadId,
                  draftId: args.draftId,
                  action: args.action,
                  bodyText: args.bodyText,
                  expectedBodySha256: args.expectedBodySha256,
                  actorEmail: principal.email,
                },
                opsDeps,
              );
              if (!outcome.ok) {
                return errorJson(
                  outcome.code,
                  outcome.message,
                  outcome.safety
                    ? {
                        safetyFlags: outcome.safety.safetyFlags,
                        details: outcome.safety.details,
                      }
                    : undefined,
                );
              }
              void audit({
                req: {
                  org: { orgId: principal.orgId },
                  apiKey: principal.keyId
                    ? { id: principal.keyId, scope: principal.scope }
                    : undefined,
                },
                user: { userId: principal.userId, email: principal.email },
                siteId,
                action: `inbox.draft.${args.action}`,
                targetType: 'inbox_draft',
                targetId: outcome.draftId,
                metadata: {
                  threadId: args.threadId,
                  approvalStatus: outcome.approvalStatus,
                  updatedBody: outcome.updatedBody,
                  reason: args.reason ?? null,
                  via: principal.actor,
                },
              });
              const updatedPulse = await buildOpsPulsePayload(growthDb, { siteConstraints });
              return okStructured(
                `Draft #${outcome.draftId} updated (${outcome.approvalStatus}).`,
                updatedPulse,
              );
            }),
          );
        } catch (err) {
          return toolErrorResult(err, 'manage_pending_draft_failed');
        }
      },
    );
  }

  // ── 4. Legacy Backward-Compat Tools (/api/mcp only) ────────────────────────
  if (mode === 'legacy') {
    server.registerTool(
      'list_sites',
      {
        title: 'List Portfolio Sites',
        description: 'Lists every non-archived site in the workspace (id, name, domain).',
        inputSchema: {},
        annotations: makeAnnotations('List Portfolio Sites', {
          readOnlyHint: true,
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: false,
        }),
      },
      async () =>
        track('list_sites', principal.siteConstraint, async () => {
          let rows: Array<{ id: number; name: string; domain: string }>;
          if (!siteConstraints || siteConstraints.length === 0) {
            rows = await growthDb.listSitesWithSignals({ includeArchived: false });
          } else if (principal.siteConstraint != null) {
            const row = await growthDb.siteWithSignals(principal.siteConstraint);
            rows = row ? [row] : [];
          } else {
            const allRows = await growthDb.listSitesWithSignals({ includeArchived: false });
            rows = allRows.filter((row) => siteConstraints.includes(row.id));
          }
          return okText(
            rows.map((row) => `- #${row.id} ${row.name} (${row.domain})`).join('\n') ||
              '(no sites)',
          );
        }),
    );

    server.registerTool(
      'get_site_context',
      {
        title: 'Get Site Context',
        description: "Gets a site's accumulated Context Tree rendered as markdown.",
        inputSchema: siteIdShape,
        annotations: makeAnnotations('Get Site Context', {
          readOnlyHint: true,
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: false,
        }),
      },
      async (args) => {
        const siteId = effectiveSite(args.siteId);
        return track('get_site_context', siteId, async () =>
          atSite(siteId, async () => okText(await siteContextImpl(ctx, { siteId }))),
        );
      },
    );

    if (inboxEnabled) {
      server.registerTool(
        'list_inbox_threads',
        {
          title: 'List Inbox Threads',
          description: "Lists a site's email inbox threads (defaults to open).",
          inputSchema: listThreadsShape,
          annotations: makeAnnotations('List Inbox Threads', {
            readOnlyHint: true,
            destructiveHint: false,
            idempotentHint: true,
            openWorldHint: false,
          }),
        },
        async (args) => {
          const siteId = effectiveSite(args.siteId);
          return track('list_inbox_threads', siteId, async () =>
            atSite(siteId, async () =>
              okText(await inboxThreadsLegacyImpl(ctx, { ...args, siteId })),
            ),
          );
        },
      );

      server.registerTool(
        'get_inbox_thread',
        {
          title: 'Get Inbox Thread',
          description: 'Gets the full message stream of one inbox thread.',
          inputSchema: getThreadShape,
          annotations: makeAnnotations('Get Inbox Thread', {
            readOnlyHint: true,
            destructiveHint: false,
            idempotentHint: true,
            openWorldHint: false,
          }),
        },
        async (args) => {
          const siteId = effectiveSite(args.siteId);
          return track('get_inbox_thread', siteId, async () =>
            atSite(siteId, async () =>
              okText(await inboxThreadLegacyImpl(ctx, { ...args, siteId })),
            ),
          );
        },
      );
    }

    server.registerTool(
      'integration_list',
      {
        title: 'List Integrations',
        description:
          'Lists workspace or site integration grants, bindings, effective routes, health, and freshness.',
        inputSchema: integrationListShape,
        annotations: makeAnnotations('List Integrations', {
          readOnlyHint: true,
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: false,
        }),
      },
      async (args) => {
        try {
          const siteId = await resolveOptionalSiteId(args.siteId);
          return okJson(await listIntegrations({ orgId: principal.orgId, siteId }));
        } catch (err) {
          return toolErrorResult(err, 'provider_request_failed');
        }
      },
    );

    server.registerTool(
      'integration_doctor',
      {
        title: 'Run Integration Doctor',
        description:
          'Reads a cached, deterministic Integration Doctor snapshot. No provider calls or writes are performed.',
        inputSchema: integrationDoctorShape,
        annotations: makeAnnotations('Run Integration Doctor', {
          readOnlyHint: true,
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: false,
        }),
      },
      async (args) => {
        try {
          const siteId = await resolveOptionalSiteId(args.siteId);
          return okJson(
            await doctorIntegration({
              orgId: principal.orgId,
              provider: args.provider,
              grantUid: args.grantUid,
              siteId,
            }),
          );
        } catch (err) {
          return toolErrorResult(err, 'provider_request_failed');
        }
      },
    );

    registerLegacyMemoryRulesTool(
      'mika_memory_rules',
      'Manage Mika Memory Rules (Legacy)',
      "Legacy alias for site_memory_rules. Reads or manages a site's durable learned rules. Add/delete require write scope.",
    );

    server.registerTool(
      'get_geo_citation_gaps',
      {
        title: 'List GEO Citation Gaps',
        description:
          'Lists ranked third-party URLs cited by AI answer engines where competitors appear and the site is absent.',
        inputSchema: {
          siteId: z.number().int().positive().describe('site id'),
          status: z.enum(['open', 'promoted', 'dismissed', 'resolved', 'all']).optional(),
          limit: z.number().int().min(1).max(100).optional(),
        },
        annotations: makeAnnotations('List GEO Citation Gaps', {
          readOnlyHint: true,
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: false,
        }),
      },
      async (args) => {
        const siteId = effectiveSite(args.siteId);
        return track('get_geo_citation_gaps', siteId, async () =>
          atSite(siteId, async () => {
            const { and, desc, eq } = await import('drizzle-orm');
            const { siteGeoCitationGaps } = await import('@/db/schema');
            const { systemDb } = await import('@/lib/db/tenant');
            const conds = [
              eq(siteGeoCitationGaps.orgId, ctx.orgId),
              eq(siteGeoCitationGaps.siteId, siteId),
            ];
            if (args.status && args.status !== 'all') {
              conds.push(eq(siteGeoCitationGaps.status, args.status));
            } else if (!args.status) {
              conds.push(eq(siteGeoCitationGaps.status, 'open'));
            }
            const gaps = await systemDb
              .select()
              .from(siteGeoCitationGaps)
              .where(and(...conds))
              .orderBy(desc(siteGeoCitationGaps.priorityScore))
              .limit(args.limit ?? 30);
            return okJson({ siteId, gaps });
          }),
        );
      },
    );

    if (canWrite) {
      server.registerTool(
        'upsert_authority_placements',
        {
          title: 'Upsert Authority Placements',
          description:
            "Upserts, retires, or live-verifies a site's external authority placements. Requires write scope.",
          inputSchema: upsertAuthorityPlacementsShape,
          annotations: makeAnnotations('Upsert Authority Placements', {
            readOnlyHint: false,
            destructiveHint: false,
            idempotentHint: false,
            openWorldHint: true,
          }),
        },
        async (args) => {
          const siteId = effectiveSite(args.siteId);
          return track('upsert_authority_placements', siteId, async () =>
            atSite(siteId, async () => {
              try {
                const action = args.action ?? 'upsert';
                const auditReq = {
                  org: { orgId: principal.orgId },
                  apiKey: { id: principal.keyId, scope: principal.scope },
                };
                if (action === 'verify_live') {
                  const verification = await growthDb.verifySiteAuthorityPlacementsLive(siteId, {
                    placementIds: args.placementIds,
                  });
                  void audit({
                    req: auditReq,
                    user: { userId: ctx.userId, email: ctx.userEmail },
                    siteId,
                    action: 'site.authority_placements_verified',
                    targetType: 'site_authority_placements',
                    targetId: String(siteId),
                    metadata: verification,
                  });
                  const overview = await growthDb.listSiteAuthorityPlacements(siteId, {
                    readOnly: true,
                    includeSiblingChannels: !isSiteConstrained,
                  });
                  return okJson({ ...overview, verification });
                }

                const items: AuthorityPlacementUpsertInput[] = (args.placements ?? []).map(
                  (raw) => ({
                    placementKey: raw.placementKey,
                    kind: raw.kind,
                    sourceDomain: raw.sourceDomain,
                    title: raw.title,
                    ...(raw.listingUrl !== undefined ? { listingUrl: raw.listingUrl } : {}),
                    ...(raw.targetUrls !== undefined ? { targetUrls: raw.targetUrls } : {}),
                    status: raw.status ?? 'submitted',
                    ...(raw.linkRel !== undefined ? { linkRel: raw.linkRel } : {}),
                    directoryId: raw.directoryId,
                    ...(raw.utmCampaignId !== undefined
                      ? { utmCampaignId: raw.utmCampaignId }
                      : {}),
                    ...(raw.costCents !== undefined ? { costCents: raw.costCents } : {}),
                    ...(raw.badgeRequired !== undefined
                      ? { badgeRequired: raw.badgeRequired }
                      : {}),
                    ...(raw.followUpAt !== undefined ? { followUpAt: raw.followUpAt } : {}),
                    ...(raw.ownerChannel !== undefined ? { ownerChannel: raw.ownerChannel } : {}),
                    ...(raw.inboxThreadId !== undefined
                      ? { inboxThreadId: raw.inboxThreadId }
                      : {}),
                    ...(raw.notes !== undefined ? { notes: raw.notes } : {}),
                    ...(raw.submittedAt !== undefined ? { submittedAt: raw.submittedAt } : {}),
                    ...(raw.verifiedAt !== undefined ? { verifiedAt: raw.verifiedAt } : {}),
                  }),
                );
                const retirePlacementKeys = args.retirePlacementKeys ?? [];

                if (items.length === 0 && retirePlacementKeys.length === 0) {
                  return errorJson(
                    'authority_placement_invalid',
                    'Provide at least one placement to upsert, retirePlacementKeys, or set action to verify_live.',
                  );
                }

                const result = await growthDb.upsertSiteAuthorityPlacements(siteId, items, {
                  retirePlacementKeys,
                });
                const verification = args.verifyLive
                  ? await growthDb.verifySiteAuthorityPlacementsLive(siteId, {
                      placementIds: args.placementIds ?? result.placementIds,
                    })
                  : undefined;

                void audit({
                  req: auditReq,
                  user: { userId: ctx.userId, email: ctx.userEmail },
                  siteId,
                  action: 'site.authority_placements_upserted',
                  targetType: 'site_authority_placements',
                  targetId: String(siteId),
                  metadata: {
                    retiredCount: result.retiredCount,
                    upsertedCount: result.upsertedCount,
                    verifiedCount: verification?.verifiedCount ?? 0,
                  },
                });

                const overview = await growthDb.listSiteAuthorityPlacements(siteId, {
                  readOnly: true,
                  includeSiblingChannels: !isSiteConstrained,
                });
                return okJson({
                  ...overview,
                  ...(retirePlacementKeys.length > 0 ? { retiredCount: result.retiredCount } : {}),
                  upsertedCount: result.upsertedCount,
                  ...(verification ? { verification } : {}),
                });
              } catch (err) {
                return toolErrorResult(err, 'authority_request_failed');
              }
            }),
          );
        },
      );

      server.registerTool(
        'promote_geo_citation_gap',
        {
          title: 'Promote GEO Citation Gap',
          description:
            'Promotes an open GEO citation gap into site_authority_placements as a planned placement.',
          inputSchema: {
            siteId: z.number().int().positive().describe('site id'),
            gapId: z.number().int().positive().describe('citation gap id'),
          },
          annotations: makeAnnotations('Promote GEO Citation Gap', {
            readOnlyHint: false,
            destructiveHint: false,
            idempotentHint: false,
            openWorldHint: false,
          }),
        },
        async (args) => {
          const siteId = effectiveSite(args.siteId);
          return track('promote_geo_citation_gap', siteId, async () =>
            atSite(siteId, async () => {
              const { promoteCitationGapToPlacement } = await import('@/lib/geo/service');
              const result = await promoteCitationGapToPlacement(growthDb, siteId, args.gapId);
              return okJson(result);
            }),
          );
        },
      );

      server.registerTool(
        'propose_context_update',
        {
          title: 'Propose Context Update',
          description:
            'Proposes an edit to a Context Tree node by filing an approval action for human review.',
          inputSchema: proposeContextShape,
          annotations: makeAnnotations('Propose Context Update', {
            readOnlyHint: false,
            destructiveHint: false,
            idempotentHint: false,
            openWorldHint: false,
          }),
        },
        async (args) => {
          const siteId = effectiveSite(args.siteId);
          return track('propose_context_update', siteId, async () =>
            atSite(siteId, async () => okText(await proposeContextImpl(ctx, { ...args, siteId }))),
          );
        },
      );
    }
  }

  return server;
}
