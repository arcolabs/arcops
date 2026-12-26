export type AuditLegacyViewRow = {
  id: number;
  actor: string;
  action: string;
  subject_type: string;
  subject_id: string;
  payload_json: Record<string, unknown> | null;
  occurred_at: Date;
  created_at: Date;
  site_id: number | null;
};

export type AuditLegacyEntry = {
  id: number;
  user_id: number | null;
  user_email: string | null;
  action: string;
  target_type: string;
  target_id: string;
  metadata: Record<string, unknown>;
  api_key_id: string | null;
  scope: string | null;
  site_id: number | null;
  created_at: Date;
};

// The ledger keeps no `user_email` column and no `metadata`/`scope` of its own:
// the actor carries the attribution and the payload carries the rest. This is the
// one place that knows how the legacy shape is reconstructed from it, so the
// legacy route and the parity suite cannot drift apart.

export function toAuditLegacyEntry(row: AuditLegacyViewRow): AuditLegacyEntry {
  const payload = row.payload_json ?? {};
  const userActor = row.actor.match(/^user:(.+)$/);
  const apiKeyActor = row.actor.match(/^api_key:(.+)$/);

  return {
    id: (payload.legacyAuditLogId as number | undefined) ?? row.id,
    user_id: userActor && /^\d+$/.test(userActor[1]) ? Number(userActor[1]) : null,
    user_email: userActor ? userActor[1] : apiKeyActor ? `api-key:${apiKeyActor[1]}` : null,
    action: row.action,
    target_type: row.subject_type,
    target_id: row.subject_id,
    metadata: Object.fromEntries(
      Object.entries(payload).filter(
        ([key]) => !['legacyAuditLogId', 'apiKeyId', 'scope'].includes(key),
      ),
    ),
    api_key_id: (payload.apiKeyId as string | undefined) ?? (apiKeyActor ? apiKeyActor[1] : null),
    scope: (payload.scope as string | null | undefined) ?? null,
    site_id: row.site_id,
    created_at: row.occurred_at,
  };
}
