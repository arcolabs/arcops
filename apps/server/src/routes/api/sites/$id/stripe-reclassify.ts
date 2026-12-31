import { createFileRoute } from '@tanstack/react-router';
import { allMethods } from '@/server/next-shim';

import { db } from '@/lib/db';
import { withAuth } from '@/lib/withAuth';
import { sites } from '@/db/schema';
import { and, eq } from 'drizzle-orm';
import { resetScopedBackfillStreams } from '@/lib/stripe-backfill';
import { resolveStripeRuntimeRoute, stripeIntegrationV2Enabled } from '@/lib/stripe-control-plane';
import { requireCurrentOrgAdminActor, workspaceAdminRequired } from '@/lib/org-admin';

// Trigger a re-walk of the invoice AND charge streams. The invoice pass
// captures `stripe_payment_intent_id` via expand:['payments'] and, as a
// side effect, (a) links any stripe_charges with matching PI that were
// stored with null stripe_invoice_id, and (b) reclassifies every charge
// linked to the invoice. The charge pass backfills columns added after
// the charge was first stored — most recently the `status` column, which
// revenue queries now filter on so failed retries don't double-count.
//
// The runner in instrumentation.ts picks pending/running sites every 5
// minutes and processes one chunk (≤500 items) per pass.

const routeHandler = withAuth(async function handler(req, res) {
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });

  const siteId = Number(req.query.id);
  if (isNaN(siteId)) return res.status(400).json({ error: 'Invalid site id' });
  if (!(await requireCurrentOrgAdminActor(req))) {
    return workspaceAdminRequired(res);
  }

  const orgId = req.org?.orgId;
  if (!orgId) return res.status(401).json({ error: 'Workspace is not resolved' });

  const [site] = await db
    .select({
      id: sites.id,
      stripeSecretKey: sites.stripeSecretKey,
      stripeBackfillCursor: sites.stripeBackfillCursor,
    })
    .from(sites)
    .where(and(eq(sites.id, siteId), eq(sites.orgId, orgId)));

  if (!site) return res.status(404).json({ error: 'Site not found' });
  const runtimeRoute = stripeIntegrationV2Enabled()
    ? await resolveStripeRuntimeRoute(site.id)
    : null;
  if (!runtimeRoute && !site.stripeSecretKey) {
    return res.status(400).json({ error: 'No Stripe API key configured' });
  }

  const cursor = resetScopedBackfillStreams(
    site.stripeBackfillCursor,
    runtimeRoute?.ownershipId ?? null,
    ['invoices_after', 'charges_after'],
  );

  await db
    .update(sites)
    .set({
      stripeBackfillCursor: cursor,
      stripeBackfillStatus: 'pending',
    })
    .where(and(eq(sites.id, site.id), eq(sites.orgId, orgId)));

  return res.status(202).json({
    ok: true,
    message:
      'Invoice + charge re-walk queued. Backfill runner ticks every 5 minutes; processes ≤500 items per tick per stream.',
  });
});

export const Route = createFileRoute('/api/sites/$id/stripe-reclassify')({
  server: { handlers: allMethods(routeHandler) },
});
