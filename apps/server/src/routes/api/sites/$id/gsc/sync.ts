import { createFileRoute } from '@tanstack/react-router';
import { allMethods } from '@/server/next-shim';

import { withAuth } from '@/lib/withAuth';
import { db } from '@/lib/db';
import { sites } from '@/db/schema';
import { eq } from 'drizzle-orm';
import { getSiteLink } from '@/lib/gsc';
import { syncSite } from '@/lib/gsc-sync';

// Min seconds between manual syncs per site. Defends against accidental
// double-clicks and intentional spam — GSC has a 2-3 day data lag anyway,
// so syncing more often than once a minute provides zero new data.
const MANUAL_SYNC_COOLDOWN_SEC = 60;

const routeHandler = withAuth(async function handler(req, res) {
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });

  const id = Number(req.query.id);
  if (!Number.isInteger(id) || id <= 0) return res.status(400).json({ error: 'Invalid site id' });

  const [site] = await db.select({ id: sites.id }).from(sites).where(eq(sites.id, id));
  if (!site) return res.status(404).json({ error: 'Site not found' });

  const link = await getSiteLink(id);
  if (!link) return res.status(400).json({ error: 'Site is not linked to a GSC property' });
  if (link.status === 'disabled')
    return res
      .status(400)
      .json({ error: 'Site binding is disabled. Select a property to reconnect it.' });

  if (link.lastSyncAt) {
    const elapsedSec = (Date.now() - new Date(link.lastSyncAt).getTime()) / 1000;
    if (elapsedSec < MANUAL_SYNC_COOLDOWN_SEC) {
      const wait = Math.ceil(MANUAL_SYNC_COOLDOWN_SEC - elapsedSec);
      res.setHeader('Retry-After', String(wait));
      return res
        .status(429)
        .json({ error: `Synced ${Math.round(elapsedSec)}s ago. Try again in ${wait}s.` });
    }
  }

  const result = await syncSite(id, { backfill: false });
  if (result?.error) {
    // 'no site connection' is the explicit unconfigured state; anything else
    // is an upstream failure whose text can carry account/property
    // identifiers - fixed code in the log, generic answer (KEH-363). The
    // per-site detail stays in gsc_site_links.lastError for the owning org.
    if (result.error === 'no site connection') {
      return res.status(400).json({
        error: 'Google account not connected for this site. Connect it from the site GSC settings.',
      });
    }
    console.error('[GSC sync] failed');
    return res.status(500).json({ error: 'GSC sync failed' });
  }
  return res.status(200).json({ ok: true, ...result });
});

export const Route = createFileRoute('/api/sites/$id/gsc/sync')({
  server: { handlers: allMethods(routeHandler) },
});
