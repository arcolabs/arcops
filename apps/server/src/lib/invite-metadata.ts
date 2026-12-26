// INV-1 (KEH-178) — invite metadata contract (pure module, NO db imports).
//
// Kept db-free so unit tests can import it in CI without a DATABASE_URL
// (src/db/client.ts throws at import when the env is missing). The DB-backed
// provisioning lives in invite-provisioning.ts and re-exports these.

import { z } from 'zod';

// The zod contract for invite metadata. `role` is pinned to 'owner' — the
// redeemer always owns the org they birth; member-role provisioning is a
// later slice.
export const inviteMetadataSchema = z.object({
  orgName: z.string().trim().min(1).max(100),
  orgSlug: z
    .string()
    .trim()
    .regex(/^[a-z0-9][a-z0-9-]{0,62}$/)
    .optional(),
  role: z.literal('owner').optional(),
});

export type InviteMetadata = z.infer<typeof inviteMetadataSchema>;

// The plugin stores metadata as a JSON string; its TS type claims Record.
// Accept both, return null when absent/invalid (callers treat null as
// "no provisioning requested" — never throw on malformed metadata).
export function parseInviteMetadata(raw: unknown): InviteMetadata | null {
  if (raw == null) return null;
  let value = raw;
  if (typeof raw === 'string') {
    try {
      value = JSON.parse(raw);
    } catch {
      return null;
    }
  }
  const result = inviteMetadataSchema.safeParse(value);
  return result.success ? result.data : null;
}

const SLUG_MAX = 50;

// Derive a URL-safe slug from an org name. Deterministic; uniqueness is
// resolved at insert time (suffix fallback), not here.
export function slugifyOrgName(name: string): string {
  const slug = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, SLUG_MAX)
    .replace(/-+$/g, '');
  return slug || 'org';
}
