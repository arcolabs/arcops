// Unit tests for the subscription-matching rules (design §4): enabled_events
// wildcards + site_filter. Pure logic, no DB.
import { describe, it, expect } from 'bun:test';
import { eventTypeMatches, matchesSubscription } from '@/lib/events/matching';

describe('eventTypeMatches', () => {
  it('matches exact event types', () => {
    expect(eventTypeMatches('revenue.anomaly', 'revenue.anomaly')).toBe(true);
    expect(eventTypeMatches('revenue.anomaly', 'inbox.message.received')).toBe(false);
  });

  it('matches family wildcards', () => {
    expect(eventTypeMatches('inbox.*', 'inbox.message.received')).toBe(true);
    expect(eventTypeMatches('inbox.*', 'inbox.thread.closed')).toBe(true);
    expect(eventTypeMatches('inbox.*', 'payments.refund.created')).toBe(false);
    // The wildcard covers the family, not a bare prefix without the dot.
    expect(eventTypeMatches('inbox.*', 'inboxx.message')).toBe(false);
  });

  it('matches the global wildcard', () => {
    expect(eventTypeMatches('*', 'anything.at.all')).toBe(true);
  });
});

describe('matchesSubscription', () => {
  it('requires at least one matching enabled_events pattern', () => {
    expect(
      matchesSubscription({ enabledEvents: [], siteFilter: null }, 'inbox.message.received', 1),
    ).toBe(false);
    expect(
      matchesSubscription(
        { enabledEvents: ['revenue.anomaly'], siteFilter: null },
        'inbox.message.received',
        1,
      ),
    ).toBe(false);
  });

  it('NULL site_filter matches every site', () => {
    const sub = { enabledEvents: ['inbox.*'], siteFilter: null };
    expect(matchesSubscription(sub, 'inbox.message.received', 1)).toBe(true);
    expect(matchesSubscription(sub, 'inbox.message.received', 99)).toBe(true);
  });

  it('site_filter restricts to listed sites', () => {
    const sub = { enabledEvents: ['inbox.*'], siteFilter: [12, 34] };
    expect(matchesSubscription(sub, 'inbox.message.received', 12)).toBe(true);
    expect(matchesSubscription(sub, 'inbox.message.received', 56)).toBe(false);
  });

  it('org-level events (site_id NULL) only pass a NULL filter', () => {
    expect(
      matchesSubscription(
        { enabledEvents: ['integration.health.changed'], siteFilter: null },
        'integration.health.changed',
        null,
      ),
    ).toBe(true);
    expect(
      matchesSubscription(
        { enabledEvents: ['integration.health.changed'], siteFilter: [12] },
        'integration.health.changed',
        null,
      ),
    ).toBe(false);
  });
});
