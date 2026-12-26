import { createFileRoute } from '@tanstack/react-router';
import { allMethods } from '@/server/next-shim';

import { withAuthOrToken } from '@/lib/withAuthOrToken';
import { db } from '@/lib/db';
import { sites, stripeCustomers } from '@/db/schema';
import { eq, desc } from 'drizzle-orm';

const routeHandler = withAuthOrToken(async function handler(req, res) {
  if (req.method !== 'GET') {
    res.setHeader('Allow', 'GET');
    return res.status(405).json({ error: 'Method not allowed' });
  }
  const siteId = Number(req.query.id);
  if (!siteId) return res.status(400).json({ error: 'Invalid site id' });
  const [site] = await db.select({ id: sites.id }).from(sites).where(eq(sites.id, siteId));
  if (!site) return res.status(404).json({ error: 'Site not found' });

  const rows = await db
    .select({
      email: stripeCustomers.email,
      firstUtmSource: stripeCustomers.firstUtmSource,
      firstUtmMedium: stripeCustomers.firstUtmMedium,
      firstUtmCampaign: stripeCustomers.firstUtmCampaign,
      lastUtmSource: stripeCustomers.lastUtmSource,
      lastUtmMedium: stripeCustomers.lastUtmMedium,
      lastUtmCampaign: stripeCustomers.lastUtmCampaign,
      createdAt: stripeCustomers.createdAt,
    })
    .from(stripeCustomers)
    .where(eq(stripeCustomers.siteId, siteId))
    .orderBy(desc(stripeCustomers.createdAt))
    .limit(100);

  res.status(200).json({ customers: rows });
});

export const Route = createFileRoute('/api/sites/$id/customers/')({
  server: { handlers: allMethods(routeHandler) },
});
