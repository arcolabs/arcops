import { createFileRoute } from '@tanstack/react-router';

import { allMethods } from '@/server/next-shim';
import { requestHeaders, withBaSession } from '@/lib/ba-session';
import { auth } from '@/lib/auth';
import { jsonError } from '@/lib/api-error';
import { logAudit } from '@/lib/audit';
import { OrgCreateError, OrgInputError } from '@/lib/org-admin';
import {
  createAdditionalWorkspaceForUser,
  provisionWorkspaceForUser,
  resolveWorkspaceState,
  updateWorkspaceName,
  updateWorkspacePreferences,
} from '@/lib/workspace-onboarding';
import { featureFlagsForOrg } from '@/lib/features/gate';

export const routeHandler = withBaSession(async function workspaceHandler(req: any, res: any) {
  if (req.method === 'GET') {
    const state = await resolveWorkspaceState(req.user.baUserId, req.user.activeOrganizationId);
    // The UI needs per-workspace feature entitlements (nav visibility) on the
    // same round-trip as the workspace resolution. Only the active workspace
    // carries flags; selection_required lists stay flag-free until one is
    // chosen.
    if (state.status === 'ready') {
      return res.status(200).json({
        ...state,
        flags: await featureFlagsForOrg(state.workspace.id),
      });
    }
    return res.status(200).json(state);
  }

  if (req.method === 'POST') {
    try {
      const createAdditional = req.body?.intent === 'create';
      const result = createAdditional
        ? {
            workspace: await createAdditionalWorkspaceForUser(
              {
                name: req.body?.name,
                slug: req.body?.slug ?? null,
              },
              req.user.baUserId,
            ),
            created: true,
          }
        : await provisionWorkspaceForUser(
            {
              name: req.body?.name,
              slug: req.body?.slug ?? null,
            },
            req.user.baUserId,
            req.user.activeOrganizationId,
          );
      const { workspace } = result;

      // createOrganization runs in Better Auth's server-action mode because
      // public self-service creation is disabled. That mode cannot infer the
      // caller's session, so it deliberately leaves activeOrganizationId
      // unset. Bind the newly selected workspace through Better Auth's native
      // endpoint before returning; otherwise the API reports `ready` while
      // the session still relies on exactly-one-membership inference and
      // becomes ambiguous as soon as another workspace exists.
      await auth.api.setActiveOrganization({
        headers: requestHeaders(req),
        body: { organizationId: workspace.id },
      });

      req.org = {
        orgId: workspace.id,
        siteConstraint: null,
        source: 'session',
      };
      if (result.created) {
        void logAudit({
          user: req.user,
          req,
          action: 'org.create',
          targetType: 'organization',
          targetId: workspace.id,
          metadata: {
            name: workspace.name,
            slug: workspace.slug,
            source: createAdditional ? 'account_menu' : 'self_service_onboarding',
          },
        });
      }

      return res.status(result.created ? 201 : 200).json({
        status: 'ready',
        workspace,
        workspaces: [workspace],
        created: result.created,
      });
    } catch (error: any) {
      if (error instanceof OrgInputError) {
        return jsonError(res, {
          code: 'invalid_input',
          message: error.message,
          httpStatus: 422,
          detail: { field: error.field },
        });
      }
      if (error instanceof OrgCreateError) {
        return jsonError(res, {
          code: error.code,
          message: error.message,
          httpStatus: error.httpStatus,
        });
      }
      throw error;
    }
  }

  if (req.method === 'PATCH') {
    try {
      const organizationId = req.body?.organizationId;
      if (typeof organizationId !== 'string' || !organizationId) {
        return jsonError(res, {
          code: 'invalid_input',
          message: 'organizationId is required.',
          httpStatus: 422,
          detail: { field: 'organizationId' },
        });
      }
      const hasPreferencesPatch = Boolean(
        (req.body?.settings && typeof req.body.settings === 'object') ||
        (req.body?.billing && typeof req.body.billing === 'object'),
      );

      if (hasPreferencesPatch) {
        const updated = await updateWorkspacePreferences(req.user.baUserId, organizationId, {
          ...(req.body?.name !== undefined ? { name: req.body.name } : {}),
          ...(req.body?.settings ? { settings: req.body.settings } : {}),
          ...(req.body?.billing ? { billing: req.body.billing } : {}),
        });
        if (!updated) {
          return jsonError(res, {
            code: 'workspace_admin_required',
            message: 'Workspace owner or admin access is required.',
            httpStatus: 403,
          });
        }
        req.org = {
          orgId: updated.id,
          siteConstraint: null,
          source: 'session',
        };
        void logAudit({
          user: req.user,
          req,
          action: 'org.update',
          targetType: 'organization',
          targetId: updated.id,
          metadata: {
            name: updated.name,
            slug: updated.slug,
            role: updated.role,
          },
        });
        return res.status(200).json({
          workspace: {
            id: updated.id,
            name: updated.name,
            slug: updated.slug,
            role: updated.role,
          },
          settings: updated.settings,
          billing: updated.billing,
        });
      }

      const workspace = await updateWorkspaceName(
        req.user.baUserId,
        organizationId,
        req.body?.name,
      );
      if (!workspace) {
        return jsonError(res, {
          code: 'workspace_admin_required',
          message: 'Workspace owner or admin access is required.',
          httpStatus: 403,
        });
      }

      req.org = {
        orgId: workspace.id,
        siteConstraint: null,
        source: 'session',
      };
      void logAudit({
        user: req.user,
        req,
        action: 'org.update',
        targetType: 'organization',
        targetId: workspace.id,
        metadata: {
          name: workspace.name,
          slug: workspace.slug,
          role: workspace.role,
        },
      });
      return res.status(200).json({ workspace });
    } catch (error: any) {
      if (error instanceof OrgInputError) {
        return jsonError(res, {
          code: 'invalid_input',
          message: error.message,
          httpStatus: 422,
          detail: { field: error.field },
        });
      }
      throw error;
    }
  }

  res.setHeader('Allow', 'GET, POST, PATCH');
  return jsonError(res, {
    code: 'method_not_allowed',
    message: 'Method not allowed.',
    httpStatus: 405,
  });
});

export const Route = createFileRoute('/api/auth/workspace')({
  server: { handlers: allMethods(routeHandler) },
});
