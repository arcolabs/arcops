import { sql } from 'drizzle-orm';
import {
  check,
  index,
  integer,
  jsonb,
  pgTable,
  serial,
  text,
  timestamp,
} from 'drizzle-orm/pg-core';

import { sites } from './sites';

// Approval telemetry (autonomy step 1, decision:
// docs/context/arcops/2026-09-05-autonomy-retiering-decision.md). Append-only
// record of every approval surface the product presents to a human and the
// decision that followed. This is the evidence base for the E-tier unlock
// parameters (how many consecutive no-edit approvals, how fast humans
// actually review) — those numbers must come from our own telemetry, not
// from guesses.
//
// A surface is one place a human can approve something (calendar job,
// execution approval, and later the preview→Publish gate). Each subject
// (a calendar item, a work card) gets one 'presented' row when the surface
// becomes actionable and one 'decided' row when the human acts. Latency,
// abandonment (presented, undecided past the window) and edit rate are
// computed at read time from these rows — no sweeps, no derived state.
export const approvalEvents = pgTable(
  'approval_events',
  {
    id: serial('id').primaryKey(),
    eventUid: text('event_uid').notNull(),
    orgId: text('org_id').notNull(),
    siteId: integer('site_id')
      .notNull()
      .references(() => sites.id, { onDelete: 'cascade' }),
    surface: text('surface').notNull(),
    subjectUid: text('subject_uid').notNull(),
    phase: text('phase').notNull(),
    decision: text('decision'),
    actor: text('actor').notNull(),
    metadataJson: jsonb('metadata_json').$type<Record<string, unknown>>(),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).defaultNow().notNull(),
  },
  (t) => [
    index('approval_events_site_surface_created').on(t.siteId, t.surface, t.createdAt),
    index('approval_events_subject').on(t.surface, t.subjectUid, t.phase),
    check(
      'approval_events_surface_ck',
      sql`${t.surface} IN ('calendar_item', 'work_execution', 'work_decision', 'publish_preview')`,
    ),
    check('approval_events_phase_ck', sql`${t.phase} IN ('presented', 'decided')`),
    check(
      'approval_events_decision_ck',
      sql`${t.decision} IS NULL OR ${t.decision} IN ('approved', 'rejected', 'edited_approved')`,
    ),
    check(
      'approval_events_decision_phase_ck',
      sql`(${t.phase} = 'decided') = (${t.decision} IS NOT NULL)`,
    ),
  ],
);
