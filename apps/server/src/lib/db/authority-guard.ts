import { sql } from 'drizzle-orm';

/** An incomplete snapshot is never evidence that an existing URL has no backlinks. */
export async function authorityBacklinkedUrlContext(
  tx: { execute: (query: ReturnType<typeof sql>) => Promise<unknown> },
  orgId: string,
  siteId: number,
): Promise<{ complete: boolean; linkedPages: string[] }> {
  const [snapshot] = (await tx.execute(sql`
    SELECT linked_pages, linked_pages_complete
    FROM site_authority_snapshots
    WHERE org_id = ${orgId} AND site_id = ${siteId}
    ORDER BY fetched_at DESC, id DESC LIMIT 1
  `)) as Array<{ linked_pages: unknown; linked_pages_complete: boolean }>;
  const unknown =
    !snapshot ||
    !snapshot.linked_pages_complete ||
    !Array.isArray(snapshot.linked_pages) ||
    snapshot.linked_pages.length > 5_000 ||
    !snapshot.linked_pages.every(
      (page) => typeof page === 'string' && page.length <= 2_048 && URL.canParse(page),
    );
  return unknown
    ? { complete: false, linkedPages: [] }
    : { complete: true, linkedPages: snapshot.linked_pages as string[] };
}

export function formatAuthorityBacklinkedUrlGuard(guard: {
  complete: boolean;
  linkedPages: string[];
}): string {
  if (!guard.complete) {
    return 'Backlinked-URL guard: the complete set of backlinked URLs is UNKNOWN. Any work that moves, deletes, redirects, or substantially rewrites ANY existing URL requires explicit founder approval of its work card before merge or release. URL deletion and redirect changes require founder approval regardless of backlink data. Do not infer safety from a missing or partial snapshot.';
  }
  return [
    'Backlinked-URL guard: the complete set of URLs with at least one live backlink follows. Moving, deleting, redirecting, or substantially rewriting any of these URLs requires explicit founder approval of the work card before merge or release. URL deletion and redirect changes require founder approval even if the URL is not in the set.',
    JSON.stringify(guard.linkedPages),
  ].join('\n');
}

export async function authorityBacklinkedUrlGuard(
  tx: { execute: (query: ReturnType<typeof sql>) => Promise<unknown> },
  orgId: string,
  siteId: number,
): Promise<string> {
  return formatAuthorityBacklinkedUrlGuard(await authorityBacklinkedUrlContext(tx, orgId, siteId));
}
