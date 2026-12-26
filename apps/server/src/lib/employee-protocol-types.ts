import { z } from 'zod';

const uidSchema = z.string().trim().min(1).max(120);

export const mikaDecisionOptionActionSchema = z
  .object({
    siteId: z.number().int().positive().optional(),
    sendMailThreadId: z.number().int().positive().optional(),
    sendMailDraftId: z.number().int().positive().optional(),
    archiveMailThreadId: z.number().int().positive().optional(),
    approveWorkCardUid: uidSchema.optional(),
    publishXPostUid: z.string().trim().min(1).max(120).optional(),
    runTaskUid: z.string().trim().min(1).max(120).optional(),
  })
  .strict();

export const mikaDecisionOptionSchema = z
  .object({
    label: z.string().trim().min(1).max(240),
    description: z.string().trim().max(500).optional(),
    action: mikaDecisionOptionActionSchema.optional(),
  })
  .strict();

export const mikaDecisionCardSchema = z
  .object({
    question: z.string().trim().min(1).max(500),
    options: z.array(mikaDecisionOptionSchema).min(1).max(6),
    allowCustom: z.boolean().optional(),
  })
  .strict();

export type MikaDecisionOptionAction = z.infer<typeof mikaDecisionOptionActionSchema>;
export type MikaDecisionOption = z.infer<typeof mikaDecisionOptionSchema>;
export type MikaDecisionCard = z.infer<typeof mikaDecisionCardSchema>;

export const MIKA_DECISION_OPEN_TAG = '<mika-decision>';
export const MIKA_DECISION_CLOSE_TAG = '</mika-decision>';

/** Validate and serialize an interactive decision card block for inbox thread entries. */
export function formatMikaDecisionBlock(card: MikaDecisionCard): string {
  const validated = mikaDecisionCardSchema.parse(card);
  return `${MIKA_DECISION_OPEN_TAG}${JSON.stringify(validated)}${MIKA_DECISION_CLOSE_TAG}`;
}

/** Customer revenue, analytics, and history dossier attached to inbox threads. */
export type ReasoningCustomerDossier = {
  email: string;
  revenue: {
    netRevenueCents: number;
    grossRevenueCents: number;
    refundedCents: number;
    chargeCount: number;
    subscription: {
      status: string;
      planAmountCents: number | null;
      planInterval: string | null;
      mrrCents: number | null;
      currentPeriodEnd: string | null;
    } | null;
    recentCharges: Array<{
      stripeChargeId: string;
      amountCents: number;
      currency: string;
      status: string;
      productType: string | null;
      capturedAt: string;
    }>;
  };
  analytics: {
    totalSessions: number;
    totalPageViews: number;
    firstSeenAt: string | null;
    lastSeenAt: string | null;
    country: string | null;
    city: string | null;
    device: string | null;
    acquisition: {
      utmSource: string | null;
      utmMedium: string | null;
      utmCampaign: string | null;
      referrerDomain: string | null;
      landingPath: string | null;
    };
    recentPages: Array<{
      pathname: string;
      timestamp: string;
    }>;
    recentEvents: Array<{
      name: string;
      pathname: string | null;
      timestamp: string;
    }>;
  };
  relatedThreads: Array<{
    id: number;
    subject: string | null;
    status: string;
    lastMessageAt: string;
    hasPendingDraft: boolean;
  }>;
  linkedTasks: Array<{
    uid: string;
    taskKey?: string;
    kind: string;
    status: string;
    priority: string;
    title: string;
    dueAt: string | null;
  }>;
};

export type PreviewSeo = {
  title: string;
  metaDescription: string;
  h1: string;
  canonical: string;
  robotsMeta: string;
  hreflangCount: number;
  textChars: number;
};

export type PreviewReceipt = {
  status: 'captured' | 'unavailable';
  reason?: string;
  detail?: string;
  bytes?: number;
  files?: number;
  seo?: PreviewSeo;
};

/** Retained coding work card contract used by TenantDB organic-work delegations. */
export type CodingWorkCard = {
  schemaVersion: 1;
  runId: string;
  workCardUid: string;
  objective: string;
  authorityGuard?: {
    complete: boolean;
    linkedPages: string[];
  };
  whyNow: string;
  repository: {
    url: string;
    ref: string;
    refType: 'branch' | 'commit';
  };
  referenceRef?: string;
  changeMode: 'modify' | 'create_single_file';
  allowedSurface: string[];
  companionSurface?: string[];
  forbiddenSurface: string[];
  acceptance: string[];
  verificationCommands: string[];
  model: string;
  preview?: {
    pagePath: string;
    port: number;
    uploadUrl: string;
    maxBytes: number;
  };
  limits: {
    maxTurns: number;
    maxBudgetUsd: number;
    wallClockSeconds: number;
    commandSeconds: number;
    maxPatchBytes: number;
    maxOutputBytes: number;
  };
};

export type CommandReceipt = {
  command: string;
  kind: 'task' | 'diff_check';
  exitCode: number;
  outputBytes: number;
  outputSha256: string;
  outputPreview: string;
};

/** Retained coding execution receipt contract used by TenantDB organic-work delegations. */
export type CodingExecutionReceipt = {
  schemaVersion: 1;
  runId: string;
  workCardUid: string;
  provider: 'daytona';
  status: 'succeeded' | 'failed' | 'timed_out' | 'refused';
  failureCode: string | null;
  startedAt: string;
  finishedAt: string;
  wallClockMs: number;
  sandbox: {
    id: string | null;
    created: boolean;
    secretPlaceholderVerified: boolean;
    unauthorizedEgressBlocked: boolean;
    cleanupAttempted: boolean;
    cleanupConfirmed: boolean;
  };
  repository: {
    url: string;
    requestedRef: string;
    baseCommit: string | null;
    headCommit: string | null;
    changedFiles: string[];
  };
  change: {
    patch: string | null;
    patchBytes: number;
    patchSha256: string | null;
    allowedSurfaceVerified: boolean;
    changeModeVerified: boolean;
    diffCheckPassed: boolean;
  };
  agent: {
    model: string;
    subtype: string | null;
    sessionId: string | null;
    turns: number;
    estimatedCostUsd: number;
    inputTokens?: number;
    outputTokens?: number;
    cacheReadTokens?: number;
    stopReason: string | null;
  };
  verification: CommandReceipt[];
  preview?: PreviewReceipt;
  reflection: {
    frictionCodes: string[];
    lesson: string;
  };
};

export const reasoningRunModes = [
  'seo_onboarding',
  'calendar_workday',
  'seo_research',
  'seo_action',
  'general',
] as const;
export const reasoningRunModeSchema = z.enum(reasoningRunModes);
export type ReasoningRunMode = z.infer<typeof reasoningRunModeSchema>;

export const SEO_ONBOARDING_OBJECTIVE_PREFIX = 'Build the first evidence-backed SEO Calendar';
export const SEO_ONBOARDING_REPORT_OBJECTIVE_PREFIX =
  'Author the first opportunity report from the evidence already gathered for this Product.';
export const LEGACY_SEVEN_DAY_SEO_ONBOARDING_OBJECTIVE_PREFIX =
  'Build the first evidence-backed seven-day SEO Calendar';
export const SEO_CALENDAR_WORKDAY_OBJECTIVE_PREFIX =
  "Revalidate today's scheduled SEO job for this Product.";

export function isSeoOnboardingObjective(objective: string): boolean {
  return (
    objective.startsWith(SEO_ONBOARDING_OBJECTIVE_PREFIX) ||
    objective.startsWith(LEGACY_SEVEN_DAY_SEO_ONBOARDING_OBJECTIVE_PREFIX)
  );
}

export function reasoningRunModeFor(
  objective: string,
  explicitMode?: ReasoningRunMode | null,
): ReasoningRunMode {
  if (explicitMode) return explicitMode;
  if (isSeoOnboardingObjective(objective)) return 'seo_onboarding';
  if (objective.startsWith(SEO_CALENDAR_WORKDAY_OBJECTIVE_PREFIX)) return 'calendar_workday';
  return 'general';
}

export function reasoningRunModeForRow(row: {
  mode?: string | null;
  input_summary?: string | null;
}): ReasoningRunMode {
  if (row.mode) return row.mode as ReasoningRunMode;
  return reasoningRunModeFor(String(row.input_summary ?? ''));
}

export function translationRunAllowsContentCreation(row: {
  workflow_type: string;
  mode?: string | null;
  input_summary?: string | null;
  untrusted_touched: boolean;
}): boolean {
  return (
    row.workflow_type === 'employee_thread_reasoning' &&
    reasoningRunModeForRow(row) === 'general' &&
    row.untrusted_touched === false
  );
}

const translationUid = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_-]{2,119}$/);
export const translationLocaleSchema = z.enum([
  'zh-CN',
  'ja',
  'de',
  'es',
  'ko',
  'fr',
  'pt-BR',
  'it',
  'ru',
  'hi',
]);
const translationLocale = translationLocaleSchema;
const translationSiteId = z.number().int().positive();
const translationRef = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_:-]{2,199}$/);
const secretBearingKey =
  /(?:secret|password|passwd|credential|access[_-]?token|refresh[_-]?token|api[_-]?key|private[_-]?key)/i;
const translationGlossary = z
  .record(z.string().trim().min(1).max(100), z.string().trim().min(1).max(300))
  .refine((value) => Object.keys(value).length <= 100, 'Glossary exceeds 100 terms')
  .refine(
    (value) => Object.keys(value).every((key) => !secretBearingKey.test(key)),
    'Secret-bearing glossary key',
  );
export const translationContextSchema = z
  .object({
    product: z.string().trim().min(1).max(1_000).optional(),
    glossary: translationGlossary.optional(),
    style: z.string().trim().min(1).max(1_000).optional(),
    intent: z.string().trim().min(1).max(2_000).optional(),
    policy: z.string().trim().min(1).max(1_000).optional(),
    sourceRevision: z.string().trim().min(1).max(200).optional(),
  })
  .strict()
  .refine(
    (value) => Buffer.byteLength(JSON.stringify(value), 'utf8') <= 16 * 1024,
    'Translation context exceeds 16 KiB',
  );

export const translationSubmitSchema = z
  .object({
    targetSiteId: translationSiteId,
    source: z.record(z.string(), z.unknown()),
    context: translationContextSchema.optional(),
    sourceLocale: z.literal('en'),
    targetLocales: z
      .array(translationLocale)
      .min(1)
      .max(10)
      .refine((values) => new Set(values).size === values.length, 'Duplicate target locale'),
    adapterVersion: z.enum(['arcops-pseo-v1', 'partner-pseo-v1']),
    requestKey: translationUid.min(8).max(100),
  })
  .strict()
  .superRefine((value, ctx) => {
    if (
      value.adapterVersion === 'arcops-pseo-v1' &&
      value.targetLocales.some((tag) => !['zh-CN', 'ja', 'de', 'es'].includes(tag))
    ) {
      ctx.addIssue({
        code: 'custom',
        path: ['targetLocales'],
        message: 'Unsupported locale for Arcops adapter',
      });
    }
  });

const translationLeasedRun = z.object({
  schemaVersion: z.literal(1),
  action: z.literal('translate_content'),
  runUid: translationUid,
  workerId: translationUid,
  leaseToken: z.string().regex(/^[a-f0-9]{64}$/),
});

export const reasoningTranslateContentRequestSchema = translationLeasedRun
  .extend({
    operation: z.enum(['submit', 'status', 'cancel', 'retry']),
    submission: translationSubmitSchema.optional(),
    jobUid: translationUid.optional(),
    currentSource: z.record(z.string(), z.unknown()).optional(),
    currentContext: translationContextSchema.optional(),
    draftLocale: translationLocale.optional(),
  })
  .strict()
  .superRefine((value, ctx) => {
    if (
      value.operation === 'submit'
        ? value.submission === undefined || value.jobUid !== undefined
        : value.jobUid === undefined || value.submission !== undefined
    ) {
      ctx.addIssue({ code: 'custom', message: 'Invalid translation operation payload' });
    }
    if (
      (value.currentSource !== undefined && value.operation !== 'status') ||
      (value.currentContext !== undefined && value.currentSource === undefined)
    )
      ctx.addIssue({
        code: 'custom',
        message: 'Current source is only valid for a status freshness check',
      });
    if (
      value.draftLocale !== undefined &&
      (value.operation !== 'status' ||
        value.currentSource === undefined ||
        value.currentContext === undefined)
    )
      ctx.addIssue({
        code: 'custom',
        message: 'Draft retrieval requires current source and context',
      });
  });

const translationLanguage = z
  .object({
    locale: translationLocale,
    state: z.enum(['queued', 'running', 'blocked', 'succeeded', 'failed', 'canceled']),
    sourceRelationship: z.enum(['fresh', 'stale', 'unknown']),
    linguisticReview: z.literal('not_reviewed'),
    resultRef: translationRef.nullable(),
    errorCode: z
      .string()
      .regex(/^[a-z0-9_]{2,100}$/)
      .nullable(),
  })
  .strict();

export const reasoningTranslateContentResponseSchema = z
  .object({
    schemaVersion: z.literal(1),
    jobUid: translationUid,
    state: z.enum(['queued', 'running', 'blocked', 'completed', 'partial', 'failed', 'canceled']),
    sourceHash: z.string().regex(/^[a-f0-9]{64}$/),
    targetSiteId: translationSiteId,
    freshnessBasis: z.literal('caller_snapshot').nullable(),
    applicationRequiresAuthoritativeCheck: z.literal(true),
    languages: z.array(translationLanguage).max(10),
    lastHeartbeatAt: z.string().datetime().nullable(),
    nextRetryAt: z.string().datetime().nullable(),
    blockedReason: z
      .string()
      .regex(/^[a-z0-9_]{2,100}$/)
      .nullable(),
    draft: z
      .object({
        locale: translationLocale,
        record: z.record(z.string(), z.unknown()),
        sourceHash: z.string().regex(/^[a-f0-9]{64}$/),
        sourceRelationship: z.literal('fresh'),
        freshnessBasis: z.literal('caller_snapshot'),
        applicationRequiresAuthoritativeCheck: z.literal(true),
        linguisticReview: z.literal('not_reviewed'),
      })
      .strict()
      .optional(),
  })
  .strict()
  .superRefine((value, ctx) => {
    if (
      value.languages.some(
        (language) =>
          (language.sourceRelationship === 'unknown') !== (value.freshnessBasis === null),
      ) ||
      (value.draft !== undefined &&
        (value.freshnessBasis !== 'caller_snapshot' ||
          value.languages.every(
            (language) =>
              language.locale !== value.draft!.locale ||
              language.sourceRelationship !== 'fresh' ||
              language.state !== 'succeeded',
          )))
    ) {
      ctx.addIssue({ code: 'custom', message: 'Inconsistent caller snapshot relationship' });
    }
  });

export type ReasoningTranslateContentRequest = z.infer<
  typeof reasoningTranslateContentRequestSchema
>;
