import { createFileRoute } from '@tanstack/react-router';
import { allMethods } from '@/server/next-shim';

import { withAuthOrToken } from '@/lib/withAuthOrToken';
import { withTenant } from '@/lib/db/tenant';
import { db } from '@/lib/db';
import { sites } from '@/db/schema';
import { eq } from 'drizzle-orm';
import { resolveRuntimeOrigin } from '@/ui/runtime-origin';

const routeHandler = withAuthOrToken(
  async function handler(req, res) {
    if (req.method !== 'GET') {
      return res.status(405).json({ error: 'Method not allowed' });
    }

    const id = parseInt(req.query.id as string, 10);
    if (!Number.isInteger(id)) return res.status(400).json({ error: 'Invalid site id' });
    return withTenant(req, res, async (tdb) => {
      await tdb.assertSiteInOrg(id);

      // Project only what the snippets need. A bare db.select() returns the whole
      // row including encrypted integration credentials — never ship those to
      // the client.
      const [site] = await db
        .select({ id: sites.id, domain: sites.domain })
        .from(sites)
        .where(eq(sites.id, id));

      if (!site) return res.status(404).json({ error: 'Site not found' });

      const appUrl = resolveRuntimeOrigin();

      const trackingSnippet = `<!-- Arcops Analytics -->
<script defer src="${appUrl}/t.js" data-site="${site.id}"></script>`;

      const stripeSnippet = `// Optional: link trusted billing records to visitor attribution & product identity.
const customer = await stripe.customers.create({
  email: currentUser.email,
  metadata: {
    ts_visitor_id: req.cookies._ts_vid,
    ts_session_id: req.cookies._ts_sid,
    arcops_user_id: currentUser.id,
    arcops_account_id: currentWorkspace.id,
  },
});`;

      return res.status(200).json({
        site,
        trackingSnippet,
        stripeSnippet,
      });
    });
  },
  { requiredScope: 'read' },
);

export const Route = createFileRoute('/api/sites/$id/snippet')({
  server: { handlers: allMethods(routeHandler) },
});
