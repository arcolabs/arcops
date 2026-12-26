import { siteConstraintAllows } from '@/lib/resolve-api-key';
import { TenantError } from '@/lib/db/tenant';
import { IntegrationReadbackError } from '@/lib/integration-control-plane/readback';

export type McpTextResult = {
  content: Array<{ type: 'text'; text: string }>;
  isError?: boolean;
};

export type McpStructuredResult<T extends Record<string, unknown> = Record<string, unknown>> = {
  content: Array<{ type: 'text'; text: string }>;
  structuredContent: T;
  isError?: boolean;
};

export type McpToolAnnotations = {
  title: string;
  readOnlyHint: boolean;
  destructiveHint: boolean;
  idempotentHint?: boolean;
  openWorldHint?: boolean;
};

export class McpSiteConstraintError extends Error {
  constructor(message = 'This credential is restricted to different products.') {
    super(message);
    this.name = 'McpSiteConstraintError';
  }
}

export class McpScopeError extends Error {
  constructor(message = 'Additional write permission is required for this action.') {
    super(message);
    this.name = 'McpScopeError';
  }
}

export function okText(text: string): McpTextResult {
  return { content: [{ type: 'text', text }] };
}

export function okJson(data: unknown): McpTextResult {
  return { content: [{ type: 'text', text: JSON.stringify(data) }] };
}

export function okStructured<T extends Record<string, unknown>>(
  summaryText: string,
  structuredContent: T,
): McpStructuredResult<T> {
  return {
    content: [{ type: 'text', text: summaryText }],
    structuredContent,
  };
}

export function errorJson(
  code: string,
  message: string,
  extra?: Record<string, unknown>,
): McpTextResult {
  return {
    isError: true,
    content: [
      {
        type: 'text',
        text: JSON.stringify({
          error: {
            code,
            message,
            ...(extra ? extra : {}),
          },
        }),
      },
    ],
  };
}

export function toolErrorResult(error: unknown, fallbackCode = 'request_failed'): McpTextResult {
  if (error instanceof McpSiteConstraintError) {
    return errorJson('site_constraint_violation', error.message);
  }
  if (error instanceof McpScopeError) {
    return errorJson('insufficient_scope', error.message);
  }
  if (error instanceof TenantError) {
    return errorJson(error.code, error.message);
  }
  if (error instanceof IntegrationReadbackError) {
    return errorJson(
      error.code,
      error.message,
      error.detail ? { detail: error.detail } : undefined,
    );
  }
  if (error instanceof Error && error.message === 'API key is constrained to different site(s).') {
    return errorJson(
      'site_constraint_violation',
      'This credential is restricted to different products.',
    );
  }
  console.error(`[mcp] ${fallbackCode}`);
  return errorJson(fallbackCode, 'The requested operation could not be completed.');
}

export function makeAnnotations(
  title: string,
  opts: {
    readOnlyHint: boolean;
    destructiveHint: boolean;
    idempotentHint?: boolean;
    openWorldHint?: boolean;
  },
): McpToolAnnotations {
  if (title.length > 64) {
    throw new Error(`MCP tool title exceeds 64 chars: "${title}"`);
  }
  return {
    title,
    readOnlyHint: opts.readOnlyHint,
    destructiveHint: opts.destructiveHint,
    ...(opts.idempotentHint !== undefined ? { idempotentHint: opts.idempotentHint } : {}),
    ...(opts.openWorldHint !== undefined ? { openWorldHint: opts.openWorldHint } : {}),
  };
}

export function normalizeSiteConstraints(
  siteConstraint: number | null | undefined,
  siteConstraints: number[] | null | undefined,
): number[] | null {
  if (siteConstraints !== undefined) {
    return siteConstraints && siteConstraints.length > 0 ? siteConstraints : null;
  }
  if (siteConstraint != null) {
    return [siteConstraint];
  }
  return null;
}

export function checkSiteConstraint(constraints: number[] | null, siteId: number): boolean {
  if (!constraints || constraints.length === 0) return true;
  return siteConstraintAllows(constraints, siteId);
}

export function truncateText(input: string, maxChars: number): string {
  if (input.length <= maxChars) return input;
  return `${input.slice(0, Math.max(0, maxChars - 1))}…`;
}

export function requestOrigin(request: Request): string {
  const configured = process.env.BETTER_AUTH_URL?.trim();
  if (configured) {
    try {
      return new URL(configured).origin;
    } catch {
      // fall through to request origin
    }
  }
  const url = new URL(request.url);
  const proto =
    request.headers.get('x-forwarded-proto')?.split(',')[0]?.trim() ||
    url.protocol.replace(/:$/, '');
  const host =
    request.headers.get('x-forwarded-host')?.split(',')[0]?.trim() ||
    request.headers.get('host') ||
    url.host;
  return `${proto}://${host}`;
}

export function buildMcpCorsHeaders(): HeadersInit {
  return {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, HEAD, POST, OPTIONS',
    'Access-Control-Allow-Headers':
      'Authorization, Content-Type, Accept, MCP-Protocol-Version, Mcp-Session-Id',
    'Access-Control-Expose-Headers': 'WWW-Authenticate, Mcp-Session-Id',
  };
}

export function buildMcpDiscoveryMetadata(origin: string, mode: 'connector' | 'legacy') {
  if (mode === 'connector') {
    return {
      name: 'arcops',
      protocol: 'mcp-streamable-http',
      transport: 'streamable-http',
      auth: 'oauth2.1',
      endpoint: `${origin}/api/mcp/connector`,
      resource_metadata: `${origin}/.well-known/oauth-protected-resource/api/mcp/connector`,
      authorization_server: `${origin}/.well-known/oauth-authorization-server`,
      docs: `${origin}/docs/connector`,
    };
  }
  return {
    name: 'arcops',
    protocol: 'mcp-streamable-http',
    transport: 'streamable-http',
    auth: 'bearer-api-key',
    endpoint: `${origin}/api/mcp`,
    oauth_connector: `${origin}/api/mcp/connector`,
    docs: `${origin}/docs/connector`,
  };
}

/**
 * Guard pattern checked by tests to verify curated store-facing tool metadata
 * contains zero monetization or upsell terms (OpenAI §5.1).
 */
export const FORBIDDEN_MONETIZATION_PATTERN =
  /(\$\s*\d|\bprice\b|\bpricing\b|\bfree\b|\btrial\b|\bcredits?\b|\bsubscriptions?\b|\bupgrade\b|\bcheckout\b|\bsign[- ]?up\b|\bpaid\s+plan\b)/i;
