import { createFileRoute } from '@tanstack/react-router';
import { allMethods } from '@/server/next-shim';

import { withAuthOrToken } from '@/lib/withAuthOrToken';
import { withTenant } from '@/lib/db/tenant';
import { jsonError } from '@/lib/api-error';
import { logAudit } from '@/lib/audit';
import { requireOrgAdminActor } from '@/lib/org-admin';

// KEH-161 / spec §8.3.3-① — the public "move a site to another org" verb.
//
// This is the runbook primitive for real tenant splits (and later, customer
// support): POST { target_org: <slug-or-id> } re-homes the site and its
// site-level integrations to another organization. Site-owned state follows
// the Site; Workspace-owned provider grants must be detached first.
// outbound_events history stays attributed to the org that emitted it.
//
// Authority model (fail-closed, both sides checked):
//   * The caller must be an IDENTIFIED HUMAN — a browser/CF-Access session or
//     a ts_ token bridged to a Better Auth user via the M3 legacy_user_map.
//     New browser users use their canonical Better Auth identity directly.
//     Org-scoped BA api-keys carry no individual identity (userId null), so
//     they cannot prove admin membership in BOTH orgs and are refused (403).
//   * Source side: the site must live in the caller's org (cross-org -> 404,
//     existence not leaked) and the caller must be owner/admin of that org.
//   * Target side: the caller must be owner/admin of the target org; "no such
//     org" and "not a member" collapse to one 403 so org existence is not
//     leaked either.
//   * The UPDATE itself is guarded by `AND org_id = <source>` — a concurrent
//     move loses with a 409, never a silent double-move.

export async function moveSiteHandler(req: any, res: any) {
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    return res.status(405).json({ error: 'Method not allowed' });
  }

  return withTenant(req, res, async (tdb) => {
    const siteId = Number(req.query?.id ?? req.params?.id);
    if (!Number.isInteger(siteId) || siteId <= 0) {
      return jsonError(res, {
        code: 'invalid_site_id',
        message: 'Site id must be a positive integer.',
        httpStatus: 422,
      });
    }

    const target = req.body?.target_org;
    if (typeof target !== 'string' || target.trim() === '') {
      return jsonError(res, {
        code: 'target_org_required',
        message: 'target_org (organization slug or id) is required.',
        httpStatus: 422,
      });
    }

    if (req.apiKey?.source === 'ba-key' || req.org?.source === 'ba-key') {
      return jsonError(res, {
        code: 'move_requires_human_admin',
        message:
          'Site moves require an identified human admin (browser session or ts_ token), not an org-scoped API key.',
        httpStatus: 403,
      });
    }
    const actor = await requireOrgAdminActor(req);
    if (!actor) {
      return jsonError(res, {
        code: 'identity_not_mapped',
        message: 'Authenticated user has no Better Auth identity mapping (M3 bridge missing).',
        httpStatus: 403,
      });
    }
    const { baUserId } = actor;

    // Source side: membership of the site (404 cross-org), then admin role.
    await tdb.assertSiteInOrg(siteId);
    await tdb.assertOrgAdmin(baUserId);

    const targetOrg = await tdb.adminOrgTarget(baUserId, target.trim());
    if (!targetOrg) {
      return jsonError(res, {
        code: 'target_org_admin_required',
        message: 'No owner/admin membership in the target organization (or it does not exist).',
        httpStatus: 403,
      });
    }
    if (targetOrg.id === tdb.orgId) {
      return jsonError(res, {
        code: 'already_in_org',
        message: 'Site is already in that organization.',
        httpStatus: 422,
      });
    }

    // Count BEFORE the write: it reads source-org keys only, so the move
    // cannot change it — and any failure here (e.g. schema drift) surfaces
    // before anything commits, never as a 5xx on an already-committed move
    // whose retry then 404s (gate 轮2 root complaint). After the move only
    // logAudit remains, and logAudit swallows its own errors by design.
    const retiredKeys = await tdb.countSiteConstrainedKeys(siteId);
    const {
      site,
      integrationsMoved,
      agentRowsMoved,
      agentActionsCanceled,
      emailChannelsDetached,
      siteSourceMappingsMoved,
      providerRowsMoved,
      providerOAuthSessionsCanceled,
    } = await tdb.moveSiteToOrg(siteId, targetOrg.id);

    void logAudit({
      req,
      siteId,
      action: 'site.moved',
      targetType: 'site',
      targetId: siteId,
      metadata: {
        domain: site.domain,
        from_org: tdb.orgId,
        to_org: targetOrg.id,
        to_org_slug: targetOrg.slug,
        site_integrations_moved: integrationsMoved,
        agent_rows_moved: agentRowsMoved,
        agent_actions_canceled: agentActionsCanceled,
        email_channels_detached: emailChannelsDetached,
        site_source_mappings_moved: siteSourceMappingsMoved,
        provider_rows_moved: providerRowsMoved,
        provider_oauth_sessions_canceled: providerOAuthSessionsCanceled,
        retired_site_keys: retiredKeys,
      },
    });

    return res.status(200).json({
      site: { id: site.id, domain: site.domain, name: site.name, org_id: site.org_id },
      move: {
        from_org: tdb.orgId,
        to_org: targetOrg.id,
        to_org_slug: targetOrg.slug,
        site_integrations_moved: integrationsMoved,
        agent_rows_moved: agentRowsMoved,
        agent_actions_canceled: agentActionsCanceled,
        email_channels_detached: emailChannelsDetached,
        site_source_mappings_moved: siteSourceMappingsMoved,
        provider_rows_moved: providerRowsMoved,
        provider_oauth_sessions_canceled: providerOAuthSessionsCanceled,
        // Source-org BA keys constrained to this site are inert after the
        // move (org mismatch fails closed). Re-issue them under the target
        // org; this count is how many.
        retired_site_keys: retiredKeys,
      },
    });
  });
}

const handler = withAuthOrToken(moveSiteHandler, { requiredScope: { POST: 'write' } });

export const Route = createFileRoute('/api/sites/$id/move')({
  server: { handlers: allMethods(handler) },
});
