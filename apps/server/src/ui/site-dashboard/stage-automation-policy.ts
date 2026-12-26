import { QueryRequestError } from '@/ui/query-request';

export type AutomationMode = 'automatic' | 'manual';
export type AutomationSurface = 'scheduled_start' | 'calendar_workday' | 'discovery' | 'onboarding';

export type StageAutomationForm = Record<AutomationSurface, AutomationMode>;
export type StageAutomationPolicy = {
  schemaVersion: 1;
  surfaces: Record<AutomationSurface, { mode: AutomationMode }>;
};

export const AUTOMATION_SURFACES: Array<{
  key: AutomationSurface;
  label: string;
  description: string;
}> = [
  {
    key: 'scheduled_start',
    label: 'Scheduled Calendar starts',
    description: 'Allow the Calendar sweeper to start due planned jobs.',
  },
  {
    key: 'calendar_workday',
    label: 'Calendar workday research',
    description: 'Allow daily provider research for planned Calendar items.',
  },
  {
    key: 'discovery',
    label: 'Organic discovery',
    description: 'Allow automation to materialize new opportunities.',
  },
  {
    key: 'onboarding',
    label: 'Daily SEO onboarding',
    description: 'Allow the daily SEO onboarding automation surface.',
  },
];

export const ALL_AUTOMATIC: StageAutomationForm = {
  scheduled_start: 'automatic',
  calendar_workday: 'automatic',
  discovery: 'automatic',
  onboarding: 'automatic',
};

function isMode(value: unknown): value is AutomationMode {
  return value === 'automatic' || value === 'manual';
}

export function stageAutomationFormState(policy: unknown): {
  form: StageAutomationForm;
  source: 'unset' | 'configured' | 'malformed';
} {
  if (policy === null || policy === undefined) return { form: ALL_AUTOMATIC, source: 'unset' };
  if (typeof policy !== 'object' || policy === null) {
    return { form: ALL_AUTOMATIC, source: 'malformed' };
  }
  if ((policy as { schemaVersion?: unknown }).schemaVersion !== 1) {
    return { form: ALL_AUTOMATIC, source: 'malformed' };
  }
  const surfaces = (policy as { surfaces?: unknown }).surfaces;
  if (typeof surfaces !== 'object' || surfaces === null) {
    return { form: ALL_AUTOMATIC, source: 'malformed' };
  }
  const form = { ...ALL_AUTOMATIC };
  for (const { key } of AUTOMATION_SURFACES) {
    const mode = (surfaces as Record<string, unknown>)[key];
    if (typeof mode !== 'object' || mode === null || !isMode((mode as { mode?: unknown }).mode)) {
      return { form: ALL_AUTOMATIC, source: 'malformed' };
    }
    form[key] = (mode as { mode: AutomationMode }).mode;
  }
  return { form, source: 'configured' };
}

export function stageAutomationPolicyPayload(form: StageAutomationForm): StageAutomationPolicy {
  return {
    schemaVersion: 1,
    surfaces: {
      scheduled_start: { mode: form.scheduled_start },
      calendar_workday: { mode: form.calendar_workday },
      discovery: { mode: form.discovery },
      onboarding: { mode: form.onboarding },
    },
  };
}

export function stageAutomationFormDirty(
  current: StageAutomationForm,
  initial: StageAutomationForm,
): boolean {
  return AUTOMATION_SURFACES.some(({ key }) => current[key] !== initial[key]);
}

export function stageAutomationErrorMessage(error: unknown): string {
  if (!(error instanceof QueryRequestError)) {
    return error instanceof Error ? error.message : 'Arcops could not save automation policy.';
  }
  if (error.status === 400) return 'The automation policy is invalid. Review each surface.';
  if (error.status === 403) return 'Only workspace owners and admins can change automation policy.';
  return error.message;
}
