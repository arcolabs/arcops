// src/lib/org-admin.ts
//
// KEH-197 - org list/create administration for the CLI.
//
// The better-auth organization plugin's list + create endpoints are session-
// cookie authed (orgSessionMiddleware + requireHeaders on /organization/list,
// /organization/create), so the CLI's Bearer ts_/BA-api-key token cannot reach
// them (the KEH-188 wall - verified by GLM-AP: route tree has no /api/org*,
// /api/auth/me is withAuth and returns no orgs). These helpers wrap the same
// operations behind `withAuthOrToken` on src/routes/api/orgs/*, so the CLI can
// list/create orgs with its existing token.
//
// CREATE REUSE (the invite-admin lesson, KEH-179): createOrg calls the plugin's
// own `auth.api.createOrganization` in system-action mode (body.userId, no
// session) - the same server-only path src/routes/api/auth/api-keys/index.ts
// uses for `auth.api.createApiKey`. We never rewrite the creation logic: the
// plugin's adapter writes the organization row + the owner member row through
// its own schema, id generator (crypto.randomUUID), and configured hooks. No
// organizationHooks are mounted in src/lib/auth.ts (verified), so there is no
// interaction with INV-1's separate direct-write provisioning path
// (provisionOrgForInvitation, KEH-178) - the two org-birth paths are
// independent and the boundary's "plugin org-create callback x INV-1 supply
// callback" stop-condition does not trigger.
//
// AUTHZ (mirror site-move's `move_requires_human_admin`, spec §8.3.3-①): the
// actor must be an IDENTIFIED HUMAN - a browser/CF-Access session or a ts_
// token bridged to a Better Auth user via the M3 legacy_user_map. Org-scoped
// BA api-keys carry no individual identity (userId null, verified in
// resolveApiKey + the api-key schema), so they cannot resolve a BA user to list
// orgs for OR attribute a created org to a creator, and are refused (403) on
// every org-admin route - the same fail-closed shape as invite-admin option C
// (CEO 2026-07-19) and site-move (KEH-161).

import { eq, and, inArray, desc } from 'drizzle-orm';
import { systemDb } from '@/lib/db/tenant';
import { auth, legacyUserMapToBa, resolveBaUserOrgMembership } from '@/lib/auth';
import { organization, member } from '@/db/schema';
import { jsonError } from '@/lib/api-error';
import { isReservedAdminOrgSlug } from '@/lib/auth-policy';
import { isInviteAdmin } from '@/lib/invite-provisioning';

// ── Input validation ────────────────────────────────────────────────────────

export class OrgInputError extends Error {
  readonly field: string;
  constructor(field: string, message: string) {
    super(message);
    this.name = 'OrgInputError';
    this.field = field;
  }
}

// createOrganization failed at the plugin layer for a mapped reason (slug
// already exists, user-not-found, etc.). The route translates `code` into the
// matching HTTP status + envelope.
export class OrgCreateError extends Error {
  readonly code: string;
  readonly httpStatus: number;
  constructor(code: string, message: string, httpStatus: number) {
    super(message);
    this.name = 'OrgCreateError';
    this.code = code;
    this.httpStatus = httpStatus;
  }
}

// slug: lowercase letters, digits, single hyphens between, 1..60 chars. Mirrors
// the shape slugifyOrgName produces for INV-1-provisioned orgs.
const SLUG_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const NAME_MAX = 100;
const SLUG_MAX = 60;

export function normalizeName(raw: unknown): string {
  if (typeof raw !== 'string') throw new OrgInputError('name', 'name is required');
  const n = raw.trim();
  if (n.length === 0) throw new OrgInputError('name', 'name is required');
  if (n.length > NAME_MAX) throw new OrgInputError('name', `name must be <= ${NAME_MAX} chars`);
  return n;
}

// Derive a slug from the name when the caller omits one (lowercase, collapse
// non-alnum runs to single hyphens, trim edges). Same transform slugifyOrgName
// applies, so a CLI `org:create --name "My Org"` births slug `my-org`.
function deriveSlug(name: string): string {
  const d = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  if (!d) {
    throw new OrgInputError(
      'slug',
      'slug could not be derived from name; provide an explicit slug',
    );
  }
  return d.length > SLUG_MAX ? d.slice(0, SLUG_MAX).replace(/-+$/, '') : d;
}

export function normalizeSlug(raw: unknown, name: string): string {
  if (typeof raw === 'string' && raw.trim() !== '') {
    const s = raw.trim().toLowerCase();
    if (!SLUG_RE.test(s)) {
      throw new OrgInputError(
        'slug',
        'slug must be lowercase letters, digits, and single hyphens between (e.g. my-org)',
      );
    }
    if (s.length > SLUG_MAX) throw new OrgInputError('slug', `slug must be <= ${SLUG_MAX} chars`);
    return s;
  }
  return deriveSlug(name);
}

// ── Authz: resolve the actor to an identified human BA user ─────────────────

export type OrgAdminSource = 'ts-token' | 'browser';

export interface OrgAdminActor {
  // BA user id for creator/audit attribution. Browser sessions use their
  // canonical BA identity; legacy actors retain the M3 bridge when present.
  // The BA-key path (no individual user) is rejected outright.
  baUserId: string;
  actor: string; // stable audit string
  source: OrgAdminSource;
}

// Resolve the request actor to an identified human BA user, or null (caller ->
// 403, `org_admin_required`). Mirrors requireInviteAdminActor's shape minus the
// invite-admin membership check - org-admin lists ALL the caller's owner/admin
// orgs and creates a fresh org; there is no single "admin org" to be a member
// of (unlike invite-admin's INVITE_ADMIN_ORG_SLUG).
//   ts_-token  -> legacy user -> BA user (legacy_user_map)
//   browser    -> canonical BA user id, with the legacy bridge retained when
//                 present so existing audit actor strings remain stable
//   BA api-key -> null, always (move_requires_human_admin pattern: the key
//                 carries no attributable user, so no BA user to list/create
//                 for; fail closed).
export async function requireOrgAdminActor(req: any): Promise<OrgAdminActor | null> {
  const apiKey = req?.apiKey;
  if (apiKey?.source === 'ba-key') return null; // human-only, like site-move
  const legacyUserId = req?.user?.userId;
  const source: OrgAdminSource = apiKey?.source === 'ts-token' ? 'ts-token' : 'browser';
  if (typeof legacyUserId === 'number') {
    const baUserId = await legacyUserMapToBa(legacyUserId);
    if (baUserId) {
      return { baUserId, actor: `${source}:user:${legacyUserId}`, source };
    }
  }
  const baUserId = req?.user?.baUserId;
  if (source === 'browser' && typeof baUserId === 'string' && baUserId) {
    return { baUserId, actor: `browser:ba-user:${baUserId}`, source };
  }
  return null;
}

export interface CurrentOrgAdminActor extends OrgAdminActor {
  orgId: string;
  role: 'owner' | 'admin';
}

export interface CurrentOrgAdminKeyActor {
  baUserId: string;
  actor: string;
  source: OrgAdminSource | 'ba-key';
  orgId: string;
  role: 'owner' | 'admin';
}

// Resolve an identified human and prove owner/admin membership in the exact
// organization already pinned by the auth layer. Org-scoped BA API keys are
// intentionally rejected: they carry an org but no attributable human whose
// current membership can authorize credential or destructive operations.
export async function requireCurrentOrgAdminActor(req: any): Promise<CurrentOrgAdminActor | null> {
  const actor = await requireOrgAdminActor(req);
  const orgId = req?.org?.orgId;
  if (!actor || typeof orgId !== 'string' || !orgId) return null;
  const membership = await resolveBaUserOrgMembership(actor.baUserId, orgId);
  if (!membership || (membership.role !== 'owner' && membership.role !== 'admin')) {
    return null;
  }
  return {
    ...actor,
    orgId,
    role: membership.role,
  };
}

// Authorize org-scoped webhook-endpoint mutations for either:
// 1. An identified human org owner/admin (browser session or legacy ts_ token), OR
// 2. An unrestricted write/send BA API key whose server-recorded createdByUserId
//    still holds live owner/admin membership in the exact pinned organization.
// Strictly denies: read-only/agent_runtime keys, site-constrained keys, unattributed
// keys (missing createdByUserId), keys whose creator is a plain member or removed
// from the org, and non-admin browser sessions.
export async function requireCurrentOrgAdminOrAdminApiKeyActor(
  req: any,
  deps?: { resolveMembership?: typeof resolveBaUserOrgMembership },
): Promise<CurrentOrgAdminKeyActor | null> {
  const human = await requireCurrentOrgAdminActor(req);
  if (human) return human;

  const apiKey = req?.apiKey;
  const org = req?.org;
  const orgId = org?.orgId;
  if (!apiKey || apiKey.source !== 'ba-key' || typeof orgId !== 'string' || !orgId) {
    return null;
  }
  if (apiKey.scope !== 'write' && apiKey.scope !== 'send') {
    return null;
  }
  const hasSiteConstraint =
    org?.siteConstraint != null ||
    (Array.isArray(org?.siteConstraints) && org.siteConstraints.length > 0);
  if (hasSiteConstraint) {
    return null;
  }
  const createdByUserId =
    typeof apiKey.createdByUserId === 'string' ? apiKey.createdByUserId.trim() : '';
  if (!createdByUserId) {
    return null;
  }
  const resolveMembership = deps?.resolveMembership ?? resolveBaUserOrgMembership;
  const membership = await resolveMembership(createdByUserId, orgId);
  if (!membership || (membership.role !== 'owner' && membership.role !== 'admin')) {
    return null;
  }
  return {
    baUserId: createdByUserId,
    actor: `ba-key:${apiKey.id ?? 'unknown'}:creator:${createdByUserId}`,
    source: 'ba-key',
    orgId,
    role: membership.role,
  };
}

export function workspaceAdminRequired(res: any) {
  return jsonError(res, {
    code: 'workspace_admin_required',
    message: 'Workspace owner or admin access is required.',
    httpStatus: 403,
  });
}

// Platform-level settings are not owned by whichever workspace happens to be
// active. Delegate to isInviteAdmin's fail-closed platform admin resolution
// (explicit BA user IDs, immutable org UUID, self-hosted persisted lock, or
// explicit INVITE_ADMIN_ORG_SLUG).
export async function requirePlatformAdminActor(req: any): Promise<OrgAdminActor | null> {
  const actor = await requireOrgAdminActor(req);
  if (!actor || !(await isInviteAdmin({ id: actor.baUserId }))) return null;
  return actor;
}

export function platformAdminRequired(res: any) {
  return jsonError(res, {
    code: 'platform_admin_required',
    message: 'Platform administrator access is required.',
    httpStatus: 403,
  });
}

// ── List ────────────────────────────────────────────────────────────────────

export interface OrgView {
  id: string;
  name: string;
  slug: string;
  role: string; // the caller's role in this org ('owner' | 'admin')
  createdAt: string; // ISO 8601
}

// List orgs where the BA user is an owner/admin member. Cross-tenant safe by
// construction: the inner JOIN on member.user_id restricts to the caller's own
// orgs - a non-member's org is never returned (the "跨租户不可见他人 org"
// acceptance). Plain-'member' orgs are excluded (the caller can administer only
// orgs they own/admin, matching site-move's authority model).
export async function listAdminOrgs(baUserId: string): Promise<OrgView[]> {
  const rows = await systemDb
    .select({
      id: organization.id,
      name: organization.name,
      slug: organization.slug,
      role: member.role,
      createdAt: organization.createdAt,
    })
    .from(organization)
    .innerJoin(member, eq(member.organizationId, organization.id))
    .where(and(eq(member.userId, baUserId), inArray(member.role, ['owner', 'admin'])))
    .orderBy(desc(organization.createdAt));
  return rows.map((r) => ({
    id: r.id,
    name: r.name,
    slug: r.slug,
    role: r.role,
    createdAt: r.createdAt instanceof Date ? r.createdAt.toISOString() : String(r.createdAt),
  }));
}

// ── Create ──────────────────────────────────────────────────────────────────

export interface CreateOrgInput {
  name: string;
  slug?: string | null;
}

export interface CreatedOrg {
  id: string;
  name: string;
  slug: string;
  role: string; // 'owner' - the creator's role
  createdAt: string; // ISO 8601
}

export interface CreateOrgDeps {
  createOrganization?: (args: {
    body: { name: string; slug: string; userId: string };
  }) => Promise<any>;
  env?: Record<string, string | undefined>;
}

// Reuse the plugin's createOrganization in system-action mode (body.userId, no
// session). The plugin adapter writes organization + member (creatorRole
// 'owner') through its own schema + id generator; we never rewrite that logic.
// `creatorBaUserId` becomes the org's owner. Throws OrgInputError on bad
// name/slug, OrgCreateError on reserved admin slug (403 reserved_slug) or a
// mapped plugin failure (slug collision -> 409 org_already_exists;
// user-not-found -> 403 creator_not_found).
export async function createOrg(
  input: CreateOrgInput,
  creatorBaUserId: string,
  deps: CreateOrgDeps = {},
): Promise<CreatedOrg> {
  const name = normalizeName(input.name);
  const slug = normalizeSlug(input.slug, name);
  const env = deps.env ?? process.env;

  if (isReservedAdminOrgSlug(slug, env)) {
    throw new OrgCreateError(
      'reserved_slug',
      'That organization slug is reserved for platform administration.',
      403,
    );
  }

  const createOrganization =
    deps.createOrganization ?? ((args) => auth.api.createOrganization(args));

  let result: any;
  try {
    result = await createOrganization({
      body: { name, slug, userId: creatorBaUserId },
    });
  } catch (err: any) {
    // The plugin throws better-call APIError (statusCode + body.code).
    const code = err?.body?.code ?? err?.code;
    const status = typeof err?.statusCode === 'number' ? err.statusCode : undefined;
    if (code === 'ORGANIZATION_ALREADY_EXISTS' || code === 'ORGANIZATION_SLUG_ALREADY_TAKEN') {
      throw new OrgCreateError(
        'org_already_exists',
        'An organization with that slug already exists.',
        409,
      );
    }
    if (status === 401 || code === 'FAILED_TO_GET_USER_INFO') {
      // The BA user id resolved by legacy_user_map has no user row - a data
      // integrity gap, not a client input error. Surface as a 403 so the caller
      // sees a stable code rather than a bare 500.
      throw new OrgCreateError(
        'creator_not_found',
        'Authenticated user has no Better Auth user record to attribute the org to.',
        403,
      );
    }
    // Validation errors (BAD_REQUEST) the plugin raised despite our pre-checks.
    if (status === 400) {
      throw new OrgCreateError(
        'invalid_input',
        err?.body?.message ?? 'Invalid organization input.',
        422,
      );
    }
    throw err; // unexpected -> 500
  }

  const createdAtRaw = result?.createdAt;
  return {
    id: result.id,
    name: result.name,
    slug: result.slug,
    role: result.members?.[0]?.role ?? 'owner',
    createdAt: createdAtRaw instanceof Date ? createdAtRaw.toISOString() : String(createdAtRaw),
  };
}
