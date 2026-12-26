// src/lib/invite-admin.ts
//
// KEH-179 (INV-2) - invite-code administration for the CLI.
//
// The better-auth-invitation-only plugin exposes admin CRUD only behind BA
// `sessionMiddleware` (cookie auth), which the CLI's Bearer `ts_`/BA-api-key
// token cannot satisfy (the KEH-179 wall). These helpers implement the same
// operations against the `invitation` table directly, behind `withAuthOrToken`
// on the routes in src/routes/api/invites/*, so the CLI can administer invite
// codes with its existing token.
//
// HASH COMPATIBILITY (orchestrator hard requirement): code generation and
// hashing REUSE the plugin's own functions (`generateInviteCode`,
// `hashInviteCode`) - we never rewrite them. A code minted here must be
// redeemable by the plugin's email-path validate/signup AND the INV-1 OAuth
// shim (which hashes with the identical SHA-256 hex). The pg acceptance test
// (invite-admin.pg.test.ts) pins this end-to-end: create here -> redeem via
// plugin validate + email signup + OAuth shim. Drift between two hash impls is
// exactly what that test prevents.
//
// Authz (orchestrator spec, CEO decision 2026-07-19 = option C): the actor
// must be an owner/admin member of the INVITE_ADMIN_ORG_SLUG org, verified
// per-request via `isInviteAdmin` (demote/revoke takes effect immediately).
// Only two paths can satisfy that:
//   ts_-token  -> legacy user -> BA user (legacy_user_map) -> isInviteAdmin
//   browser    -> same as ts_ (CF Access yields a legacy users.id)
// BA api-keys are REJECTED (403, fail-closed) on every invite-admin route: the
// api-key model carries no attributable creator userId (`references:
// 'organization'` persists only a referenceId - verified in the plugin's
// createApiKey, the apikey table schema, and the ApiKey TS type), so a
// per-user owner/admin check is impossible and any org-scoped write key would
// otherwise mint/revoke invites (CWE-863, Gate round 1). If a real "manage
// invites with a BA key" consumer ever appears, the documented upgrade path is
// to stamp `metadata.creatorUserId` at issuance (the metadata column already
// exists - no migration) and resolve it here through `isInviteAdmin`; do not
// relax this gate without that attribution mechanism.

import { eq, and, isNull, isNotNull, desc } from 'drizzle-orm';
import {
  generateInviteCode,
  hashInviteCode,
  buildInviteUrl,
  computeInvitationStatus,
} from 'better-auth-invitation-only';
import { systemDb } from '@/lib/db/tenant';
import {
  requirePlatformAdminActor,
  type OrgAdminActor,
  type OrgAdminSource,
} from '@/lib/org-admin';
import { INVITE_REGISTER_PATH } from '@/lib/invite-register-path';
import { invitation } from '@/db/schema';

// Code-generation defaults mirror the plugin (better-auth-invitation-only
// 1.0.0): 16 random bytes -> 32 hex chars; 7-day expiry. Keeping these in
// sync with the plugin's defaults means a minted code is indistinguishable
// from one the plugin's own createInvitation would produce.
// NOTE: The register *path* for the display URL is NOT a code-gen param —
// it lives in the shared INVITE_REGISTER_PATH constant (KEH-189) so
// auth.ts and invite-admin.ts cannot drift.
const DEFAULT_CODE_LENGTH_BYTES = 16;
const DEFAULT_EXPIRES_SECONDS = 7 * 24 * 60 * 60;

// ── Input validation ────────────────────────────────────────────────────────

export class InviteInputError extends Error {
  readonly field: string;
  constructor(field: string, message: string) {
    super(message);
    this.name = 'InviteInputError';
    this.field = field;
  }
}

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
function normalizeEmail(raw: string): string {
  return raw.trim().toLowerCase();
}
function isValidEmail(email: string): boolean {
  return email.length <= 256 && EMAIL_RE.test(email);
}

// maxUses: the plugin allows 1..10000.
function normalizeMaxUses(raw: unknown): number {
  if (raw == null || raw === '') return 1;
  const n = typeof raw === 'number' ? raw : Number(raw);
  if (!Number.isFinite(n) || !Number.isInteger(n)) {
    throw new InviteInputError('maxUses', 'max-uses must be an integer');
  }
  if (n < 1 || n > 10000) {
    throw new InviteInputError('maxUses', 'max-uses must be between 1 and 10000');
  }
  return n;
}

// expires: "<N><d|h|m|w|s>" duration, ISO 8601, or a plain integer (seconds).
// Default 7d (the plugin default). Exported for unit tests.
export function parseExpiresDuration(
  raw: string | undefined | null,
  defaultSeconds: number = DEFAULT_EXPIRES_SECONDS,
): Date {
  if (raw == null || typeof raw !== 'string' || raw.trim() === '') {
    return new Date(Date.now() + defaultSeconds * 1000);
  }
  const s = raw.trim();
  const dur = s.match(/^(\d+)\s*(d|h|m|w|s)$/i);
  if (dur) {
    const n = Number(dur[1]);
    const mult: Record<string, number> = { d: 86400, h: 3600, m: 60, w: 604800, s: 1 };
    const secs = n * mult[dur[2].toLowerCase()];
    if (secs <= 0) throw new InviteInputError('expires', 'expires duration must be positive');
    return new Date(Date.now() + secs * 1000);
  }
  // ISO 8601 (require a date separator so a bare number is not mis-parsed).
  if (s.includes('-') && (s.includes('T') || s.includes(':'))) {
    const iso = new Date(s);
    if (Number.isNaN(iso.getTime())) {
      throw new InviteInputError('expires', 'expires is not a valid ISO 8601 date');
    }
    if (iso.getTime() <= Date.now()) {
      throw new InviteInputError('expires', 'expires must be in the future');
    }
    return iso;
  }
  const secs = Number(s);
  if (!Number.isNaN(secs) && secs > 0) {
    return new Date(Date.now() + secs * 1000);
  }
  throw new InviteInputError(
    'expires',
    'expires must be a duration (30d, 12h, 45m) or ISO 8601 date',
  );
}

// metadata: { orgName?, note? }. orgName -> org provisioning on redeem (the
// provisioning zod schema reads orgName; note is stripped on parse but kept in
// the raw metadata column for ls display). null when neither is present.
function buildMetadata(
  orgName: string | null | undefined,
  note: string | null | undefined,
): Record<string, string> | null {
  const m: Record<string, string> = {};
  if (typeof orgName === 'string' && orgName.trim() !== '') {
    const n = orgName.trim();
    if (n.length > 100) throw new InviteInputError('orgName', 'org-name must be 1..100 chars');
    m.orgName = n;
  }
  if (typeof note === 'string' && note.trim() !== '') {
    const nt = note.trim();
    if (nt.length > 500) throw new InviteInputError('note', 'note must be <= 500 chars');
    m.note = nt;
  }
  return Object.keys(m).length > 0 ? m : null;
}

// ── Authz: resolve the actor + enforce invite-admin membership ──────────────

export type InviteAdminSource = OrgAdminSource;
export type InviteAdminActor = OrgAdminActor;

// Resolve the request actor to an invite admin, or null (caller -> 403).
//   ts_-token  -> legacy user -> BA user -> platform-admin membership
//   browser    -> canonical BA user -> platform-admin membership
//   BA api-key -> null, always (option C: no attributable creator on the key,
//                 so no per-user role check is possible; fail closed).
export async function requireInviteAdminActor(req: any): Promise<InviteAdminActor | null> {
  return requirePlatformAdminActor(req);
}

// ── Create ──────────────────────────────────────────────────────────────────

export interface CreateInvitationInput {
  email: string;
  orgName?: string | null;
  maxUses?: unknown;
  expires?: string | null;
  note?: string | null;
}

export interface CreatedInvitation {
  id: string;
  code: string; // plaintext - returned ONCE, never retrievable again
  email: string;
  inviteUrl: string;
  expiresAt: string; // ISO 8601
  maxUses: number;
  metadata: Record<string, string> | null;
}

export async function createInvitation(
  input: CreateInvitationInput,
  invitedBy: string | null,
): Promise<CreatedInvitation> {
  if (typeof input.email !== 'string' || input.email.trim() === '') {
    throw new InviteInputError('email', 'email is required');
  }
  const email = normalizeEmail(input.email);
  if (!isValidEmail(email)) {
    throw new InviteInputError('email', 'email is not a valid address');
  }
  const maxUses = normalizeMaxUses(input.maxUses);
  const expiresAt = parseExpiresDuration(input.expires);
  const metadata = buildMetadata(input.orgName, input.note);

  // Reuse the plugin's code generator + hasher verbatim (hash-compat hard req).
  // The shim's OAuth consume and the plugin's validate both hash the presented
  // code with the same SHA-256 hex, so this code is redeemable on every path.
  const code = generateInviteCode(DEFAULT_CODE_LENGTH_BYTES);
  const codeHash = hashInviteCode(code);
  const id = crypto.randomUUID();
  const now = new Date();

  // Typed insert (not raw sql) so Date columns serialize correctly. Only the
  // invite-code columns are set; the org-invitation columns (organizationId,
  // role, status, inviterId) take their defaults/nulls and are excluded from
  // this surface by the code_hash IS NOT NULL filter.
  await systemDb.insert(invitation).values({
    id,
    email,
    codeHash,
    invitedBy: invitedBy,
    maxUses,
    useCount: 0,
    usedBy: null,
    usedAt: null,
    revokedAt: null,
    expiresAt,
    createdAt: now,
    metadata: metadata ? JSON.stringify(metadata) : null,
  });

  const inviteUrl = buildInviteUrl(process.env.BETTER_AUTH_URL ?? '', INVITE_REGISTER_PATH, code);

  return {
    id,
    code,
    email,
    inviteUrl,
    expiresAt: expiresAt.toISOString(),
    maxUses,
    metadata,
  };
}

// ── List / status ───────────────────────────────────────────────────────────

export type InvitationStatus = 'pending' | 'used' | 'expired' | 'revoked';

export interface InvitationView {
  id: string;
  email: string;
  maxUses: number;
  useCount: number;
  expiresAt: string;
  createdAt: string;
  revokedAt: string | null;
  usedAt: string | null;
  status: InvitationStatus;
  metadata: Record<string, unknown> | null;
  invitedBy: string | null;
}

interface InvitationRow {
  id: string;
  email: string;
  codeHash: string | null;
  invitedBy: string | null;
  maxUses: number;
  useCount: number;
  usedBy: string | null;
  usedAt: Date | null;
  revokedAt: Date | null;
  expiresAt: Date;
  createdAt: Date;
  metadata: string | null;
}

function rowToView(r: InvitationRow): InvitationView {
  const status = computeInvitationStatus({
    revokedAt: r.revokedAt,
    maxUses: r.maxUses,
    useCount: r.useCount,
    usedAt: r.usedAt,
    expiresAt: r.expiresAt,
  }) as InvitationStatus;
  let metadata: Record<string, unknown> | null = null;
  if (r.metadata) {
    try {
      metadata = JSON.parse(r.metadata);
    } catch {
      metadata = null;
    }
  }
  return {
    id: r.id,
    email: r.email,
    maxUses: r.maxUses,
    useCount: r.useCount,
    expiresAt: r.expiresAt.toISOString(),
    createdAt: r.createdAt.toISOString(),
    revokedAt: r.revokedAt ? r.revokedAt.toISOString() : null,
    usedAt: r.usedAt ? r.usedAt.toISOString() : null,
    status,
    metadata,
    invitedBy: r.invitedBy,
  };
}

// Only invite-code rows are administered here (code_hash IS NOT NULL). Org-
// invitation rows (from the organization plugin's separate flow) are excluded.
// Uses the typed query builder so timestamp columns deserialize to Date.
export async function listInvitations(filter?: { status?: string }): Promise<InvitationView[]> {
  const rows = await systemDb
    .select({
      id: invitation.id,
      email: invitation.email,
      codeHash: invitation.codeHash,
      invitedBy: invitation.invitedBy,
      maxUses: invitation.maxUses,
      useCount: invitation.useCount,
      usedBy: invitation.usedBy,
      usedAt: invitation.usedAt,
      revokedAt: invitation.revokedAt,
      expiresAt: invitation.expiresAt,
      createdAt: invitation.createdAt,
      metadata: invitation.metadata,
    })
    .from(invitation)
    .where(isNotNull(invitation.codeHash))
    .orderBy(desc(invitation.createdAt));
  const views = rows.map((r) => rowToView(r as unknown as InvitationRow));
  const status = filter?.status;
  if (status && status !== 'all') {
    return views.filter((v) => v.status === status);
  }
  return views;
}

// ── Revoke ──────────────────────────────────────────────────────────────────

export interface RevokeResult {
  revokedAt: string;
  alreadyRevoked: boolean;
}

// Idempotent: returns the revokedAt timestamp whether the code was just revoked
// or was already revoked. Returns null when the id is not an invite-code row
// (caller -> 404).
export async function revokeInvitation(id: string): Promise<RevokeResult | null> {
  const existing = await systemDb
    .select({ id: invitation.id, revokedAt: invitation.revokedAt })
    .from(invitation)
    .where(and(eq(invitation.id, id), isNotNull(invitation.codeHash)))
    .limit(1);
  if (existing.length === 0) return null;
  if (existing[0].revokedAt) {
    return { revokedAt: existing[0].revokedAt.toISOString(), alreadyRevoked: true };
  }
  const updated = await systemDb
    .update(invitation)
    .set({ revokedAt: new Date() })
    .where(and(eq(invitation.id, id), isNotNull(invitation.codeHash), isNull(invitation.revokedAt)))
    .returning({ revokedAt: invitation.revokedAt });
  if (updated.length === 0) {
    // Raced: another caller revoked between our SELECT and UPDATE. Idempotent.
    return { revokedAt: new Date().toISOString(), alreadyRevoked: true };
  }
  // We just set revokedAt, so it is non-null; the `?? new Date()` is a defensive
  // fallback for the impossible null the column's nullable type advertises.
  const ra = updated[0].revokedAt ?? new Date();
  return { revokedAt: ra.toISOString(), alreadyRevoked: false };
}

// ── Stats ───────────────────────────────────────────────────────────────────

export interface InvitationStats {
  total: number;
  pending: number;
  used: number;
  expired: number;
  revoked: number;
}

export async function invitationStats(): Promise<InvitationStats> {
  const views = await listInvitations();
  const counts: InvitationStats = {
    total: views.length,
    pending: 0,
    used: 0,
    expired: 0,
    revoked: 0,
  };
  for (const v of views) counts[v.status]++;
  return counts;
}
