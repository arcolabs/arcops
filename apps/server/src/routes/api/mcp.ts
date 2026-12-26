import { createFileRoute } from '@tanstack/react-router';
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js';
import { scopeAllows } from '@/lib/api-tokens';
import { logAudit } from '@/lib/audit';
import { TenantDB } from '@/lib/db/tenant';
import { featureAllowedForOrgId } from '@/lib/features/request-gate';
import {
  buildMcpCorsHeaders,
  buildMcpDiscoveryMetadata,
  createArcopsMcpServer,
  requestOrigin,
  type McpServerFactoryDeps,
} from '@/lib/mcp';
import { ORG_API_RATE_WINDOW_MS, rateLimitOrgApi } from '@/lib/rate-limit';
import { resolveApiKey } from '@/lib/resolve-api-key';

// External MCP endpoint for Bearer API-key clients (CLI, local agents, legacy
// integrations). Uses the shared server factory in `legacy` mode so existing
// tool names (`mika_memory_rules`, `list_sites`, etc.) stay intact alongside
// the upgraded curated tool set and annotations. OAuth 2.1 store connectors use
// `/api/mcp/connector`.

type McpHandlerDeps = {
  resolveApiKeyFn?: typeof resolveApiKey;
  forOrgFn?: typeof TenantDB.forOrg;
  featureAllowedForOrgIdFn?: typeof featureAllowedForOrgId;
  logAuditFn?: typeof logAudit;
  rateLimitOrgApiFn?: typeof rateLimitOrgApi;
} & Omit<McpServerFactoryDeps, 'forOrgFn' | 'featureAllowedForOrgIdFn' | 'logAuditFn'>;

function bearer(request: Request): string | null {
  const h = request.headers.get('authorization');
  if (!h || !/^bearer\s+/i.test(h)) return null;
  return h.replace(/^bearer\s+/i, '').trim();
}

export function createMcpHandler(deps: McpHandlerDeps = {}) {
  const resolveKey = deps.resolveApiKeyFn ?? resolveApiKey;
  const checkFeature = deps.featureAllowedForOrgIdFn ?? featureAllowedForOrgId;
  const checkRateLimit = deps.rateLimitOrgApiFn ?? rateLimitOrgApi;
  const corsHeaders = buildMcpCorsHeaders();

  return async function handleMcp(request: Request): Promise<Response> {
    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: corsHeaders });
    }

    if (request.method === 'GET' || request.method === 'HEAD') {
      const origin = requestOrigin(request);
      const body = buildMcpDiscoveryMetadata(origin, 'legacy');
      const headers = {
        ...corsHeaders,
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'public, max-age=300',
      };
      return request.method === 'HEAD'
        ? new Response(null, { status: 200, headers })
        : Response.json(body, { status: 200, headers });
    }

    if (request.method !== 'POST') {
      return Response.json(
        { jsonrpc: '2.0', error: { code: -32000, message: 'Method not allowed' }, id: null },
        {
          status: 405,
          headers: {
            ...corsHeaders,
            Allow: 'GET, HEAD, POST, OPTIONS',
            'Content-Type': 'application/json; charset=utf-8',
          },
        },
      );
    }

    const tok = bearer(request);
    const ctxAuth = tok ? await resolveKey(tok) : null;
    if (!ctxAuth) {
      return Response.json(
        { jsonrpc: '2.0', error: { code: -32001, message: 'Unauthorized' }, id: null },
        {
          status: 401,
          headers: {
            ...corsHeaders,
            'Content-Type': 'application/json; charset=utf-8',
            'Cache-Control': 'no-store',
          },
        },
      );
    }
    if (!scopeAllows(ctxAuth.scope, 'read')) {
      return Response.json(
        { jsonrpc: '2.0', error: { code: -32002, message: 'Insufficient scope' }, id: null },
        {
          status: 403,
          headers: {
            ...corsHeaders,
            'Content-Type': 'application/json; charset=utf-8',
            'Cache-Control': 'no-store',
          },
        },
      );
    }

    const rateLimit = checkRateLimit(ctxAuth.orgId);
    if (rateLimit && !rateLimit.allowed) {
      return Response.json(
        {
          jsonrpc: '2.0',
          error: {
            code: -32029,
            message: 'Per-org API rate limit exceeded.',
            data: {
              limit: rateLimit.limit,
              windowMs: ORG_API_RATE_WINDOW_MS,
              remaining: rateLimit.remaining,
              resetMs: rateLimit.resetMs,
            },
          },
          id: null,
        },
        {
          status: 429,
          headers: {
            ...corsHeaders,
            'Content-Type': 'application/json; charset=utf-8',
            'Retry-After': String(Math.max(1, Math.ceil(rateLimit.resetMs / 1_000))),
          },
        },
      );
    }

    const inboxEnabled = await checkFeature('unified_inbox', ctxAuth.orgId);
    const server = createArcopsMcpServer({
      mode: 'legacy',
      principal: {
        orgId: ctxAuth.orgId,
        userId: ctxAuth.userId,
        email: ctxAuth.email,
        keyId: ctxAuth.keyId,
        scope: ctxAuth.scope === 'send' ? 'send' : ctxAuth.scope === 'write' ? 'write' : 'read',
        actor: ctxAuth.source === 'ba-key' ? 'mcp:ba-key' : `mcp:${ctxAuth.email}`,
        siteConstraint: ctxAuth.siteConstraint,
        siteConstraints: ctxAuth.siteConstraints,
        source: ctxAuth.source,
      },
      inboxEnabled,
      deps,
    });

    const transport = new WebStandardStreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
    });
    // close() returns promises - settle them so a teardown rejection doesn't surface
    // as an unhandled rejection when a client disconnects mid-stream.
    request.signal?.addEventListener('abort', () => {
      void Promise.allSettled([transport.close(), server.close()]);
    });
    await server.connect(transport);
    return await transport.handleRequest(request);
  };
}

const handleMcp = createMcpHandler();

export const Route = createFileRoute('/api/mcp')({
  server: {
    handlers: {
      GET: handleMcpRequest,
      POST: handleMcpRequest,
      PUT: handleMcpRequest,
      PATCH: handleMcpRequest,
      DELETE: handleMcpRequest,
      HEAD: handleMcpRequest,
      OPTIONS: handleMcpRequest,
    },
  },
});

function handleMcpRequest({ request }: { request: Request }): Promise<Response> {
  return handleMcp(request);
}
