// src/verbs/to-markdown.ts
//
// C3 / KEH-169 - Registry -> SKILL.md verb reference. A pure function: given
// the `VERBS` array (the same source `arcops verbs --json` serializes via
// src/commands/verbs.ts), emit the markdown for the "Verb reference" section
// of SKILL.md. Pure (no FS) so scripts/gen-skill.ts and the drift test share
// one implementation.
//
// Design doc §6.2 Phase 4: "generate the SKILL.md verb reference from the
// registry so documentation cannot drift." Adding/changing a verb and running
// `bun run gen:skill` refreshes the doc; the drift test
// (skill-drift.test.ts) fails CI if someone forgets.

import type { VerbDef } from './registry';

// Display order for the grouped tables. Mirrors the section order the registry
// itself is authored in. A verb whose id matches none of the prefix rules
// below lands in the trailing "Other" group so a new verb is never silently
// dropped from the doc - it surfaces visibly and the to-markdown test fails
// on `categoryOf` coverage.
const CATEGORY_ORDER = [
  'Auth (local)',
  'Sites & overview',
  'Analytics',
  'Campaigns & funnels',
  'Search (GSC)',
  'Search (Bing, IndexNow & Yandex)',
  'Integrations',
  'Channels',
  'Customers & attribution',
  'Inbox lifecycle',
  'Inbox drafts',
  'Webhooks & events',
  'Actions & billing',
  'Templates (local)',
  'Capability discovery (local)',
  'Audit',
  'Invite administration',
  'Organizations',
  'Product identity',
  'Product facts & daemon',
  'Ops issues',
  'Authority & SEO tools',
  'GEO & Evidence Network',
  'Social',
] as const;

export function categoryOf(v: VerbDef): string {
  const id = v.id;
  // Order matters: `inbox:draft:` before `inbox:`.
  if (id.startsWith('auth:')) return 'Auth (local)';
  if (id.startsWith('site:') || id === 'overview' || id.startsWith('directory:')) return 'Sites & overview';
  if (id === 'revenue' || id === 'traffic') return 'Analytics';
  if (id.startsWith('campaign:') || id.startsWith('funnel:')) return 'Campaigns & funnels';
  if (id.startsWith('gsc:')) return 'Search (GSC)';
  if (id.startsWith('bing:') || id.startsWith('indexnow:') || id.startsWith('yandex:')) {
    return 'Search (Bing, IndexNow & Yandex)';
  }
  if (id.startsWith('integration:')) return 'Integrations';
  if (id.startsWith('channel:')) return 'Channels';
  if (id.startsWith('webhook:') || id.startsWith('event:')) return 'Webhooks & events';
  if (id.startsWith('action:') || id.startsWith('billing:')) return 'Actions & billing';
  if (id.startsWith('customer:') || id.startsWith('attribution:')) return 'Customers & attribution';
  if (id.startsWith('inbox:draft:')) return 'Inbox drafts';
  if (id.startsWith('inbox:')) return 'Inbox lifecycle';
  if (id.startsWith('template:')) return 'Templates (local)';
  if (id === 'verbs') return 'Capability discovery (local)';
  if (id.startsWith('audit:')) return 'Audit';
  if (id.startsWith('invite:')) return 'Invite administration';
  if (id.startsWith('org:')) return 'Organizations';
  if (id.startsWith('growth:')) return 'Product identity';
  if (id.startsWith('facts:') || id === 'daemon') return 'Product facts & daemon';
  if (id.startsWith('issue:')) return 'Ops issues';
  if (id.startsWith('authority:') || id.startsWith('seo:') || id.startsWith('tools:')) {
    return 'Authority & SEO tools';
  }
  if (id.startsWith('geo:')) return 'GEO & Evidence Network';
  if (id.startsWith('social:')) return 'Social';
  return 'Other';
}

// The CLI invocation for a verb: `arcops ` + id with `:` -> space.
// `inbox:draft:send` -> `arcops inbox draft send`; `revenue` -> `arcops revenue`.
export function cliPath(v: VerbDef): string {
  return 'arcops ' + v.id.split(':').join(' ');
}

// Escape pipe characters so a summary containing `|` does not break the table.
function escCell(s: string): string {
  return s.replace(/\|/g, '\\|');
}

export function generateVerbReference(verbs: VerbDef[]): string {
  const byCat = new Map<string, VerbDef[]>();
  for (const cat of CATEGORY_ORDER) byCat.set(cat, []);
  for (const v of verbs) {
    const cat = categoryOf(v);
    if (!byCat.has(cat)) byCat.set(cat, []);
    byCat.get(cat)!.push(v);
  }

  const lines: string[] = [];
  const renderGroup = (cat: string) => {
    const group = byCat.get(cat);
    if (!group || group.length === 0) return;
    lines.push(`### ${cat}`);
    lines.push('');
    lines.push('| Command | Scope | Kind | Summary |');
    lines.push('| --- | --- | --- | --- |');
    for (const v of group) {
      const cmd = `\`${cliPath(v)}\``;
      const scope = `\`${v.scope}\``;
      const kind = v.local ? 'local' : 'remote';
      lines.push(`| ${cmd} | ${scope} | ${kind} | ${escCell(v.summary)} |`);
    }
    // KEH-179: per-command prose (e.g. invite form limits) after the table, so
    // the doc carries the same limitations as `--help` without a second source.
    const notes = group.filter((v) => v.description);
    if (notes.length > 0) {
      lines.push('');
      for (const v of notes) {
        lines.push(`**\`${cliPath(v)}\`**: ${v.description}`);
      }
    }
    lines.push('');
  };

  for (const cat of CATEGORY_ORDER) renderGroup(cat);
  renderGroup('Other'); // safety net - surfaces uncategorized verbs visibly

  return lines.join('\n').replace(/\n+$/, '');
}
