import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { mikaTaskStatusToA2aState } from '@/lib/task-key';

const ROOT = join(import.meta.dir, '..');

function routeSource(relativePath: string): string {
  return readFileSync(join(ROOT, 'routes', 'api', relativePath), 'utf8');
}

describe('campaign and funnel API-key scope contract', () => {
  test('collection mutations require write scope', () => {
    expect(routeSource('sites/$id/campaigns/index.ts')).toContain(
      "requiredScope: { GET: 'read', POST: 'write' }",
    );
    expect(routeSource('sites/$id/funnels/index.ts')).toContain(
      "requiredScope: { GET: 'read', POST: 'write' }",
    );
  });

  test('item mutations require write scope', () => {
    expect(routeSource('sites/$id/campaigns/$campaignId.ts')).toContain(
      "requiredScope: { GET: 'read', PUT: 'write', DELETE: 'write' }",
    );
    expect(routeSource('sites/$id/funnels/$funnelId.ts')).toContain(
      "requiredScope: { GET: 'read', PUT: 'write', DELETE: 'write' }",
    );
  });
});

describe('agent action approval boundary', () => {
  test('approve and reject require a browser workspace admin, not an API key', () => {
    for (const route of ['actions/$id/approve.ts', 'actions/$id/reject.ts']) {
      const source = routeSource(route);
      expect(source).toContain('withAuth(');
      expect(source).toContain('requireCurrentOrgAdminActor');
      expect(source).not.toContain('withAuthOrToken');
    }
  });
});

describe('agent policy self-write boundary (S5 / issue #136)', () => {
  // /api/sites/$id/agent-policy writes the permission table itself, so it
  // keeps the API-key plumbing for reads but refuses machine actors on every
  // mutation. The cross-tenant suite proves the refusal at runtime
  // (HUMAN_ADMIN_ROUTE_METHODS); this pins the shape so a refactor cannot
  // silently drop the gate.
  test('PUT/PATCH require an attributable human org admin', () => {
    const source = routeSource('sites/$id/agent-policy.ts');
    expect(source).toContain('requireCurrentOrgAdminActor');
    expect(source).toContain('workspaceAdminRequired');
    const flat = source.replace(/\s+/g, ' ');
    expect(flat).toContain("req.method === 'PUT' || req.method === 'PATCH'");
    // The gate must precede the mutation, not merely exist in the file.
    const mutationIdx = flat.indexOf('upsertSiteAgentPolicy(siteId');
    expect(mutationIdx).toBeGreaterThan(0);
    expect(flat.indexOf('workspaceAdminRequired')).toBeLessThan(mutationIdx);
  });

  test('is declared human-admin in the cross-tenant manifest', () => {
    const manifest = readFileSync(join(ROOT, 'tests', 'cross-tenant-resource-manifest.ts'), 'utf8');
    expect(manifest).toContain("'/api/sites/$id/agent-policy': ['PUT', 'PATCH']");
  });
});

describe('site repair authorization boundary', () => {
  test('repair and Stripe reclassification require a browser workspace admin', () => {
    for (const route of ['sites/$id/attribution-repair.ts', 'sites/$id/stripe-reclassify.ts']) {
      const source = routeSource(route);
      expect(source).toContain('withAuth(');
      expect(source).toContain('requireCurrentOrgAdminActor');
      expect(source).toContain('workspaceAdminRequired');
      expect(source).not.toContain('withAuthOrToken');
    }
  });
});

describe('agent action execution target boundary', () => {
  test('email tools execute against action-owned parents, never payload ids', () => {
    const tools = readFileSync(join(ROOT, 'lib', 'agent-ops', 'tools.ts'), 'utf8');
    // oxfmt owns line layout; compare with whitespace collapsed so the
    // assertion pins the call arguments, not their wrapping.
    const flat = tools.replace(/\s+/g, ' ');
    expect(flat).toContain('closeThread(context.siteId, context.inboxThreadId)');
    expect(flat).toContain('sendReply(context.siteId, context.inboxThreadId,');
    expect(tools).not.toContain(
      "const siteId = typeof p.siteId === 'number' ? p.siteId : context.siteId",
    );
  });
});

describe('Stripe site identity boundary', () => {
  test('refund-to-charge joins include site identity after Stripe IDs became site-scoped', () => {
    const source = routeSource('sites/$id/inbox/threads/$threadId/context.ts');
    expect(source).toContain('eq(stripeCharges.siteId, stripeRefunds.siteId)');
    expect(source).toContain('eq(stripeCharges.stripeChargeId, stripeRefunds.stripeChargeId)');
    expect(source).toContain('eq(stripeRefunds.siteId, Number(id))');
  });
});

describe('Mika A2A + MCP supervisor bridge contract', () => {
  test('maps Mika task statuses to standard A2A task states', () => {
    expect(mikaTaskStatusToA2aState('todo')).toBe('submitted');
    expect(mikaTaskStatusToA2aState('in_progress')).toBe('working');
    expect(mikaTaskStatusToA2aState('needs_review')).toBe('input-required');
    expect(mikaTaskStatusToA2aState('done')).toBe('completed');
    expect(mikaTaskStatusToA2aState('canceled')).toBe('canceled');
  });

  test('learned-rules routes accept write-scoped API keys while keeping browser mutations admin-gated', () => {
    for (const rel of ['sites/$id/learned-rules.ts', 'sites/$id/learned-rules/$ruleUid.ts']) {
      const flat = routeSource(rel).replace(/\s+/g, ' ');
      expect(flat).toContain('defineSiteRoute(');
      expect(flat).not.toContain("wrapper: 'auth'");
      expect(flat).toContain('requireCurrentOrgAdminActor');
      expect(flat).toContain('workspaceAdminRequired');
    }
  });

  test('social route enforces human-admin on X OAuth bindings and send scope on API-key publish_post', () => {
    const flat = routeSource('sites/$id/social.ts').replace(/\s+/g, ' ');
    expect(flat).toContain('defineSiteRoute(');
    expect(flat).not.toContain("wrapper: 'auth'");
    expect(flat).toContain('HUMAN_ADMIN_ONLY_SOCIAL_ACTIONS');
    expect(flat).toContain("scopeAllows(req.apiKey.scope, 'send')");
  });

  test('MCP registers write tools behind write scope and read tools without write scope', () => {
    const legacyRoute = routeSource('mcp.ts').replace(/\s+/g, ' ');
    const connectorRoute = routeSource('mcp/connector.ts').replace(/\s+/g, ' ');
    expect(legacyRoute).toContain('createArcopsMcpServer(');
    expect(connectorRoute).toContain('createArcopsMcpServer(');

    const factoryFlat = readFileSync(join(ROOT, 'lib/mcp/server-factory.ts'), 'utf8').replace(
      /\s+/g,
      ' ',
    );
    expect(factoryFlat).toContain("'mika_memory_rules'");
    expect(factoryFlat).toContain("'site_memory_rules'");
    expect(factoryFlat).toContain("'draft_support_reply'");
    expect(factoryFlat).toContain("'propose_context_update'");
    expect(factoryFlat.indexOf('if (canWrite)')).toBeLessThan(
      factoryFlat.indexOf("'draft_support_reply'"),
    );
    expect(factoryFlat.lastIndexOf('if (canWrite)')).toBeLessThan(
      factoryFlat.indexOf("'propose_context_update'"),
    );
  });
});
