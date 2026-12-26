import { createFileRoute } from '@tanstack/react-router';
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js';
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
import {
  buildWwwAuthenticateHeader,
  MCP_CONNECTOR_PATH,
  resolveMcpOAuthToken,
  type McpOAuthResolution,
} from '@/lib/mcp-oauth';
import { ORG_API_RATE_WINDOW_MS, rateLimitOrgApi } from '@/lib/rate-limit';

// OAuth 2.1-only Remote MCP Connector endpoint for first-party AI plugin stores
// (Claude, OpenAI ChatGPT/Codex, Google Antigravity, Cursor). Never accepts
// legacy `ts_` or org API keys — use `/api/mcp` for static Bearer keys.

export type McpConnectorDeps = {
  resolveOAuthTokenFn?: (
    request: Request,
    opts?: { requiredScopes?: readonly string[]; expectedResource?: string },
  ) => Promise<McpOAuthResolution>;
  forOrgFn?: typeof TenantDB.forOrg;
  featureAllowedForOrgIdFn?: typeof featureAllowedForOrgId;
  logAuditFn?: typeof logAudit;
  rateLimitOrgApiFn?: typeof rateLimitOrgApi;
} & Omit<McpServerFactoryDeps, 'forOrgFn' | 'featureAllowedForOrgIdFn' | 'logAuditFn'>;

export function createMcpConnectorHandler(deps: McpConnectorDeps = {}) {
  const resolveOAuth = deps.resolveOAuthTokenFn ?? resolveMcpOAuthToken;
  const checkFeature = deps.featureAllowedForOrgIdFn ?? featureAllowedForOrgId;
  const checkRateLimit = deps.rateLimitOrgApiFn ?? rateLimitOrgApi;
  const corsHeaders = buildMcpCorsHeaders();

  return async function handleMcpConnector(request: Request): Promise<Response> {
    const origin = requestOrigin(request);

    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: corsHeaders });
    }

    if (request.method === 'GET' || request.method === 'HEAD') {
      const body = buildMcpDiscoveryMetadata(origin, 'connector');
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

    const resolution = await resolveOAuth(request, {
      requiredScopes: ['arcops:read'],
      expectedResource: `${origin}${MCP_CONNECTOR_PATH}`,
    });

    if (!resolution.ok) {
      const wwwAuth =
        resolution.wwwAuthenticate ||
        buildWwwAuthenticateHeader(origin, {
          resourcePath: MCP_CONNECTOR_PATH,
          error: resolution.error,
          errorDescription: resolution.errorDescription,
        });
      return Response.json(
        {
          error: resolution.error,
          error_description: resolution.errorDescription,
        },
        {
          status: resolution.status,
          headers: {
            ...corsHeaders,
            'WWW-Authenticate': wwwAuth,
            'Content-Type': 'application/json; charset=utf-8',
            'Cache-Control': 'no-store',
          },
        },
      );
    }

    const rateLimit = checkRateLimit(resolution.orgId);
    if (rateLimit && !rateLimit.allowed) {
      return Response.json(
        {
          jsonrpc: '2.0',
          error: {
            code: -32029,
            message: 'Workspace API rate limit exceeded.',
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

    const inboxEnabled = await checkFeature('unified_inbox', resolution.orgId);
    const server = createArcopsMcpServer({
      mode: 'connector',
      principal: {
        orgId: resolution.orgId,
        userId: resolution.legacyUserId,
        baUserId: resolution.baUserId,
        orgRole: resolution.orgRole ?? null,
        email: resolution.email,
        keyId: resolution.tokenId,
        // OAuth connector never grants `send` scope.
        scope: resolution.scope === 'write' ? 'write' : 'read',
        oauthScopes: resolution.scopes,
        actor: `mcp:oauth:${resolution.clientId}`,
        siteConstraint: null,
        siteConstraints: null,
        source: 'oauth',
      },
      inboxEnabled,
      deps,
    });

    const transport = new WebStandardStreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
    });
    request.signal?.addEventListener('abort', () => {
      void Promise.allSettled([transport.close(), server.close()]);
    });
    await server.connect(transport);
    return await transport.handleRequest(request);
  };
}

const handleMcpConnector = createMcpConnectorHandler();

export const Route = createFileRoute('/api/mcp/connector')({
  server: {
    handlers: {
      GET: handleConnectorRequest,
      POST: handleConnectorRequest,
      PUT: handleConnectorRequest,
      PATCH: handleConnectorRequest,
      DELETE: handleConnectorRequest,
      HEAD: handleConnectorRequest,
      OPTIONS: handleConnectorRequest,
    },
  },
});

function handleConnectorRequest({ request }: { request: Request }): Promise<Response> {
  return handleMcpConnector(request);
}
