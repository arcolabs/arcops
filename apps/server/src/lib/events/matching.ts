// Pure subscription-matching logic (design §4): an endpoint receives an event
// when it is active AND the event type matches one of its enabled_events
// patterns (exact, family wildcard 'inbox.*', or '*') AND the event's site
// passes site_filter (NULL = all sites; org-level events with site_id NULL
// only match a NULL filter).

export type Subscription = {
  enabledEvents: string[];
  siteFilter: number[] | null;
};

export function eventTypeMatches(pattern: string, eventType: string): boolean {
  if (pattern === '*' || pattern === eventType) return true;
  // Backwards-compatible alias so existing "Mika Updates" subscriptions receive routine X drafts.
  if (eventType === 'social.draft.ready' && pattern === 'growth.work.ready') return true;
  if (pattern.endsWith('.*')) {
    const family = pattern.slice(0, -1); // 'inbox.*' → 'inbox.'
    return eventType.startsWith(family);
  }
  return false;
}

export function matchesSubscription(
  sub: Subscription,
  eventType: string,
  siteId: number | null,
): boolean {
  if (!sub.enabledEvents.some((p) => eventTypeMatches(p, eventType))) return false;
  if (sub.siteFilter == null) return true;
  if (siteId == null) return false; // org-level event vs site-scoped filter
  return sub.siteFilter.includes(siteId);
}
