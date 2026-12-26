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
import { sql } from 'drizzle-orm';
import { users } from './users';
import { sites } from './sites';
import { inboxThreads } from './inbox';

export const inboxDrafts = pgTable(
  'inbox_drafts',
  {
    id: serial('id').primaryKey(),
    siteId: integer('site_id')
      .notNull()
      .references(() => sites.id, { onDelete: 'cascade' }),
    threadId: integer('thread_id')
      .notNull()
      .references(() => inboxThreads.id, { onDelete: 'cascade' }),
    authorUserId: integer('author_user_id').references(() => users.id, { onDelete: 'set null' }),
    bodyText: text('body_text').notNull(),
    // Optional pre-rendered HTML part (KEH-276): draft create may carry the
    // markdown-rendered HTML so draft send can ship multipart/alternative,
    // matching the reply/send paths (KEH-274). NULL on legacy rows and on
    // drafts created without HTML - send falls back to text-only, exactly the
    // pre-KEH-276 behavior.
    bodyHtml: text('body_html'),
    approvalStatus: text('approval_status').notNull().default('draft'),
    source: text('source').notNull().default('human'),
    approvedByEmail: text('approved_by_email'),
    approvedAt: timestamp('approved_at', { withTimezone: true, mode: 'date' }),
    safetyFlagsJson: jsonb('safety_flags_json').$type<string[] | null>(),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).defaultNow().notNull(),
    sentAt: timestamp('sent_at', { withTimezone: true, mode: 'date' }),
  },
  (t) => [
    index('idx_inbox_drafts_thread').on(t.threadId),
    index('idx_inbox_drafts_site_unsent').on(t.siteId, t.sentAt),
    check(
      'inbox_drafts_approval_status_ck',
      sql`${t.approvalStatus} IN ('draft', 'pending_approval', 'approved', 'rejected', 'sent')`,
    ),
    check('inbox_drafts_source_ck', sql`${t.source} IN ('human', 'agent_daemon', 'cli')`),
  ],
);
