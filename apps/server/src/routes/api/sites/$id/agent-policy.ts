import { createFileRoute } from '@tanstack/react-router';
import { allMethods } from '@/server/next-shim';

import { eq } from 'drizzle-orm';

import { siteAgentPolicies } from '@/db/schema';
import { jsonError } from '@/lib/api-error';
import { db as defaultDb } from '@/lib/db';
import { siteInRequestOrg } from '@/lib/db/tenant';
import { enumValue, methodNotAllowed, parseId } from '@/lib/agent-ops/api';
import { AUTONOMY_LEVELS } from '@/lib/agent-ops/types';
import {
  hasAllowApiKeyDirectSendField,
  isApiKeyRequest,
  readInboxDecisionPolicy,
} from '@/lib/inbox-decision-policy';
import { requireCurrentOrgAdminActor, workspaceAdminRequired } from '@/lib/org-admin';
import { withAuthOrToken } from '@/lib/withAuthOrToken';
import { stageAutomationPolicySchema } from '@/lib/agent-ops/stage-automation';
import { logAudit } from '@/lib/audit';
import {
  upsertSiteAgentPolicy as defaultUpsertSiteAgentPolicy,
  validateSiteAgentPolicyPatch,
} from '@/lib/site-agent-policy';

// Permission-config self-write gate (gap survey G4/S5, issue #136): this route
// writes the `site_agent_policies` table — the autonomy/permission config the
// agent fleet is governed by. A site-scoped `write` API key must never be able
// to rewrite it (the incident-library "agent edits its own policy file"
// pattern, one layer up, in the API). Every mutation therefore requires an
// attributable human org admin, the same actor gate its siblings use
// (`source-mapping.ts` PUT, `execute.ts`, `decision.ts`). Reads stay open to
// `read`-scope keys.
export function createAgentPolicyHandler(
  deps: {
    db?: typeof defaultDb;
    siteInRequestOrgFn?: typeof siteInRequestOrg;
    requireCurrentOrgAdminActorFn?: typeof requireCurrentOrgAdminActor;
    upsertSiteAgentPolicyFn?: typeof defaultUpsertSiteAgentPolicy;
    logAuditFn?: typeof logAudit;
  } = {},
) {
  return async function handler(req: any, res: any) {
    const db = deps.db ?? defaultDb;
    const checkSiteInOrg = deps.siteInRequestOrgFn ?? siteInRequestOrg;
    const requireAdmin = deps.requireCurrentOrgAdminActorFn ?? requireCurrentOrgAdminActor;
    const upsertSiteAgentPolicy = deps.upsertSiteAgentPolicyFn ?? defaultUpsertSiteAgentPolicy;
    const auditFn = deps.logAuditFn ?? logAudit;

    const siteId = parseId(req.query.id);
    if (!siteId) return res.status(400).json({ error: 'Invalid site id' });
    if (!(await checkSiteInOrg(req, siteId)))
      return res.status(404).json({ error: 'Site not found' });

    if (req.method === 'GET') {
      const [policy] = await db
        .select()
        .from(siteAgentPolicies)
        .where(eq(siteAgentPolicies.siteId, siteId));
      return res.status(200).json({ policy: policy ?? null });
    }

    if (req.method === 'PUT' || req.method === 'PATCH') {
      const adminActor = await requireAdmin(req);
      if (!adminActor) return workspaceAdminRequired(res);

      const body = req.body ?? {};
      const touchesDirectSend = hasAllowApiKeyDirectSendField(body.rateLimitsJson);
      if (touchesDirectSend && (isApiKeyRequest(req) || adminActor.source !== 'browser')) {
        return jsonError(res, {
          code: 'human_approval_required',
          message:
            'Changing allowApiKeyDirectSend requires an authenticated human workspace admin browser session.',
          httpStatus: 403,
        });
      }
      const autonomyLevel = enumValue(body.autonomyLevel, AUTONOMY_LEVELS);
      if (body.autonomyLevel !== undefined && !autonomyLevel) {
        return res.status(400).json({ error: 'Invalid autonomyLevel' });
      }
      const stageAutomation =
        body.stageAutomationJson === undefined
          ? undefined
          : stageAutomationPolicySchema.safeParse(body.stageAutomationJson);
      if (stageAutomation && !stageAutomation.success) {
        return res.status(400).json({ error: 'Invalid stageAutomationJson' });
      }

      const policyPatch = {
        ...(autonomyLevel ? { autonomyLevel } : {}),
        ...(body.enabledWorkflowsJson !== undefined
          ? { enabledWorkflowsJson: body.enabledWorkflowsJson }
          : {}),
        ...(body.allowedActionsJson !== undefined
          ? { allowedActionsJson: body.allowedActionsJson }
          : {}),
        ...(body.manualOnlyRulesJson !== undefined
          ? { manualOnlyRulesJson: body.manualOnlyRulesJson }
          : {}),
        ...(body.riskThresholdsJson !== undefined
          ? { riskThresholdsJson: body.riskThresholdsJson }
          : {}),
        ...(body.tone !== undefined
          ? { tone: typeof body.tone === 'string' ? body.tone : null }
          : {}),
        ...(body.signature !== undefined
          ? { signature: typeof body.signature === 'string' ? body.signature : null }
          : {}),
        ...(body.escalationRulesJson !== undefined
          ? { escalationRulesJson: body.escalationRulesJson }
          : {}),
        ...(body.rateLimitsJson !== undefined ? { rateLimitsJson: body.rateLimitsJson } : {}),
        ...(stageAutomation?.success === true ? { stageAutomationJson: stageAutomation.data } : {}),
      };
      const policyValidation = validateSiteAgentPolicyPatch(policyPatch);
      if (!policyValidation.ok) {
        return res.status(400).json({ error: policyValidation.error });
      }
      const policy = await upsertSiteAgentPolicy(siteId, policyPatch);

      if (touchesDirectSend) {
        await auditFn({
          user: req.user,
          req,
          siteId,
          action: 'inbox.decision_policy_updated',
          targetType: 'site',
          targetId: String(siteId),
          metadata: { ...readInboxDecisionPolicy(policy?.rateLimitsJson ?? body.rateLimitsJson) },
        });
      }

      if (stageAutomation?.success === true) {
        void auditFn({
          req,
          action: 'seo.stage_automation_updated',
          targetType: 'site_agent_policies',
          targetId: siteId,
          siteId,
          metadata: { surfaces: stageAutomation.data.surfaces },
        });
      }

      return res.status(200).json({ policy });
    }

    return methodNotAllowed(res, ['GET', 'PUT', 'PATCH']);
  };
}

export const handler = createAgentPolicyHandler();

const routeHandler = withAuthOrToken(handler, {
  requiredScope: { GET: 'read', PUT: 'write', PATCH: 'write' },
});

export const Route = createFileRoute('/api/sites/$id/agent-policy')({
  server: { handlers: allMethods(routeHandler) },
});
