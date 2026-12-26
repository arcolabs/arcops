import { pgTable, serial, integer, text, timestamp, uniqueIndex, index } from 'drizzle-orm/pg-core';
import { sites } from './sites';

// Email-level identity layer. The tracker's `visitor_id` is an anonymous
// localStorage token — good for within-device continuity, useless for
// bridging to stripe_customers historically or answering "who is the human
// behind this browser."
//
// `ts.identify({ email })` fires on the product side after login/signup
// and writes one row per (site, visitor, email). Downstream uses:
//   - stripe-router's extractAttribution can fall back to email when no
//     ts_visitor_id metadata was injected at checkout.
//   - Historical Stripe customers get retroactive first-touch by joining
//     stripe_customers.email ← visitor_emails.email within the same site.
//   - Inbox threads can be matched to a customer without an identity handoff.
//
// Raw email stays scoped to its site (same discipline as stripe_customers);
// email_hash = sha256(lower(email)) is the cross-site handle so portfolio-
// level features can dedup without PII crossing the boundary.
export const visitorEmails = pgTable(
  'visitor_emails',
  {
    id: serial('id').primaryKey(),
    siteId: integer('site_id')
      .notNull()
      .references(() => sites.id, { onDelete: 'cascade' }),
    visitorId: text('visitor_id').notNull(),
    email: text('email').notNull(),
    emailHash: text('email_hash').notNull(),
    firstSeenAt: timestamp('first_seen_at', { withTimezone: true, mode: 'date' })
      .defaultNow()
      .notNull(),
    lastSeenAt: timestamp('last_seen_at', { withTimezone: true, mode: 'date' })
      .defaultNow()
      .notNull(),
  },
  (t) => [
    // One row per (site, visitor, email). The same visitor can legitimately
    // identify with more than one email over time (shared machine, swapping
    // accounts) — keep every binding instead of overwriting.
    uniqueIndex('visitor_emails_site_visitor_email_uq').on(t.siteId, t.visitorId, t.email),
    // Reverse index for email → visitor lookup (historical backfill, inbox join).
    index('idx_visitor_emails_site_email_hash').on(t.siteId, t.emailHash),
    // Forward index for visitor → emails (journey rendering).
    index('idx_visitor_emails_site_visitor').on(t.siteId, t.visitorId),
  ],
);
