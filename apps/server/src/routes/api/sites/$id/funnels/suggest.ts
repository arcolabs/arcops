import { createFileRoute } from '@tanstack/react-router';
import { sql } from 'drizzle-orm';

import { systemDb, withTenant } from '@/lib/db/tenant';
import type { FunnelStep } from '@/lib/funnels';
import { withAuthOrToken } from '@/lib/withAuthOrToken';
import { allMethods } from '@/server/next-shim';

export type SuggestedFunnel = {
  label: string;
  notes: string;
  steps: FunnelStep[];
};

const SIGNUP_EVENT_RE = /(sign_?up|register|account_created|auth_complete|login)/i;
const CHECKOUT_EVENT_RE = /(checkout|billing|purchase|paid|payment|topup|subscribe|upgrade)/i;
const ACTIVATION_EVENT_RE =
  /(generate|create|run|playground|api_key|key_created|first_|export|scan|decode)/i;

export function buildFunnelSuggestions(input: {
  topEntryPages: Array<{ pathname: string; sessions: number }>;
  topEvents: Array<{ name: string; count: number; visitors: number }>;
  existingLabels: readonly string[];
}): SuggestedFunnel[] {
  const existing = new Set(input.existingLabels.map((l) => l.trim().toLowerCase()));
  const suggestions: SuggestedFunnel[] = [];
  const entryPage = input.topEntryPages[0]?.pathname || '/';

  const signupEvt = input.topEvents.find((e) => SIGNUP_EVENT_RE.test(e.name));
  const checkoutEvt = input.topEvents.find((e) => CHECKOUT_EVENT_RE.test(e.name));
  const activationEvt = input.topEvents.find(
    (e) =>
      ACTIVATION_EVENT_RE.test(e.name) &&
      e.name !== signupEvt?.name &&
      e.name !== checkoutEvt?.name,
  );
  const topEvent = input.topEvents[0];

  const pushUnique = (candidate: SuggestedFunnel) => {
    if (candidate.steps.length < 2) return;
    if (existing.has(candidate.label.trim().toLowerCase())) return;
    if (suggestions.some((s) => s.label.toLowerCase() === candidate.label.toLowerCase())) return;
    suggestions.push(candidate);
  };

  if (signupEvt && checkoutEvt) {
    const steps: FunnelStep[] = [
      { type: 'pageview', value: entryPage, label: `Landing (${entryPage})` },
      { type: 'event', value: signupEvt.name, label: signupEvt.name },
    ];
    if (activationEvt) {
      steps.push({ type: 'event', value: activationEvt.name, label: activationEvt.name });
    }
    steps.push({ type: 'event', value: checkoutEvt.name, label: checkoutEvt.name });
    pushUnique({
      label: 'Landing to Purchase',
      notes: 'Auto-suggested from top landing page, signup, activation, and checkout events.',
      steps,
    });
  }

  if (activationEvt) {
    pushUnique({
      label: `Landing to ${activationEvt.name}`,
      notes: `Tracks visitors from ${entryPage} through core activation (${activationEvt.name}).`,
      steps: [
        { type: 'pageview', value: entryPage, label: `Landing (${entryPage})` },
        { type: 'event', value: activationEvt.name, label: activationEvt.name },
      ],
    });
  } else if (topEvent) {
    pushUnique({
      label: `Landing to ${topEvent.name}`,
      notes: `Tracks visitors from ${entryPage} to the top observed custom event (${topEvent.name}).`,
      steps: [
        { type: 'pageview', value: entryPage, label: `Landing (${entryPage})` },
        { type: 'event', value: topEvent.name, label: topEvent.name },
      ],
    });
  }

  if (input.topEntryPages.length >= 2) {
    const pricingPage = input.topEntryPages.find((p) =>
      /pricing|plans|upgrade|billing/i.test(p.pathname),
    );
    if (pricingPage && pricingPage.pathname !== entryPage) {
      const steps: FunnelStep[] = [
        { type: 'pageview', value: entryPage, label: `Landing (${entryPage})` },
        {
          type: 'pageview',
          value: pricingPage.pathname,
          label: `Pricing (${pricingPage.pathname})`,
        },
      ];
      if (checkoutEvt) {
        steps.push({ type: 'event', value: checkoutEvt.name, label: checkoutEvt.name });
      }
      pushUnique({
        label: 'Landing to Pricing',
        notes: 'Measures progression from primary entry page to pricing intent.',
        steps,
      });
    }
  }

  return suggestions;
}

const routeHandler = withAuthOrToken(
  async function handler(req: any, res: any) {
    if (req.method !== 'GET') {
      res.setHeader('Allow', 'GET');
      return res.status(405).json({ error: 'Method not allowed' });
    }
    const siteId = Number(req.query.id);
    if (!Number.isInteger(siteId) || siteId <= 0) {
      return res.status(400).json({ error: 'Invalid site id' });
    }

    const daysRaw = Number(req.query.days ?? 30);
    const days =
      Number.isFinite(daysRaw) && daysRaw >= 1 && daysRaw <= 365 ? Math.trunc(daysRaw) : 30;
    const since = new Date(Date.now() - days * 24 * 60 * 60 * 1000);

    return withTenant(req, res, async (tdb) => {
      await tdb.assertSiteInOrg(siteId);
      const [entryRows, eventRows, existingRows] = await Promise.all([
        systemDb.execute(sql`
          SELECT entry_page AS pathname, COUNT(*)::int AS sessions
          FROM sessions
          WHERE site_id = ${siteId}
            AND started_at >= ${since.toISOString()}::timestamptz
            AND entry_page IS NOT NULL
            AND entry_page != ''
          GROUP BY entry_page
          ORDER BY sessions DESC
          LIMIT 10
        `),
        systemDb.execute(sql`
          SELECT name, COUNT(*)::int AS count, COUNT(DISTINCT visitor_id)::int AS visitors
          FROM events
          WHERE site_id = ${siteId}
            AND timestamp >= ${since.toISOString()}::timestamptz
            AND name IS NOT NULL
            AND name != ''
          GROUP BY name
          ORDER BY visitors DESC, count DESC
          LIMIT 25
        `),
        systemDb.execute(sql`
          SELECT label
          FROM funnels
          WHERE site_id = ${siteId}
            AND archived_at IS NULL
        `),
      ]);

      const topEntryPages = (
        entryRows as unknown as Array<{ pathname: unknown; sessions: unknown }>
      ).map((r) => ({ pathname: String(r.pathname), sessions: Number(r.sessions) || 0 }));
      const topEvents = (
        eventRows as unknown as Array<{ name: unknown; count: unknown; visitors: unknown }>
      ).map((r) => ({
        name: String(r.name),
        count: Number(r.count) || 0,
        visitors: Number(r.visitors) || 0,
      }));
      const existingLabels = (existingRows as unknown as Array<{ label: unknown }>).map((r) =>
        String(r.label),
      );

      return res.status(200).json({
        window_days: days,
        observed_events: topEvents,
        top_entry_pages: topEntryPages,
        suggestions: buildFunnelSuggestions({ topEntryPages, topEvents, existingLabels }),
      });
    });
  },
  { requiredScope: { GET: 'read' } },
);

export const Route = createFileRoute('/api/sites/$id/funnels/suggest')({
  server: { handlers: allMethods(routeHandler) },
});
