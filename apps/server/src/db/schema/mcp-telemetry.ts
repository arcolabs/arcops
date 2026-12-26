import { pgTable, serial, integer, text, timestamp, index } from 'drizzle-orm/pg-core';
import { organization } from './auth';
import { sites } from './sites';

// KEH-163 - MCP verb telemetry ("谁 / 哪个动词 / 次数"). One row per tools/call
// on /api/mcp, written best-effort by the route before the tool impl runs (it
// counts attempted calls, including ones the impl then fails). Deliberately
// separate from audit_logs: that table backs the `arcops audit ls` product
// feature (send/write-scope ops); mixing high-volume read telemetry into it
// would drown the audit signal.
//
//   * `org_id`     - stamped from the request context on write (§6.2.2), never
//                    from caller input. NOT NULL: every authed MCP call has an
//                    org (resolveApiKey fails closed otherwise).
//   * `api_key_id` - the key that made the call (BA apikey.id OR legacy ts_
//                    token id). Plain text, no FK - same dual-system reasoning
//                    as audit_logs.api_key_id.
//   * `actor`      - human-readable who: the route's ctx.actor (`mcp:<email>`
//                    for ts_ keys, `mcp:ba-key` for BA keys).
//   * `tool`       - the MCP tool name (list_sites, get_site_context, ...).
//   * `site_id`    - the effective site the call targeted (bound-site
//                    constraint wins over caller-supplied), NULL for
//                    portfolio-scope calls (list_sites). ON DELETE SET NULL so
//                    deleting a site keeps the telemetry history.
//
// Read path is SQL-only (no product surface): per-actor/per-verb volumes, e.g.
//   SELECT actor, tool, count(*) FROM mcp_tool_calls
//    WHERE created_at > now() - interval '7 days'
//    GROUP BY 1, 2 ORDER BY 3 DESC;
export const mcpToolCalls = pgTable(
  'mcp_tool_calls',
  {
    id: serial('id').primaryKey(),
    orgId: text('org_id')
      .notNull()
      .references(() => organization.id, { onDelete: 'restrict' }),
    apiKeyId: text('api_key_id'),
    actor: text('actor'),
    tool: text('tool').notNull(),
    siteId: integer('site_id').references(() => sites.id, { onDelete: 'set null' }),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).defaultNow().notNull(),
  },
  (t) => [
    // Primary read path: an org's per-verb volume over a time window.
    index('idx_mcp_tool_calls_org_tool_created').on(t.orgId, t.tool, t.createdAt),
  ],
);
