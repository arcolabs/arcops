import { randomUUID } from 'node:crypto';
import { and, desc, eq, isNull } from 'drizzle-orm';
import { siteLearnedRules, sites } from '@/db/schema';
import { validateLearnedRule } from '@/lib/site-learned-rules';
import { TenantError, type TenantScope } from './internal';

export async function listSiteLearnedRules(ctx: TenantScope, siteId: number) {
  await ctx.assertSiteInOrg(siteId);
  return ctx.db
    .select()
    .from(siteLearnedRules)
    .where(
      and(
        eq(siteLearnedRules.orgId, ctx.orgId),
        eq(siteLearnedRules.siteId, siteId),
        isNull(siteLearnedRules.deletedAt),
      ),
    )
    .orderBy(desc(siteLearnedRules.createdAt), desc(siteLearnedRules.id));
}

export async function createSiteLearnedRule(
  ctx: TenantScope,
  siteId: number,
  text: string,
  createdBy: string,
) {
  await ctx.assertSiteInOrg(siteId);
  const [site] = await ctx.db
    .select({ domain: sites.domain })
    .from(sites)
    .where(and(eq(sites.orgId, ctx.orgId), eq(sites.id, siteId)))
    .limit(1);
  if (!site) throw new TenantError(404, 'site_not_found', 'Site not found.');
  const invalid = validateLearnedRule(text, site.domain);
  if (invalid)
    throw new TenantError(422, invalid, 'Only content preferences on this Site are allowed.');
  const [rule] = await ctx.db
    .insert(siteLearnedRules)
    .values({
      uid: `slr_${randomUUID()}`,
      orgId: ctx.orgId,
      siteId,
      text: text.trim(),
      source: 'manual',
      createdBy,
    })
    .returning();
  return rule;
}

export async function deleteSiteLearnedRule(ctx: TenantScope, siteId: number, uid: string) {
  await ctx.assertSiteInOrg(siteId);
  const [rule] = await ctx.db
    .update(siteLearnedRules)
    .set({ deletedAt: new Date() })
    .where(
      and(
        eq(siteLearnedRules.orgId, ctx.orgId),
        eq(siteLearnedRules.siteId, siteId),
        eq(siteLearnedRules.uid, uid),
        isNull(siteLearnedRules.deletedAt),
      ),
    )
    .returning();
  if (!rule) throw new TenantError(404, 'learned_rule_not_found', 'Rule not found.');
  return rule;
}
