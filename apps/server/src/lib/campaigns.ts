// UTM helpers shared by the campaigns API + builder UI.
// Keep matching/building rules here so the link generator and the metrics
// query never disagree on what counts as "the same campaign".

export type CampaignInput = {
  label: string;
  destination: string;
  utm_source: string;
  utm_medium?: string | null;
  utm_campaign?: string | null;
  utm_term?: string | null;
  utm_content?: string | null;
  notes?: string | null;
};

export type Campaign = CampaignInput & {
  id: number;
  site_id: number;
  created_at: string;
  archived_at: string | null;
};

const UTM_FIELDS = ['utm_source', 'utm_medium', 'utm_campaign', 'utm_term', 'utm_content'] as const;

/**
 * Build the full tracked URL: destination + UTM query params for any field
 * that's set. Returns null if the destination isn't a valid URL.
 */
export function buildCampaignUrl(c: CampaignInput): string | null {
  try {
    const url = new URL(c.destination);
    for (const f of UTM_FIELDS) {
      const v = (c as any)[f];
      if (v && String(v).trim() !== '') {
        url.searchParams.set(f, String(v).trim());
      }
    }
    return url.toString();
  } catch {
    return null;
  }
}

/**
 * Build a SQL WHERE-fragment + bind params that match a sessions row to a
 * given campaign's UTM fingerprint. A NULL/empty UTM field on the campaign
 * means "don't filter on this field" — so a campaign with only utm_source
 * captures every session with that source regardless of medium/campaign.
 *
 * Use as: `WHERE site_id = ? AND ${frag}` with [siteId, ...binds].
 */
export function campaignMatchClause(
  c: Pick<Campaign, 'utm_source' | 'utm_medium' | 'utm_campaign' | 'utm_term' | 'utm_content'>,
  alias = '',
): { sql: string; binds: string[] } {
  const pfx = alias ? `${alias}.` : '';
  const parts: string[] = [`${pfx}utm_source = ?`];
  const binds: string[] = [c.utm_source];
  for (const f of ['utm_medium', 'utm_campaign', 'utm_term', 'utm_content'] as const) {
    const v = (c as any)[f];
    if (v != null && String(v).trim() !== '') {
      parts.push(`${pfx}${f} = ?`);
      binds.push(String(v).trim());
    }
  }
  return { sql: parts.join(' AND '), binds };
}

/**
 * Coerce empty strings to null on optional fields so the DB stores a
 * canonical "not set" representation.
 */
export function normalizeCampaignInput(input: any): CampaignInput | null {
  if (!input || typeof input !== 'object') return null;
  const label = String(input.label || '').trim();
  const destination = String(input.destination || '').trim();
  const utm_source = String(input.utm_source || '').trim();
  if (!label || !destination || !utm_source) return null;

  const opt = (v: any) => {
    const s = String(v ?? '').trim();
    return s === '' ? null : s;
  };

  return {
    label,
    destination,
    utm_source,
    utm_medium: opt(input.utm_medium),
    utm_campaign: opt(input.utm_campaign),
    utm_term: opt(input.utm_term),
    utm_content: opt(input.utm_content),
    notes: opt(input.notes),
  };
}
