import { sql } from 'drizzle-orm';
import { z } from 'zod';

export const STAGE_AUTOMATION_SURFACES = [
  'scheduled_start',
  'calendar_workday',
  'discovery',
  'onboarding',
] as const;

export type StageAutomationSurface = (typeof STAGE_AUTOMATION_SURFACES)[number];
export type StageAutomationMode = 'automatic' | 'manual';

const surfaceSchema = z.object({ mode: z.enum(['automatic', 'manual']) });

export const stageAutomationPolicySchema = z.object({
  schemaVersion: z.literal(1),
  surfaces: z.object({
    scheduled_start: surfaceSchema,
    calendar_workday: surfaceSchema,
    discovery: surfaceSchema,
    onboarding: surfaceSchema,
  }),
});

export type StageAutomationPolicy = z.infer<typeof stageAutomationPolicySchema>;

export const DEFAULT_STAGE_AUTOMATION_POLICY: StageAutomationPolicy = {
  schemaVersion: 1,
  surfaces: {
    scheduled_start: { mode: 'automatic' },
    calendar_workday: { mode: 'automatic' },
    discovery: { mode: 'automatic' },
    onboarding: { mode: 'automatic' },
  },
};

export function resolveStageAutomationDocument(value: unknown): StageAutomationPolicy {
  const parsed = stageAutomationPolicySchema.safeParse(value);
  return parsed.success ? parsed.data : DEFAULT_STAGE_AUTOMATION_POLICY;
}

type StageAutomationReader = {
  readStageAutomationPolicy?: (siteId: number) => Promise<unknown>;
  execute?: (query: ReturnType<typeof sql>) => Promise<unknown>;
};

export async function resolveStageAutomation(
  tdb: StageAutomationReader,
  siteId: number,
): Promise<StageAutomationPolicy> {
  if (tdb.readStageAutomationPolicy) {
    return resolveStageAutomationDocument(await tdb.readStageAutomationPolicy(siteId));
  }
  if (!tdb.execute) return DEFAULT_STAGE_AUTOMATION_POLICY;
  const rows = (await tdb.execute(sql`
    SELECT stage_automation_json
    FROM site_agent_policies
    WHERE site_id = ${siteId}
    LIMIT 1
  `)) as Array<{ stage_automation_json: unknown }>;
  return resolveStageAutomationDocument(rows[0]?.stage_automation_json);
}

export function stageAutomationMode(
  policy: StageAutomationPolicy,
  surface: StageAutomationSurface,
): StageAutomationMode {
  return policy.surfaces[surface].mode;
}

export function blocksNewAutomatedClaim(input: {
  mode: StageAutomationMode;
  trigger: 'manual' | 'schedule';
  hasExistingWork: boolean;
}): boolean {
  return input.trigger === 'schedule' && !input.hasExistingWork && input.mode === 'manual';
}

export function blocksAutomatedSurface(input: {
  mode: StageAutomationMode;
  trigger: 'automatic' | 'human';
}): boolean {
  return input.trigger === 'automatic' && input.mode === 'manual';
}
