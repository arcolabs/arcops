/**
 * Provision (or idempotently re-seed) the store-reviewer password account and
 * demo workspace (`arcops-reviewer-demo`) with two realistic non-PII products:
 *   - ClipForge (`clipforge.app`)
 *   - FormPulse (`formpulse.io`)
 *
 * Usage:
 *   bun apps/server/scripts/provision-reviewer.ts \
 *     [--email reviewer@arcops.cc] \
 *     [--password <pw>] \
 *     [--write-env] \
 *     [--env-file ~/.config/arcops/reviewer.env]
 *
 * Safety invariants:
 *   - Password is NEVER written to stdout, stderr, or logs.
 *   - Only `arcops-reviewer-demo` and its owned sites are mutated.
 *   - Uses `platform_product_access_grants` (`complimentary`, 365d) instead of
 *     fake Stripe rows in `platform_product_entitlements` so
 *     `[Platform Billing Reconcile]` stays clean.
 */

import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { chmodSync, mkdirSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { and, eq, inArray, isNull, sql } from 'drizzle-orm';

const DEFAULT_EMAIL = 'reviewer@arcops.cc';
const DEFAULT_ENV_FILE = path.join(os.homedir(), '.config', 'arcops', 'reviewer.env');
const REVIEWER_NAME = 'Arcops Reviewer';
const REVIEWER_USER_ID = '00000000-0000-4000-8000-00000000a002';
const REVIEWER_ORG_ID = '00000000-0000-4000-8000-00000000a001';
const REVIEWER_ORG_SLUG = 'arcops-reviewer-demo';
const REVIEWER_ORG_NAME = 'Arcops Demo Studio';
const REVIEWER_MIGRATION_MARKER = 'provision-reviewer';
const REVIEWER_ORG_METADATA_MARKER = '_arcops_reviewer_demo';
const DAY_MS = 24 * 60 * 60 * 1_000;

function expandHome(filePath: string): string {
  if (filePath === '~') return os.homedir();
  if (filePath.startsWith('~/')) return path.join(os.homedir(), filePath.slice(2));
  return filePath;
}

function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

function utcDateKey(date: Date): string {
  return date.toISOString().slice(0, 10);
}

function daysAgo(now: Date, days: number, hoursOffset = 0): Date {
  return new Date(now.getTime() - days * DAY_MS + hoursOffset * 60 * 60 * 1_000);
}

function envQuote(value: string): string {
  if (/^[A-Za-z0-9_./:@+-]+$/.test(value)) return value;
  return `'${value.replace(/'/g, "'\\''")}'`;
}

function writeReviewerEnvFile(envFilePath: string, email: string, password: string): string {
  const resolved = path.resolve(expandHome(envFilePath));
  mkdirSync(path.dirname(resolved), { recursive: true, mode: 0o700 });
  const content = [
    `ARCOPS_REVIEWER_EMAIL=${envQuote(email)}`,
    `ARCOPS_REVIEWER_PASSWORD=${envQuote(password)}`,
    '',
  ].join('\n');
  writeFileSync(resolved, content, { encoding: 'utf8', mode: 0o600 });
  chmodSync(resolved, 0o600);
  return resolved;
}

type DemoSiteSpec = {
  domain: string;
  name: string;
  tagline: string;
  oneLiner: string;
  descriptionShort: string;
  descriptionLong: string;
  category: string;
  startingPriceUsd: string;
  targetAudience: string;
  keyFeatures: string[];
  foundedYear: number;
  baseDailyVisitors: number;
  pages: string[];
  queries: Array<{
    query: string;
    page: string;
    baseImpressions: number;
    ctr: number;
    position: number;
    prevClicksRatio: number;
  }>;
  customers: Array<{
    key: string;
    email: string;
    planCents: number;
    interval: 'month' | 'year';
    utmSource: string;
    utmMedium: string;
    utmCampaign: string;
    referrer: string;
    landingPath: string;
    daysOld: number;
    status: 'active' | 'canceled';
  }>;
  refundCustomerIndex?: number;
};

const DEMO_SITES: readonly DemoSiteSpec[] = [
  {
    domain: 'clipforge.app',
    name: 'ClipForge',
    tagline: 'Turn long-form podcasts into publish-ready clips in minutes',
    oneLiner:
      'Automated chapter detection, reframing, and animated captions for podcast teams and video creators.',
    descriptionShort:
      'ClipForge ingests long-form YouTube and podcast recordings, detects high-retention hooks, and exports vertical clips with brand presets.',
    descriptionLong:
      'ClipForge helps creator studios and B2B podcast teams repurpose weekly episodes into vertical short-form clips with automated speaker framing, accurate multilingual subtitles, and team review links.',
    category: 'Video & Creator Tools',
    startingPriceUsd: '29.00',
    targetAudience: 'Podcast producers, YouTube studios, and B2B content teams',
    keyFeatures: [
      'Automatic speaker framing for 9:16 exports',
      'Word-level caption styling and brand templates',
      'Direct YouTube URL ingestion and team review links',
      'Webhook notifications for completed batch renders',
    ],
    foundedYear: 2025,
    baseDailyVisitors: 26,
    pages: ['/', '/pricing', '/templates/podcast-clips', '/docs/quickstart', '/compare/opus-clip'],
    queries: [
      {
        query: 'ai podcast clip generator',
        page: 'https://clipforge.app/templates/podcast-clips',
        baseImpressions: 420,
        ctr: 0.048,
        position: 5.4,
        prevClicksRatio: 0.84,
      },
      {
        query: 'repurpose youtube video into shorts',
        page: 'https://clipforge.app/',
        baseImpressions: 510,
        ctr: 0.056,
        position: 4.1,
        prevClicksRatio: 0.78,
      },
      {
        query: 'clipforge vs opus clip',
        page: 'https://clipforge.app/compare/opus-clip',
        baseImpressions: 190,
        ctr: 0.095,
        position: 2.3,
        prevClicksRatio: 0.72,
      },
      {
        query: 'automatic vertical video captions',
        page: 'https://clipforge.app/templates/podcast-clips',
        baseImpressions: 340,
        ctr: 0.031,
        position: 8.6,
        prevClicksRatio: 1.12,
      },
      {
        query: 'batch video clipping api',
        page: 'https://clipforge.app/docs/quickstart',
        baseImpressions: 145,
        ctr: 0.062,
        position: 4.9,
        prevClicksRatio: 0.88,
      },
      {
        query: 'podcast shorts workflow for agencies',
        page: 'https://clipforge.app/pricing',
        baseImpressions: 130,
        ctr: 0.041,
        position: 7.2,
        prevClicksRatio: 0.91,
      },
    ],
    customers: [
      {
        key: 'cf_01',
        email: 'maya.chen@example.com',
        planCents: 4900,
        interval: 'month',
        utmSource: 'google',
        utmMedium: 'organic',
        utmCampaign: 'podcast-clips-seo',
        referrer: 'google.com',
        landingPath: '/templates/podcast-clips',
        daysOld: 27,
        status: 'active',
      },
      {
        key: 'cf_02',
        email: 'david.park@example.com',
        planCents: 9900,
        interval: 'month',
        utmSource: 'producthunt',
        utmMedium: 'launch',
        utmCampaign: 'spring-launch',
        referrer: 'producthunt.com',
        landingPath: '/',
        daysOld: 24,
        status: 'active',
      },
      {
        key: 'cf_03',
        email: 'hannah.lee@example.com',
        planCents: 4900,
        interval: 'month',
        utmSource: 'x',
        utmMedium: 'social',
        utmCampaign: 'creator-changelog',
        referrer: 'x.com',
        landingPath: '/pricing',
        daysOld: 21,
        status: 'active',
      },
      {
        key: 'cf_04',
        email: 'omar.farooq@example.com',
        planCents: 9900,
        interval: 'month',
        utmSource: 'google',
        utmMedium: 'organic',
        utmCampaign: 'compare-opus',
        referrer: 'google.com',
        landingPath: '/compare/opus-clip',
        daysOld: 18,
        status: 'active',
      },
      {
        key: 'cf_05',
        email: 'chloe.martin@example.com',
        planCents: 2900,
        interval: 'month',
        utmSource: 'newsletter',
        utmMedium: 'email',
        utmCampaign: 'podcast-weekly',
        referrer: 'substack.com',
        landingPath: '/templates/podcast-clips',
        daysOld: 15,
        status: 'active',
      },
      {
        key: 'cf_06',
        email: 'lucas.silva@example.com',
        planCents: 4900,
        interval: 'month',
        utmSource: 'github',
        utmMedium: 'referral',
        utmCampaign: 'awesome-video',
        referrer: 'github.com',
        landingPath: '/docs/quickstart',
        daysOld: 12,
        status: 'active',
      },
      {
        key: 'cf_07',
        email: 'priya.nair@example.com',
        planCents: 9900,
        interval: 'month',
        utmSource: 'google',
        utmMedium: 'organic',
        utmCampaign: 'podcast-clips-seo',
        referrer: 'google.com',
        landingPath: '/',
        daysOld: 9,
        status: 'active',
      },
      {
        key: 'cf_08',
        email: 'noah.weber@example.com',
        planCents: 4900,
        interval: 'month',
        utmSource: 'producthunt',
        utmMedium: 'launch',
        utmCampaign: 'spring-launch',
        referrer: 'producthunt.com',
        landingPath: '/pricing',
        daysOld: 6,
        status: 'active',
      },
      {
        key: 'cf_09',
        email: 'sofia.garcia@example.com',
        planCents: 2900,
        interval: 'month',
        utmSource: 'x',
        utmMedium: 'social',
        utmCampaign: 'creator-changelog',
        referrer: 'x.com',
        landingPath: '/',
        daysOld: 4,
        status: 'active',
      },
      {
        key: 'cf_10',
        email: 'ethan.brooks@example.com',
        planCents: 4900,
        interval: 'month',
        utmSource: 'google',
        utmMedium: 'organic',
        utmCampaign: 'compare-opus',
        referrer: 'google.com',
        landingPath: '/compare/opus-clip',
        daysOld: 2,
        status: 'active',
      },
      {
        key: 'cf_11',
        email: 'claire.bennett@example.com',
        planCents: 4900,
        interval: 'month',
        utmSource: 'newsletter',
        utmMedium: 'email',
        utmCampaign: 'podcast-weekly',
        referrer: 'substack.com',
        landingPath: '/pricing',
        daysOld: 19,
        status: 'canceled',
      },
    ],
    refundCustomerIndex: 10,
  },
  {
    domain: 'formpulse.io',
    name: 'FormPulse',
    tagline: 'Conversion forms with built-in lead routing and field drop-off',
    oneLiner:
      'Embed fast multi-step forms with instant Notion, Slack, and CRM routing plus field-level analytics.',
    descriptionShort:
      'FormPulse gives SaaS marketing teams lightweight multi-step forms, spam filtering, and field-level drop-off analytics without bloated scripts.',
    descriptionLong:
      'FormPulse helps indie SaaS and B2B marketing teams capture qualified leads with fast multi-step forms, conditional routing to Slack and Notion, and clear step-by-step completion analytics.',
    category: 'Marketing & Lead Capture',
    startingPriceUsd: '19.00',
    targetAudience: 'Indie SaaS founders and B2B growth marketers',
    keyFeatures: [
      'Sub-12KB embeddable multi-step forms',
      'Field-level abandonment and conversion analytics',
      'Native Notion, Slack, and webhook lead routing',
      'Built-in spam protection without CAPTCHA friction',
    ],
    foundedYear: 2025,
    baseDailyVisitors: 16,
    pages: ['/', '/pricing', '/templates/waitlist', '/integrations/notion', '/docs/webhooks'],
    queries: [
      {
        query: 'lightweight multi step form builder',
        page: 'https://formpulse.io/',
        baseImpressions: 290,
        ctr: 0.052,
        position: 4.8,
        prevClicksRatio: 0.86,
      },
      {
        query: 'form to notion webhook integration',
        page: 'https://formpulse.io/integrations/notion',
        baseImpressions: 240,
        ctr: 0.068,
        position: 3.4,
        prevClicksRatio: 0.79,
      },
      {
        query: 'saas waitlist form analytics',
        page: 'https://formpulse.io/templates/waitlist',
        baseImpressions: 175,
        ctr: 0.044,
        position: 6.3,
        prevClicksRatio: 0.92,
      },
      {
        query: 'form field drop off tracking',
        page: 'https://formpulse.io/pricing',
        baseImpressions: 155,
        ctr: 0.039,
        position: 7.1,
        prevClicksRatio: 0.95,
      },
    ],
    customers: [
      {
        key: 'fp_01',
        email: 'elena.rossi@example.com',
        planCents: 3900,
        interval: 'month',
        utmSource: 'google',
        utmMedium: 'organic',
        utmCampaign: 'notion-forms',
        referrer: 'google.com',
        landingPath: '/integrations/notion',
        daysOld: 25,
        status: 'active',
      },
      {
        key: 'fp_02',
        email: 'liam.oconnor@example.com',
        planCents: 1900,
        interval: 'month',
        utmSource: 'github',
        utmMedium: 'referral',
        utmCampaign: 'indie-tools',
        referrer: 'github.com',
        landingPath: '/docs/webhooks',
        daysOld: 20,
        status: 'active',
      },
      {
        key: 'fp_03',
        email: 'amara.okafor@example.com',
        planCents: 3900,
        interval: 'month',
        utmSource: 'x',
        utmMedium: 'social',
        utmCampaign: 'waitlist-templates',
        referrer: 'x.com',
        landingPath: '/templates/waitlist',
        daysOld: 14,
        status: 'active',
      },
      {
        key: 'fp_04',
        email: 'kenji.tanaka@example.com',
        planCents: 3900,
        interval: 'month',
        utmSource: 'google',
        utmMedium: 'organic',
        utmCampaign: 'notion-forms',
        referrer: 'google.com',
        landingPath: '/',
        daysOld: 8,
        status: 'active',
      },
      {
        key: 'fp_05',
        email: 'rachel.stein@example.com',
        planCents: 1900,
        interval: 'month',
        utmSource: 'newsletter',
        utmMedium: 'email',
        utmCampaign: 'saas-digest',
        referrer: 'news.ycombinator.com',
        landingPath: '/pricing',
        daysOld: 3,
        status: 'active',
      },
    ],
  },
];

const COUNTRIES = [
  { country: 'US', city: 'San Francisco', continent: 'NA' },
  { country: 'US', city: 'New York', continent: 'NA' },
  { country: 'GB', city: 'London', continent: 'EU' },
  { country: 'DE', city: 'Berlin', continent: 'EU' },
  { country: 'CA', city: 'Toronto', continent: 'NA' },
  { country: 'SG', city: 'Singapore', continent: 'AS' },
  { country: 'AU', city: 'Sydney', continent: 'OC' },
  { country: 'FR', city: 'Paris', continent: 'EU' },
] as const;

const REFERRERS = [
  {
    referrer: 'https://www.google.com/',
    domain: 'google.com',
    utmSource: 'google',
    utmMedium: 'organic',
    utmCampaign: 'brand-search',
  },
  {
    referrer: 'https://www.producthunt.com/',
    domain: 'producthunt.com',
    utmSource: 'producthunt',
    utmMedium: 'launch',
    utmCampaign: 'spring-launch',
  },
  {
    referrer: 'https://github.com/',
    domain: 'github.com',
    utmSource: 'github',
    utmMedium: 'referral',
    utmCampaign: 'awesome-list',
  },
  {
    referrer: 'https://x.com/',
    domain: 'x.com',
    utmSource: 'x',
    utmMedium: 'social',
    utmCampaign: 'changelog',
  },
  {
    referrer: 'https://news.ycombinator.com/',
    domain: 'news.ycombinator.com',
    utmSource: 'newsletter',
    utmMedium: 'community',
    utmCampaign: 'show-hn',
  },
  {
    referrer: null,
    domain: null,
    utmSource: null,
    utmMedium: null,
    utmCampaign: null,
  },
] as const;

const BROWSERS = [
  { browser: 'Chrome', os: 'macOS', device: 'desktop' },
  { browser: 'Safari', os: 'macOS', device: 'desktop' },
  { browser: 'Chrome', os: 'Windows', device: 'desktop' },
  { browser: 'Safari', os: 'iOS', device: 'mobile' },
  { browser: 'Firefox', os: 'Linux', device: 'desktop' },
] as const;

async function main(): Promise<void> {
  let args: ReturnType<typeof parseArgs>['values'];
  try {
    ({ values: args } = parseArgs({
      options: {
        email: { type: 'string', default: DEFAULT_EMAIL },
        password: { type: 'string' },
        'write-env': { type: 'boolean', default: false },
        'env-file': { type: 'string', default: DEFAULT_ENV_FILE },
      },
      strict: true,
    }));
  } catch (err) {
    console.error(
      JSON.stringify({
        ok: false,
        error: 'invalid_arguments',
        message: err instanceof Error ? err.message : String(err),
      }),
    );
    process.exit(2);
  }

  const databaseUrl = process.env.DATABASE_URL?.trim() || process.env.PG_URL?.trim();
  if (!databaseUrl) {
    console.error(
      JSON.stringify({
        ok: false,
        error: 'database_url_missing',
        message: 'DATABASE_URL (or PG_URL) must be set.',
      }),
    );
    process.exit(2);
  }
  process.env.DATABASE_URL = databaseUrl;
  if (!process.env.BETTER_AUTH_SECRET?.trim()) {
    process.env.BETTER_AUTH_SECRET = 'provision-reviewer-ephemeral-secret-0001';
  }
  if (!process.env.BETTER_AUTH_URL?.trim()) {
    process.env.BETTER_AUTH_URL = 'https://arcops.cc';
  }

  const email = String(args.email ?? DEFAULT_EMAIL)
    .trim()
    .toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    console.error(JSON.stringify({ ok: false, error: 'invalid_email' }));
    process.exit(2);
  }

  const writeEnv = Boolean(args['write-env']);
  const envFileArg = String(args['env-file'] ?? DEFAULT_ENV_FILE);

  const argPassword =
    typeof args.password === 'string' && args.password.length > 0 ? args.password : null;
  const envPassword =
    typeof process.env.ARCOPS_REVIEWER_PASSWORD === 'string' &&
    process.env.ARCOPS_REVIEWER_PASSWORD.length > 0
      ? process.env.ARCOPS_REVIEWER_PASSWORD
      : null;
  const rawPassword = argPassword ?? envPassword;
  if (!rawPassword && !writeEnv) {
    console.error(
      JSON.stringify({
        ok: false,
        error: 'password_required',
        message:
          'Provide --password, set ARCOPS_REVIEWER_PASSWORD, or pass --write-env to generate and persist a password.',
      }),
    );
    process.exit(2);
  }
  const password = rawPassword ?? randomBytes(18).toString('base64url');
  if (password.length < 12) {
    console.error(
      JSON.stringify({
        ok: false,
        error: 'password_too_short',
        message: 'Reviewer password must be at least 12 characters.',
      }),
    );
    process.exit(2);
  }

  // Dynamic imports after env normalization so src/db/client.ts sees DATABASE_URL.
  const { db } = await import('@/db/client');
  const schema = await import('@/db/schema');
  const { auth } = await import('@/lib/auth');
  const { siteSeoAuditSnapshotSchema } = await import('@/lib/db/site-seo-audit');
  const { formatMikaDraftEnvelope } = await import('@/lib/mika-draft-body');

  const appClient = (
    db as unknown as { $client?: { end: (opts?: { timeout?: number }) => Promise<void> } }
  ).$client;

  try {
    const now = new Date();
    const authCtx = await auth.$context;
    const passwordHash = await authCtx.password.hash(password);

    const result = await db.transaction(async (tx) => {
      // 0. Fail-closed pre-mutation identity guards: never hijack an existing
      // user or organization that was not created by this demo provisioner.
      const [orgByIdRows, orgBySlugRows, userByIdRows, userByEmailRows, legacyUsersByEmail] =
        await Promise.all([
          tx
            .select({
              id: schema.organization.id,
              slug: schema.organization.slug,
              metadata: schema.organization.metadata,
            })
            .from(schema.organization)
            .where(eq(schema.organization.id, REVIEWER_ORG_ID))
            .limit(1),
          tx
            .select({ id: schema.organization.id })
            .from(schema.organization)
            .where(eq(schema.organization.slug, REVIEWER_ORG_SLUG))
            .limit(1),
          tx
            .select({ id: schema.user.id, email: schema.user.email })
            .from(schema.user)
            .where(eq(schema.user.id, REVIEWER_USER_ID))
            .limit(1),
          tx
            .select({ id: schema.user.id })
            .from(schema.user)
            .where(sql`lower(${schema.user.email}) = ${email}`)
            .limit(1),
          tx
            .select({ id: schema.users.id })
            .from(schema.users)
            .where(sql`lower(${schema.users.email}) = ${email}`)
            .limit(1),
        ]);

      if (orgBySlugRows[0] && orgBySlugRows[0].id !== REVIEWER_ORG_ID) {
        throw new Error(
          `reviewer_org_slug_conflict: slug "${REVIEWER_ORG_SLUG}" is already owned by a different organization`,
        );
      }
      if (orgByIdRows[0]) {
        let parsedMeta: Record<string, unknown> | null = null;
        try {
          parsedMeta = orgByIdRows[0].metadata
            ? (JSON.parse(orgByIdRows[0].metadata) as Record<string, unknown>)
            : null;
        } catch {
          parsedMeta = null;
        }
        if (
          orgByIdRows[0].slug !== REVIEWER_ORG_SLUG ||
          parsedMeta?.[REVIEWER_ORG_METADATA_MARKER] !== true
        ) {
          throw new Error(
            'reviewer_org_identity_mismatch: existing organization with REVIEWER_ORG_ID lacks trusted demo marker or expected slug',
          );
        }
      }

      if (userByEmailRows[0] && userByEmailRows[0].id !== REVIEWER_USER_ID) {
        throw new Error(
          'reviewer_email_belongs_to_non_reviewer_user: refusing to overwrite credentials for an existing non-demo user',
        );
      }

      if (userByIdRows[0]) {
        const [memberships, legacyMaps] = await Promise.all([
          tx
            .select({ organizationId: schema.member.organizationId })
            .from(schema.member)
            .where(eq(schema.member.userId, REVIEWER_USER_ID)),
          tx
            .select({
              legacyUserId: schema.legacyUserMap.legacyUserId,
              migrationRun: schema.legacyUserMap.migrationRun,
            })
            .from(schema.legacyUserMap)
            .where(eq(schema.legacyUserMap.betterAuthUserId, REVIEWER_USER_ID)),
        ]);
        if (memberships.some((m) => m.organizationId !== REVIEWER_ORG_ID)) {
          throw new Error(
            'reviewer_user_has_non_demo_membership: refusing to modify user with memberships outside reviewer demo org',
          );
        }
        if (legacyMaps.length !== 1 || legacyMaps[0]?.migrationRun !== REVIEWER_MIGRATION_MARKER) {
          throw new Error(
            'reviewer_user_legacy_map_mismatch: existing reviewer user must have a single trusted provision-reviewer legacy mapping',
          );
        }
        if (legacyUsersByEmail[0] && legacyUsersByEmail[0].id !== legacyMaps[0].legacyUserId) {
          throw new Error(
            'reviewer_legacy_user_conflict: legacy user email belongs to a different legacy identity than REVIEWER_USER_ID',
          );
        }
      }

      if (legacyUsersByEmail[0]) {
        if (!userByIdRows[0]) {
          throw new Error(
            'reviewer_legacy_user_conflict: refusing to adopt an existing legacy user email when REVIEWER_USER_ID does not exist',
          );
        }
        const mappedByLegacy = await tx
          .select({
            betterAuthUserId: schema.legacyUserMap.betterAuthUserId,
            migrationRun: schema.legacyUserMap.migrationRun,
          })
          .from(schema.legacyUserMap)
          .where(eq(schema.legacyUserMap.legacyUserId, legacyUsersByEmail[0].id));
        if (
          mappedByLegacy.length !== 1 ||
          mappedByLegacy[0]?.betterAuthUserId !== REVIEWER_USER_ID ||
          mappedByLegacy[0]?.migrationRun !== REVIEWER_MIGRATION_MARKER
        ) {
          throw new Error(
            'reviewer_legacy_user_conflict: existing legacy user email lacks a trusted provision-reviewer mapping to REVIEWER_USER_ID',
          );
        }
      }

      // 1. Upsert Better Auth reviewer user with fixed REVIEWER_USER_ID
      const baUserId = REVIEWER_USER_ID;
      if (userByIdRows[0]) {
        await tx
          .update(schema.user)
          .set({
            email,
            name: REVIEWER_NAME,
            emailVerified: true,
            updatedAt: now,
          })
          .where(eq(schema.user.id, baUserId));
      } else {
        await tx.insert(schema.user).values({
          id: baUserId,
          email,
          name: REVIEWER_NAME,
          emailVerified: true,
          createdAt: now,
          updatedAt: now,
        });
      }

      // 2. Upsert Better Auth credential account
      const existingCreds = await tx
        .select({ id: schema.account.id })
        .from(schema.account)
        .where(
          and(eq(schema.account.userId, baUserId), eq(schema.account.providerId, 'credential')),
        )
        .limit(1);

      if (existingCreds[0]) {
        await tx
          .update(schema.account)
          .set({
            accountId: baUserId,
            password: passwordHash,
            updatedAt: now,
          })
          .where(eq(schema.account.id, existingCreds[0].id));
      } else {
        await tx.insert(schema.account).values({
          id: randomUUID(),
          accountId: baUserId,
          providerId: 'credential',
          userId: baUserId,
          password: passwordHash,
          createdAt: now,
          updatedAt: now,
        });
      }

      // 3. Upsert legacy `users` + `legacy_user_map` bridge
      const [legacyRow] = await tx
        .insert(schema.users)
        .values({
          email,
          name: REVIEWER_NAME,
          createdAt: now,
          updatedAt: now,
        })
        .onConflictDoUpdate({
          target: schema.users.email,
          set: {
            name: REVIEWER_NAME,
            updatedAt: now,
          },
        })
        .returning({ id: schema.users.id });
      const legacyUserId = legacyRow.id;

      const existingMap = await tx
        .select({ legacyUserId: schema.legacyUserMap.legacyUserId })
        .from(schema.legacyUserMap)
        .where(eq(schema.legacyUserMap.betterAuthUserId, baUserId))
        .limit(1);

      if (!existingMap[0]) {
        await tx
          .insert(schema.legacyUserMap)
          .values({
            legacyUserId,
            betterAuthUserId: baUserId,
            migrationRun: REVIEWER_MIGRATION_MARKER,
            createdAt: now,
          })
          .onConflictDoNothing();
      }

      // 4. Upsert reviewer organization (`arcops-reviewer-demo`) strictly by fixed REVIEWER_ORG_ID
      const orgMetadata = JSON.stringify({
        [REVIEWER_ORG_METADATA_MARKER]: true,
        _arcops_settings: {
          timezone: 'America/Los_Angeles',
          autoReview: true,
          computerExecutionPolicy: 'ask_first',
          customRules: [],
        },
      });

      const orgId = REVIEWER_ORG_ID;
      if (orgByIdRows[0]) {
        await tx
          .update(schema.organization)
          .set({
            name: REVIEWER_ORG_NAME,
            metadata: orgMetadata,
          })
          .where(eq(schema.organization.id, orgId));
      } else {
        await tx.insert(schema.organization).values({
          id: orgId,
          name: REVIEWER_ORG_NAME,
          slug: REVIEWER_ORG_SLUG,
          createdAt: now,
          metadata: orgMetadata,
        });
      }

      // 5. Upsert owner membership
      const existingMember = await tx
        .select({ id: schema.member.id })
        .from(schema.member)
        .where(and(eq(schema.member.organizationId, orgId), eq(schema.member.userId, baUserId)))
        .limit(1);

      if (existingMember[0]) {
        await tx
          .update(schema.member)
          .set({ role: 'owner' })
          .where(eq(schema.member.id, existingMember[0].id));
      } else {
        await tx.insert(schema.member).values({
          id: randomUUID(),
          organizationId: orgId,
          userId: baUserId,
          role: 'owner',
          createdAt: now,
        });
      }

      // 6. Upsert the 2 demo sites strictly scoped to `orgId`
      const siteIds: number[] = [];
      const siteMap = new Map<string, number>();

      for (const spec of DEMO_SITES) {
        const [siteRow] = await tx
          .insert(schema.sites)
          .values({
            orgId,
            userId: legacyUserId,
            domain: spec.domain,
            name: spec.name,
            allowedOrigins: `https://${spec.domain}`,
            archivedAt: null,
          })
          .onConflictDoUpdate({
            target: [schema.sites.orgId, schema.sites.domain],
            set: {
              userId: legacyUserId,
              name: spec.name,
              allowedOrigins: `https://${spec.domain}`,
              archivedAt: null,
            },
          })
          .returning({ id: schema.sites.id });
        siteIds.push(siteRow.id);
        siteMap.set(spec.domain, siteRow.id);
      }

      // 7. Reconcile-safe complimentary access grants (365d) — NEVER touch platform_product_entitlements
      const grantStartsAt = new Date(now.getTime() - 60 * 60 * 1_000);
      const grantExpiresAt = new Date(now.getTime() + 365 * DAY_MS);
      for (const siteId of siteIds) {
        const existingGrant = await tx
          .select({ grantUid: schema.platformProductAccessGrants.grantUid })
          .from(schema.platformProductAccessGrants)
          .where(
            and(
              eq(schema.platformProductAccessGrants.orgId, orgId),
              eq(schema.platformProductAccessGrants.siteId, siteId),
              isNull(schema.platformProductAccessGrants.revokedAt),
            ),
          )
          .limit(1);

        if (existingGrant[0]) {
          await tx
            .update(schema.platformProductAccessGrants)
            .set({
              kind: 'complimentary',
              reason: 'Marketplace reviewer demo workspace',
              startsAt: grantStartsAt,
              expiresAt: grantExpiresAt,
              updatedAt: now,
            })
            .where(eq(schema.platformProductAccessGrants.grantUid, existingGrant[0].grantUid));
        } else {
          await tx.insert(schema.platformProductAccessGrants).values({
            grantUid: `pag_${randomUUID()}`,
            siteId,
            orgId,
            kind: 'complimentary',
            reason: 'Marketplace reviewer demo workspace',
            startsAt: grantStartsAt,
            expiresAt: grantExpiresAt,
            createdBy: 'provision-reviewer',
            createdAt: now,
            updatedAt: now,
          });
        }
      }

      // 8. Clear ONLY demo child rows for these 2 sites before deterministic re-seed
      await tx.delete(schema.inboxDrafts).where(inArray(schema.inboxDrafts.siteId, siteIds));
      await tx.delete(schema.inboxMessages).where(inArray(schema.inboxMessages.siteId, siteIds));
      await tx
        .delete(schema.siteGeoCitationGaps)
        .where(inArray(schema.siteGeoCitationGaps.siteId, siteIds));
      await tx
        .delete(schema.siteGeoPromptRuns)
        .where(inArray(schema.siteGeoPromptRuns.siteId, siteIds));
      await tx.delete(schema.siteGeoPrompts).where(inArray(schema.siteGeoPrompts.siteId, siteIds));
      await tx
        .delete(schema.siteGeoReadinessChecks)
        .where(inArray(schema.siteGeoReadinessChecks.siteId, siteIds));
      await tx
        .delete(schema.siteAuthorityPlacements)
        .where(inArray(schema.siteAuthorityPlacements.siteId, siteIds));
      await tx
        .delete(schema.siteAuthoritySnapshots)
        .where(inArray(schema.siteAuthoritySnapshots.siteId, siteIds));
      await tx.delete(schema.inboxThreads).where(inArray(schema.inboxThreads.siteId, siteIds));
      await tx.delete(schema.opsIssues).where(inArray(schema.opsIssues.siteId, siteIds));
      await tx
        .delete(schema.siteLearnedRules)
        .where(inArray(schema.siteLearnedRules.siteId, siteIds));
      await tx
        .delete(schema.siteContextNodes)
        .where(inArray(schema.siteContextNodes.siteId, siteIds));
      await tx
        .delete(schema.growthWorkCards)
        .where(inArray(schema.growthWorkCards.siteId, siteIds));
      await tx
        .delete(schema.organicOpportunities)
        .where(inArray(schema.organicOpportunities.siteId, siteIds));
      await tx.delete(schema.gscPageTrends).where(inArray(schema.gscPageTrends.siteId, siteIds));
      await tx.delete(schema.gscTrends).where(inArray(schema.gscTrends.siteId, siteIds));
      await tx
        .delete(schema.gscDailyQueryPage)
        .where(inArray(schema.gscDailyQueryPage.siteId, siteIds));
      await tx.delete(schema.gscDailyPages).where(inArray(schema.gscDailyPages.siteId, siteIds));
      await tx.delete(schema.gscDaily).where(inArray(schema.gscDaily.siteId, siteIds));
      await tx.delete(schema.gscDailyTotals).where(inArray(schema.gscDailyTotals.siteId, siteIds));
      await tx.delete(schema.stripeRefunds).where(inArray(schema.stripeRefunds.siteId, siteIds));
      await tx.delete(schema.stripeCharges).where(inArray(schema.stripeCharges.siteId, siteIds));
      await tx
        .delete(schema.stripeSubscriptions)
        .where(inArray(schema.stripeSubscriptions.siteId, siteIds));
      await tx
        .delete(schema.stripeCustomers)
        .where(inArray(schema.stripeCustomers.siteId, siteIds));
      await tx.delete(schema.funnels).where(inArray(schema.funnels.siteId, siteIds));
      await tx.delete(schema.campaigns).where(inArray(schema.campaigns.siteId, siteIds));
      await tx.delete(schema.visitorEmails).where(inArray(schema.visitorEmails.siteId, siteIds));
      await tx.delete(schema.events).where(inArray(schema.events.siteId, siteIds));
      await tx.delete(schema.pageViews).where(inArray(schema.pageViews.siteId, siteIds));
      await tx.delete(schema.dailyStats).where(inArray(schema.dailyStats.siteId, siteIds));
      await tx.delete(schema.sessions).where(inArray(schema.sessions.siteId, siteIds));

      // 9. Seed rich, realistic non-PII operational data per demo product
      for (const [siteIndex, spec] of DEMO_SITES.entries()) {
        const siteId = siteMap.get(spec.domain)!;
        const isClipForge = spec.domain === 'clipforge.app';

        // 9a. Traffic: 30d daily curve of sessions, page_views, daily_stats, events
        const sessionRows: (typeof schema.sessions.$inferInsert)[] = [];
        const pageViewRows: (typeof schema.pageViews.$inferInsert)[] = [];
        const eventRows: (typeof schema.events.$inferInsert)[] = [];
        const dailyStatRows: (typeof schema.dailyStats.$inferInsert)[] = [];
        const visitorSessionByDay: Array<{ visitorId: string; sessionId: string; ts: Date }> = [];

        for (let dayOffset = 29; dayOffset >= 0; dayOffset -= 1) {
          const dayBase = daysAgo(now, dayOffset, 0);
          const dayKey = utcDateKey(dayBase);
          const growthFactor = 0.78 + ((29 - dayOffset) / 29) * 0.44;
          const weekdayWave = dayOffset % 7 === 5 || dayOffset % 7 === 6 ? 0.85 : 1.06;
          const dailyCount = Math.max(
            8,
            Math.round(spec.baseDailyVisitors * growthFactor * weekdayWave),
          );

          let dayPageViews = 0;
          let dayBounces = 0;
          let dayDurationSum = 0;

          for (let i = 0; i < dailyCount; i += 1) {
            const seedIndex = dayOffset * 100 + i + siteIndex * 10_000;
            const visitorId = `demo_v_${siteId}_${dayOffset}_${i}`;
            const sessionId = `demo_s_${siteId}_${dayOffset}_${i}`;
            const startedAt = new Date(
              Date.UTC(
                dayBase.getUTCFullYear(),
                dayBase.getUTCMonth(),
                dayBase.getUTCDate(),
                (i * 7 + dayOffset * 3) % 23,
                (i * 19) % 58,
                (i * 11) % 59,
              ),
            );
            const geo = COUNTRIES[seedIndex % COUNTRIES.length]!;
            const ref = REFERRERS[seedIndex % REFERRERS.length]!;
            const ua = BROWSERS[seedIndex % BROWSERS.length]!;
            const entryPage = spec.pages[seedIndex % spec.pages.length]!;
            const viewedPricing = i % 3 !== 0;
            const isBounce = !viewedPricing && i % 2 === 0;
            const duration = isBounce ? 14 : 65 + ((seedIndex * 29) % 240);
            const pageCount = isBounce ? 1 : viewedPricing ? 3 : 2;
            const exitPage = viewedPricing
              ? '/pricing'
              : spec.pages[(seedIndex + 1) % spec.pages.length]!;

            sessionRows.push({
              id: sessionId,
              siteId,
              visitorId,
              startedAt,
              lastActivity: new Date(startedAt.getTime() + duration * 1_000),
              entryPage,
              exitPage,
              referrer: ref.referrer,
              referrerDomain: ref.domain,
              utmSource: ref.utmSource,
              utmMedium: ref.utmMedium,
              utmCampaign: ref.utmCampaign,
              country: geo.country,
              city: geo.city,
              continent: geo.continent,
              browser: ua.browser,
              browserVersion: '132.0',
              os: ua.os,
              osVersion: '15',
              deviceType: ua.device,
              screenWidth: ua.device === 'mobile' ? 390 : 1440,
              screenHeight: ua.device === 'mobile' ? 844 : 900,
              pageCount,
              isBounce,
              duration,
            });

            pageViewRows.push({
              siteId,
              sessionId,
              visitorId,
              pathname: '/',
              hostname: spec.domain,
              referrer: ref.referrer,
              timestamp: startedAt,
            });
            if (!isBounce) {
              pageViewRows.push({
                siteId,
                sessionId,
                visitorId,
                pathname: viewedPricing ? '/pricing' : entryPage,
                hostname: spec.domain,
                referrer: `https://${spec.domain}/`,
                timestamp: new Date(startedAt.getTime() + 25_000),
              });
            }
            if (viewedPricing) {
              pageViewRows.push({
                siteId,
                sessionId,
                visitorId,
                pathname: spec.pages[2] ?? '/docs/quickstart',
                hostname: spec.domain,
                referrer: `https://${spec.domain}/pricing`,
                timestamp: new Date(startedAt.getTime() + 55_000),
              });
              if (i % 4 === 0) {
                eventRows.push({
                  siteId,
                  sessionId,
                  visitorId,
                  name: 'signup_completed',
                  props: { plan: 'free', source: ref.utmSource ?? 'direct' },
                  pathname: '/pricing',
                  timestamp: new Date(startedAt.getTime() + 70_000),
                });
                if (i % 8 === 0) {
                  eventRows.push({
                    siteId,
                    sessionId,
                    visitorId,
                    name: 'upgrade_clicked',
                    props: { plan: isClipForge ? 'pro' : 'growth' },
                    pathname: '/pricing',
                    timestamp: new Date(startedAt.getTime() + 95_000),
                  });
                }
              }
            }

            if (i === 0) {
              visitorSessionByDay.push({ visitorId, sessionId, ts: startedAt });
            }

            dayPageViews += pageCount;
            if (isBounce) dayBounces += 1;
            dayDurationSum += duration;
          }

          dailyStatRows.push({
            siteId,
            date: dayKey,
            visitors: dailyCount,
            sessions: dailyCount,
            pageViews: dayPageViews,
            bounces: dayBounces,
            avgDuration: Math.round(dayDurationSum / dailyCount),
          });
        }

        await tx.insert(schema.sessions).values(sessionRows);
        await tx.insert(schema.pageViews).values(pageViewRows);
        await tx.insert(schema.dailyStats).values(dailyStatRows);
        if (eventRows.length > 0) {
          await tx.insert(schema.events).values(eventRows);
        }

        // 9b. Visitor emails + Stripe customers, subscriptions, charges, refunds
        const visitorEmailRows: (typeof schema.visitorEmails.$inferInsert)[] = [];
        const customerRows: (typeof schema.stripeCustomers.$inferInsert)[] = [];
        const subscriptionRows: (typeof schema.stripeSubscriptions.$inferInsert)[] = [];
        const chargeRows: (typeof schema.stripeCharges.$inferInsert)[] = [];
        const refundRows: (typeof schema.stripeRefunds.$inferInsert)[] = [];

        for (const [idx, cust] of spec.customers.entries()) {
          const linked = visitorSessionByDay[idx % visitorSessionByDay.length]!;
          const stripeCustomerId = `cus_demo_${cust.key}`;
          const stripeSubId = `sub_demo_${cust.key}`;
          const emailHash = sha256Hex(cust.email.toLowerCase());
          const startedAt = daysAgo(now, cust.daysOld, 2);
          const periodEnd = new Date(startedAt.getTime() + 30 * DAY_MS);

          visitorEmailRows.push({
            siteId,
            visitorId: linked.visitorId,
            email: cust.email,
            emailHash,
            firstSeenAt: startedAt,
            lastSeenAt: daysAgo(now, Math.min(2, cust.daysOld), 1),
          });

          customerRows.push({
            siteId,
            stripeCustomerId,
            email: cust.email,
            emailHash,
            firstVisitorId: linked.visitorId,
            firstSessionId: linked.sessionId,
            firstUtmSource: cust.utmSource,
            firstUtmMedium: cust.utmMedium,
            firstUtmCampaign: cust.utmCampaign,
            firstReferrerDomain: cust.referrer,
            firstLandingPath: cust.landingPath,
            lastUtmSource: cust.utmSource,
            lastUtmMedium: cust.utmMedium,
            lastUtmCampaign: cust.utmCampaign,
            lastReferrerDomain: cust.referrer,
            lastLandingPath: cust.landingPath,
            createdAt: startedAt,
            updatedAt: startedAt,
          });

          subscriptionRows.push({
            siteId,
            stripeSubscriptionId: stripeSubId,
            stripeCustomerId,
            status: cust.status,
            planAmountCents: cust.planCents,
            planInterval: cust.interval,
            planIntervalCount: 1,
            mrrCents: cust.status === 'active' ? cust.planCents : 0,
            currentPeriodStart: startedAt,
            currentPeriodEnd: periodEnd,
            startedAt,
            canceledAt: cust.status === 'canceled' ? daysAgo(now, 5, 0) : null,
            cancelAtPeriodEnd: false,
            createdAt: startedAt,
            updatedAt: now,
          });

          const primaryChargeId = `ch_demo_${cust.key}_1`;
          chargeRows.push({
            siteId,
            stripeChargeId: primaryChargeId,
            stripePaymentIntentId: `pi_demo_${cust.key}_1`,
            stripeInvoiceId: `in_demo_${cust.key}_1`,
            stripeCustomerId,
            amountCents: cust.planCents,
            currency: 'usd',
            productType: 'subscription',
            status: 'succeeded',
            capturedAt: startedAt,
            createdAt: startedAt,
            updatedAt: startedAt,
          });

          // Add a second recurring/expansion charge inside 30d for longer-tenured active customers
          if (cust.status === 'active' && idx < 4) {
            const secondAt = daysAgo(now, Math.max(1, Math.floor(cust.daysOld / 3)), 4);
            chargeRows.push({
              siteId,
              stripeChargeId: `ch_demo_${cust.key}_2`,
              stripePaymentIntentId: `pi_demo_${cust.key}_2`,
              stripeInvoiceId: `in_demo_${cust.key}_2`,
              stripeCustomerId,
              amountCents: cust.planCents,
              currency: 'usd',
              productType: 'subscription',
              status: 'succeeded',
              capturedAt: secondAt,
              createdAt: secondAt,
              updatedAt: secondAt,
            });
          }

          if (spec.refundCustomerIndex === idx) {
            refundRows.push({
              siteId,
              stripeRefundId: `re_demo_${cust.key}_1`,
              stripeChargeId: primaryChargeId,
              amountCents: cust.planCents,
              kind: 'refund',
              status: 'succeeded',
              reason: 'requested_by_customer',
              createdAt: daysAgo(now, 5, 1),
            });
          }
        }

        await tx.insert(schema.visitorEmails).values(visitorEmailRows);
        await tx.insert(schema.stripeCustomers).values(customerRows);
        await tx.insert(schema.stripeSubscriptions).values(subscriptionRows);
        await tx.insert(schema.stripeCharges).values(chargeRows);
        if (refundRows.length > 0) {
          await tx.insert(schema.stripeRefunds).values(refundRows);
        }

        // 9c. GSC metrics (30d totals + recent query/page breakdowns + trends)
        const gscTotalsRows: (typeof schema.gscDailyTotals.$inferInsert)[] = [];
        const gscDailyRows: (typeof schema.gscDaily.$inferInsert)[] = [];
        const gscPageRows: (typeof schema.gscDailyPages.$inferInsert)[] = [];
        const gscQueryPageRows: (typeof schema.gscDailyQueryPage.$inferInsert)[] = [];

        for (let dayOffset = 29; dayOffset >= 1; dayOffset -= 1) {
          const dayKey = utcDateKey(daysAgo(now, dayOffset));
          const curve = 0.82 + ((29 - dayOffset) / 29) * 0.36;
          let totalClicks = 0;
          let totalImpressions = 0;
          let posWeight = 0;

          const pageAgg = new Map<
            string,
            { clicks: number; impressions: number; posSum: number }
          >();

          for (const q of spec.queries) {
            const impressions = Math.round(q.baseImpressions * curve);
            const clicks = Math.max(1, Math.round(impressions * q.ctr));
            totalClicks += clicks;
            totalImpressions += impressions;
            posWeight += q.position * impressions;

            const existingPage = pageAgg.get(q.page) ?? { clicks: 0, impressions: 0, posSum: 0 };
            existingPage.clicks += clicks;
            existingPage.impressions += impressions;
            existingPage.posSum += q.position * impressions;
            pageAgg.set(q.page, existingPage);

            if (dayOffset <= 7) {
              gscDailyRows.push({
                siteId,
                date: dayKey,
                query: q.query,
                page: q.page,
                clicks,
                impressions,
                ctr: Number((clicks / Math.max(1, impressions)).toFixed(4)),
                position: q.position,
              });
              gscQueryPageRows.push({
                siteId,
                date: dayKey,
                query: q.query,
                page: q.page,
                clicks,
                impressions,
                ctr: Number((clicks / Math.max(1, impressions)).toFixed(4)),
                position: q.position,
              });
            }
          }

          if (dayOffset <= 7) {
            for (const [pageUrl, agg] of pageAgg) {
              gscPageRows.push({
                siteId,
                date: dayKey,
                page: pageUrl,
                clicks: agg.clicks,
                impressions: agg.impressions,
                ctr: Number((agg.clicks / Math.max(1, agg.impressions)).toFixed(4)),
                position: Number((agg.posSum / Math.max(1, agg.impressions)).toFixed(2)),
              });
            }
          }

          gscTotalsRows.push({
            siteId,
            date: dayKey,
            clicks: totalClicks,
            impressions: totalImpressions,
            ctr: Number((totalClicks / Math.max(1, totalImpressions)).toFixed(4)),
            position: Number((posWeight / Math.max(1, totalImpressions)).toFixed(2)),
          });
        }

        await tx.insert(schema.gscDailyTotals).values(gscTotalsRows);
        await tx.insert(schema.gscDaily).values(gscDailyRows);
        await tx.insert(schema.gscDailyPages).values(gscPageRows);
        await tx.insert(schema.gscDailyQueryPage).values(gscQueryPageRows);

        const gscTrendRows: (typeof schema.gscTrends.$inferInsert)[] = spec.queries.map((q) => {
          const impressions28d = q.baseImpressions * 28;
          const clicks28d = Math.round(impressions28d * q.ctr);
          const clicksPrev28d = Math.round(clicks28d * q.prevClicksRatio);
          const deltaClicks = clicks28d - clicksPrev28d;
          return {
            siteId,
            query: q.query,
            clicks28d,
            clicksPrev28d,
            deltaClicks,
            impressions28d,
            impressionsPrev28d: Math.round(impressions28d * q.prevClicksRatio),
            position28d: q.position,
            positionPrev28d: Number((q.position + (deltaClicks >= 0 ? 0.8 : -0.9)).toFixed(1)),
            deltaPosition: deltaClicks >= 0 ? -0.8 : 0.9,
            ctr28d: q.ctr,
            status: deltaClicks >= 0 ? 'rising' : 'declining',
            updatedAt: now,
          };
        });
        await tx.insert(schema.gscTrends).values(gscTrendRows);

        const uniquePages = Array.from(new Set(spec.queries.map((q) => q.page)));
        await tx.insert(schema.gscPageTrends).values(
          uniquePages.map((pageUrl, idx) => {
            const matching = spec.queries.filter((q) => q.page === pageUrl);
            const impressions28d = matching.reduce((sum, q) => sum + q.baseImpressions * 28, 0);
            const clicks28d = matching.reduce(
              (sum, q) => sum + Math.round(q.baseImpressions * 28 * q.ctr),
              0,
            );
            const clicksPrev28d = Math.round(clicks28d * (idx === 1 ? 1.09 : 0.84));
            return {
              siteId,
              page: pageUrl,
              clicks28d,
              clicksPrev28d,
              deltaClicks: clicks28d - clicksPrev28d,
              impressions28d,
              impressionsPrev28d: Math.round(impressions28d * 0.9),
              position28d: matching[0]?.position ?? 5.0,
              positionPrev28d: (matching[0]?.position ?? 5.0) + 0.5,
              deltaPosition: -0.5,
              ctr28d: Number((clicks28d / Math.max(1, impressions28d)).toFixed(4)),
              status: clicks28d >= clicksPrev28d ? 'rising' : 'declining',
              updatedAt: now,
            };
          }),
        );

        // 9d. Organic opportunities (`organic_opportunities`)
        const oppFrom = utcDateKey(daysAgo(now, 29));
        const oppTo = utcDateKey(daysAgo(now, 1));
        await tx.insert(schema.organicOpportunities).values(
          spec.queries.slice(0, isClipForge ? 3 : 2).map((q, idx) => {
            const impressions = q.baseImpressions * 28;
            const clicks = Math.round(impressions * q.ctr);
            const benchmarkCtr = Math.min(0.14, Number((q.ctr + 0.032).toFixed(3)));
            const estimatedClickGap = Math.max(
              25,
              Math.round(impressions * (benchmarkCtr - q.ctr)),
            );
            return {
              opportunityUid: `opp_demo_${siteId}_${idx + 1}`,
              siteId,
              type: 'search_ctr_gap',
              dedupeKey: `${q.query}::${q.page}`,
              query: q.query,
              pageUrl: q.page,
              score: Number((88 - idx * 9).toFixed(1)),
              confidence: idx === 0 ? 'high' : 'medium',
              status: 'open',
              responsibility: 'page_improvement',
              actionFamily: 'existing_page',
              targetPageUrl: q.page,
              primaryQuery: q.query,
              title: `Improve title & snippet CTR for "${q.query}"`,
              whyNow: `${impressions.toLocaleString('en-US')} monthly impressions at position ${q.position} with ${(q.ctr * 100).toFixed(1)}% CTR.`,
              expectedOutcome: `+${estimatedClickGap} monthly organic clicks`,
              agentRank: idx + 1,
              evidenceJson: {
                schemaVersion: 1,
                source: {
                  provider: 'google_search_console',
                  coverage: 'query_page_sampled',
                  freshness: 'fresh',
                  lastSyncedAt: now.toISOString(),
                },
                window: {
                  from: oppFrom,
                  to: oppTo,
                  dataThrough: oppTo,
                  days: 28,
                },
                query: q.query,
                page: q.page,
                current: {
                  impressions,
                  clicks,
                  ctr: q.ctr,
                  position: q.position,
                },
                benchmark: {
                  positionBand: q.position <= 3 ? '1-3' : q.position <= 7 ? '4-7' : '8-10',
                  ctr: benchmarkCtr,
                  impressions,
                  estimatedClickGap,
                },
              },
              detectedAt: daysAgo(now, 4 - idx),
              lastSeenAt: now,
              lastEvaluatedAt: now,
              createdAt: daysAgo(now, 4 - idx),
              updatedAt: now,
            };
          }),
        );

        // 9e. UTM Campaigns & Conversion Funnels
        const insertedCampaigns = await tx
          .insert(schema.campaigns)
          .values(
            isClipForge
              ? [
                  {
                    siteId,
                    label: 'Product Hunt Spring Launch',
                    destination: 'https://clipforge.app/',
                    utmSource: 'producthunt',
                    utmMedium: 'launch',
                    utmCampaign: 'spring-launch',
                    notes: 'Launch day homepage link and maker comment tracking.',
                  },
                  {
                    siteId,
                    label: 'Podcast Weekly Sponsor',
                    destination: 'https://clipforge.app/templates/podcast-clips',
                    utmSource: 'newsletter',
                    utmMedium: 'email',
                    utmCampaign: 'podcast-weekly',
                    notes: 'Sponsored issue targeting podcast production teams.',
                  },
                  {
                    siteId,
                    label: 'Creator Changelog Thread',
                    destination: 'https://clipforge.app/pricing',
                    utmSource: 'x',
                    utmMedium: 'social',
                    utmCampaign: 'creator-changelog',
                    notes: 'Release thread highlighting 4K vertical exports.',
                  },
                ]
              : [
                  {
                    siteId,
                    label: 'Notion Forms Integration Guide',
                    destination: 'https://formpulse.io/integrations/notion',
                    utmSource: 'google',
                    utmMedium: 'organic',
                    utmCampaign: 'notion-forms',
                    notes: 'Organic landing page for Notion form workflows.',
                  },
                  {
                    siteId,
                    label: 'Waitlist Template Showcase',
                    destination: 'https://formpulse.io/templates/waitlist',
                    utmSource: 'x',
                    utmMedium: 'social',
                    utmCampaign: 'waitlist-templates',
                    notes: 'Short demo clip linking to interactive waitlist template.',
                  },
                ],
          )
          .returning({ id: schema.campaigns.id });

        await tx.insert(schema.funnels).values({
          siteId,
          label: `${spec.name} Visitor to Upgrade Funnel`,
          steps: [
            { type: 'pageview', value: '/', label: 'Homepage Visit' },
            { type: 'pageview', value: '/pricing', label: 'Pricing Page' },
            { type: 'event', value: 'signup_completed', label: 'Account Created' },
            { type: 'event', value: 'upgrade_clicked', label: 'Upgrade Started' },
          ],
          notes: 'Core self-serve acquisition funnel over the last 30 days.',
        });

        // 9f. Authority snapshot & placements (live + submitted + planned)
        const weekStart = new Date(
          Date.UTC(
            now.getUTCFullYear(),
            now.getUTCMonth(),
            now.getUTCDate() - ((now.getUTCDay() + 6) % 7),
          ),
        );
        await tx.insert(schema.siteAuthoritySnapshots).values({
          orgId,
          siteId,
          weekStart,
          referringDomains: isClipForge ? 64 : 38,
          referringMainDomains: isClipForge ? 58 : 34,
          backlinks: isClipForge ? 312 : 148,
          dofollowReferringDomains: isClipForge ? 43 : 25,
          rank: isClipForge ? 34 : 27,
          spamScore: 2,
          brokenBacklinks: isClipForge ? 2 : 0,
          newReferringDomains: isClipForge ? 6 : 3,
          lostReferringDomains: 1,
          topTargets: [{ url: `https://${spec.domain}/`, backlinks: isClipForge ? 190 : 94 }],
          linkedPages: [
            { url: `https://${spec.domain}/pricing`, referringDomains: isClipForge ? 14 : 9 },
          ],
          linkedPagesComplete: true,
          summary: { domainRating: isClipForge ? 34 : 27, trend: 'up' },
          fetchedAt: now,
        });

        const insertedPlacements = await tx
          .insert(schema.siteAuthorityPlacements)
          .values(
            isClipForge
              ? [
                  {
                    orgId,
                    siteId,
                    placementKey: 'producthunt-clipforge',
                    kind: 'directory',
                    sourceDomain: 'producthunt.com',
                    title: 'Product Hunt Launch Page',
                    listingUrl: 'https://www.producthunt.com/products/clipforge-demo',
                    targetUrls: ['https://clipforge.app/'],
                    status: 'live',
                    linkRel: 'nofollow',
                    utmCampaignId: insertedCampaigns[0]?.id ?? null,
                    lastVerifyStatus: 'verified',
                    lastVerifyHttpCode: 200,
                    verifiedAt: daysAgo(now, 2),
                    liveAt: daysAgo(now, 24),
                    submittedAt: daysAgo(now, 25),
                    notes: 'Verified live listing with active referral sessions.',
                  },
                  {
                    orgId,
                    siteId,
                    placementKey: 'g2-video-editing',
                    kind: 'directory',
                    sourceDomain: 'g2.com',
                    title: 'G2 Video Repurposing Category',
                    listingUrl: 'https://www.g2.com/products/clipforge-demo/reviews',
                    targetUrls: ['https://clipforge.app/pricing'],
                    status: 'submitted',
                    linkRel: 'unknown',
                    submittedAt: daysAgo(now, 6),
                    followUpAt: new Date(now.getTime() + 4 * DAY_MS),
                    notes: 'Awaiting editorial category verification.',
                  },
                  {
                    orgId,
                    siteId,
                    placementKey: 'awesome-podcast-tools',
                    kind: 'registry',
                    sourceDomain: 'github.com',
                    title: 'Awesome Podcast Production Tools',
                    listingUrl: 'https://github.com/example/awesome-podcast-tools',
                    targetUrls: ['https://clipforge.app/templates/podcast-clips'],
                    status: 'planned',
                    linkRel: 'dofollow',
                    submittedAt: daysAgo(now, 1),
                    notes: 'Draft PR ready for maintainer review.',
                  },
                ]
              : [
                  {
                    orgId,
                    siteId,
                    placementKey: 'alternativeto-formpulse',
                    kind: 'directory',
                    sourceDomain: 'alternativeto.net',
                    title: 'AlternativeTo Form Builders',
                    listingUrl: 'https://alternativeto.net/software/formpulse-demo/',
                    targetUrls: ['https://formpulse.io/'],
                    status: 'live',
                    linkRel: 'dofollow',
                    lastVerifyStatus: 'verified',
                    lastVerifyHttpCode: 200,
                    verifiedAt: daysAgo(now, 3),
                    liveAt: daysAgo(now, 18),
                    submittedAt: daysAgo(now, 20),
                  },
                  {
                    orgId,
                    siteId,
                    placementKey: 'notion-ecosystem-guide',
                    kind: 'article',
                    sourceDomain: 'saasstack.example.com',
                    title: 'Best Lightweight Notion Form Tools 2026',
                    listingUrl: 'https://saasstack.example.com/notion-forms',
                    targetUrls: ['https://formpulse.io/integrations/notion'],
                    status: 'submitted',
                    linkRel: 'dofollow',
                    submittedAt: daysAgo(now, 5),
                  },
                ],
          )
          .returning({ id: schema.siteAuthorityPlacements.id });

        // 9g. GEO readiness check, tracked prompts, runs, and open citation gaps (2-3 per site)
        const todayKey = utcDateKey(now);
        await tx.insert(schema.siteGeoReadinessChecks).values({
          orgId,
          siteId,
          checkedDate: todayKey,
          summaryStatus: isClipForge ? 'warning' : 'ok',
          robotsStatus: 200,
          robotsAllowsJson: {
            Googlebot: true,
            'OAI-SearchBot': true,
            'Claude-SearchBot': !isClipForge,
            'Claude-User': true,
            ShapBot: true,
          },
          wafMismatchBotsJson: isClipForge ? ['Claude-SearchBot'] : [],
          crawlerProbesJson: [
            {
              name: 'OAI-SearchBot',
              purpose: 'ai_search',
              critical: true,
              httpStatus: 200,
              blocked: false,
              cfMitigated: false,
              error: null,
              robotsAllowed: true,
            },
            {
              name: 'Claude-SearchBot',
              purpose: 'ai_search',
              critical: true,
              httpStatus: isClipForge ? 403 : 200,
              blocked: isClipForge,
              cfMitigated: isClipForge,
              error: isClipForge ? 'Blocked by edge WAF rule on /templates/*' : null,
              robotsAllowed: !isClipForge,
            },
            {
              name: 'Claude-User',
              purpose: 'user_fetch',
              critical: false,
              httpStatus: 200,
              blocked: false,
              cfMitigated: false,
              error: null,
              robotsAllowed: true,
            },
          ],
          llmsTxtStatus: 200,
          llmsTxtUrl: `https://${spec.domain}/llms.txt`,
          llmsTxtBytes: isClipForge ? 2480 : 1840,
          llmsTxtValid: true,
          staticHtmlOk: true,
          dateMetadataOk: true,
          checkedAt: now,
        });

        const promptTexts = isClipForge
          ? [
              'Best AI tool to turn podcasts into YouTube Shorts',
              'Opus Clip alternatives for B2B podcast teams',
            ]
          : [
              'Lightweight multi-step form builder with Notion sync',
              'Best form tools with field drop-off analytics',
            ];

        const insertedPrompts = await tx
          .insert(schema.siteGeoPrompts)
          .values(
            promptTexts.map((promptText, idx) => ({
              orgId,
              siteId,
              promptText,
              normalizedHash: sha256Hex(`${spec.domain}:${promptText.toLowerCase()}`),
              clusterSlug: idx === 0 ? 'core-category' : 'alternatives',
              funnelStage: 'bofu' as const,
              tier: 'core' as const,
              cadence: 'weekly' as const,
              brandAliasesJson: [spec.name, spec.domain],
              competitorDomainsJson: isClipForge
                ? ['opus.pro', 'riverside.fm']
                : ['tally.so', 'typeform.com'],
              isActive: true,
              lastRunAt: daysAgo(now, 1),
            })),
          )
          .returning({ id: schema.siteGeoPrompts.id });

        await tx.insert(schema.siteGeoPromptRuns).values(
          insertedPrompts.map((p, idx) => ({
            orgId,
            siteId,
            promptId: p.id,
            engine: idx === 0 ? 'chatgpt_search' : 'perplexity_sonar',
            runDate: utcDateKey(daysAgo(now, 1)),
            status: 'ok' as const,
            brandMentioned: idx === 0,
            brandPosition: idx === 0 ? 3 : null,
            ownDomainCited: false,
            competitorsMentionedJson: isClipForge
              ? ['OpusClip', 'Riverside']
              : ['Tally', 'Typeform'],
            citedUrlsJson: [
              {
                url: isClipForge
                  ? 'https://creatorstack.example.com/best-podcast-clip-tools'
                  : 'https://indietools.example.com/notion-form-builders',
                normalizedUrl: isClipForge
                  ? 'https://creatorstack.example.com/best-podcast-clip-tools'
                  : 'https://indietools.example.com/notion-form-builders',
                domain: isClipForge ? 'creatorstack.example.com' : 'indietools.example.com',
                title: isClipForge
                  ? 'Top 7 Podcast Clip Tools Tested in 2026'
                  : 'Lightweight Form Builders with Notion Webhooks',
                position: 1,
                authority: 3,
                rerankScore: 2.8,
              },
            ],
            fanoutQueriesJson: [spec.queries[0]!.query],
            responseExcerpt: isClipForge
              ? 'Popular options for turning podcasts into vertical clips include OpusClip, Riverside, and ClipForge for teams needing webhook render callbacks.'
              : 'Teams looking for lightweight multi-step forms with Notion sync often compare Tally, Typeform, and FormPulse.',
            rawCostMicros: 1200,
          })),
        );

        await tx.insert(schema.siteGeoCitationGaps).values(
          isClipForge
            ? [
                {
                  orgId,
                  siteId,
                  urlKey: 'creatorstack.example.com/best-podcast-clip-tools',
                  citedUrl: 'https://creatorstack.example.com/best-podcast-clip-tools',
                  sourceDomain: 'creatorstack.example.com',
                  urlClass: 'comparison_editorial',
                  actionHint: 'editorial_outreach',
                  citations30d: 14,
                  enginesCount: 3,
                  promptIdsJson: insertedPrompts.map((p) => p.id),
                  competitorsPresentJson: ['opus.pro', 'riverside.fm'],
                  brandPresentInAnswer: false,
                  dsAuthority: 3,
                  priorityScore: 91.5,
                  status: 'open',
                  firstSeenAt: daysAgo(now, 12),
                  lastSeenAt: daysAgo(now, 1),
                },
                {
                  orgId,
                  siteId,
                  urlKey: 'g2.com/categories/video-editing',
                  citedUrl: 'https://www.g2.com/categories/video-editing',
                  sourceDomain: 'g2.com',
                  urlClass: 'directory',
                  actionHint: 'directory_listing',
                  citations30d: 11,
                  enginesCount: 2,
                  promptIdsJson: [insertedPrompts[0]!.id],
                  competitorsPresentJson: ['opus.pro'],
                  brandPresentInAnswer: false,
                  dsAuthority: 4,
                  priorityScore: 84.0,
                  linkedPlacementId: insertedPlacements[1]?.id ?? null,
                  status: 'open',
                  firstSeenAt: daysAgo(now, 9),
                  lastSeenAt: daysAgo(now, 1),
                },
                {
                  orgId,
                  siteId,
                  urlKey: 'reddit.com/r/podcasting/comments/demo-clip-tools',
                  citedUrl: 'https://www.reddit.com/r/podcasting/comments/demo-clip-tools',
                  sourceDomain: 'reddit.com',
                  urlClass: 'community',
                  actionHint: 'community_participation',
                  citations30d: 7,
                  enginesCount: 2,
                  promptIdsJson: [insertedPrompts[1]!.id],
                  competitorsPresentJson: ['riverside.fm'],
                  brandPresentInAnswer: false,
                  dsAuthority: 3,
                  priorityScore: 73.5,
                  status: 'open',
                  firstSeenAt: daysAgo(now, 5),
                  lastSeenAt: daysAgo(now, 1),
                },
              ]
            : [
                {
                  orgId,
                  siteId,
                  urlKey: 'indietools.example.com/notion-form-builders',
                  citedUrl: 'https://indietools.example.com/notion-form-builders',
                  sourceDomain: 'indietools.example.com',
                  urlClass: 'comparison_editorial',
                  actionHint: 'editorial_outreach',
                  citations30d: 9,
                  enginesCount: 2,
                  promptIdsJson: [insertedPrompts[0]!.id],
                  competitorsPresentJson: ['tally.so', 'typeform.com'],
                  brandPresentInAnswer: false,
                  dsAuthority: 3,
                  priorityScore: 86.0,
                  status: 'open',
                  firstSeenAt: daysAgo(now, 10),
                  lastSeenAt: daysAgo(now, 1),
                },
                {
                  orgId,
                  siteId,
                  urlKey: 'github.com/example/awesome-saas-forms',
                  citedUrl: 'https://github.com/example/awesome-saas-forms',
                  sourceDomain: 'github.com',
                  urlClass: 'developer_registry',
                  actionHint: 'registry_pr',
                  citations30d: 6,
                  enginesCount: 2,
                  promptIdsJson: [insertedPrompts[1]!.id],
                  competitorsPresentJson: ['tally.so'],
                  brandPresentInAnswer: false,
                  dsAuthority: 4,
                  priorityScore: 79.0,
                  status: 'open',
                  firstSeenAt: daysAgo(now, 6),
                  lastSeenAt: daysAgo(now, 1),
                },
              ],
        );

        // 9h. Site profile with `_arcops_seo_audit` (including `aiCrawlers` + technical findings)
        //     and `_arcops_social` (including 1 existing draft post)
        const seoAuditSnapshot = siteSeoAuditSnapshotSchema.parse({
          fetchedAt: now.toISOString(),
          rankedKeywordsTotal: isClipForge ? 142 : 76,
          referringDomains: isClipForge ? 64 : 38,
          backlinks: isClipForge ? 312 : 148,
          brokenBacklinks: isClipForge ? 2 : 0,
          domainRank: isClipForge ? 34 : 27,
          findings: isClipForge
            ? [
                {
                  id: 'cf-waf-claude-searchbot',
                  severity: 'critical',
                  title: 'Claude-SearchBot blocked by WAF on /templates/*',
                  detail:
                    'HTTP probe with Claude-SearchBot returned 403 while robots.txt allows indexing, causing zero citations on comparison prompts.',
                  metric: 'HTTP 403',
                  recommendation:
                    'Allow verified Claude-SearchBot user-agent requests on public marketing and template routes.',
                  pageUrl: 'https://clipforge.app/templates/podcast-clips',
                },
                {
                  id: 'cf-meta-desc-short',
                  severity: 'warning',
                  title: 'Pricing page meta description is truncated in SERPs',
                  detail:
                    'Current meta description is 178 characters and omits the Team plan annual pricing hook.',
                  metric: '178 chars',
                  recommendation:
                    'Trim /pricing meta description to 145-155 characters with clear starting price and export quota.',
                  pageUrl: 'https://clipforge.app/pricing',
                },
                {
                  id: 'cf-ctr-gap-podcast',
                  severity: 'opportunity',
                  title: 'High-impression CTR gap on "ai podcast clip generator"',
                  detail:
                    'Ranking #5.4 with 11,760 monthly impressions and 4.8% CTR versus 8.0% position benchmark.',
                  metric: '+375 clicks/mo',
                  recommendation:
                    'Add explicit benchmark timings and interactive sample clip preview above the fold.',
                  pageUrl: 'https://clipforge.app/templates/podcast-clips',
                },
              ]
            : [
                {
                  id: 'fp-sitemap-freshness',
                  severity: 'warning',
                  title: 'Template landing pages missing lastmod in sitemap.xml',
                  detail:
                    '3 new template URLs in sitemap.xml omit <lastmod> timestamps, slowing recrawl after copy updates.',
                  metric: '3 URLs',
                  recommendation:
                    'Emit build-time ISO lastmod dates for all static template routes.',
                  pageUrl: 'https://formpulse.io/templates/waitlist',
                },
                {
                  id: 'fp-notion-faq-schema',
                  severity: 'opportunity',
                  title: 'Add FAQ structured data to Notion integration guide',
                  detail:
                    'Page ranks #3.4 for "form to notion webhook integration" and answers 5 recurring setup questions.',
                  metric: 'Pos 3.4',
                  recommendation:
                    'Add JSON-LD FAQPage markup matching the visible troubleshooting accordion.',
                  pageUrl: 'https://formpulse.io/integrations/notion',
                },
              ],
          keywords: {
            ranked: spec.queries.slice(0, 5).map((q, idx) => ({
              keyword: q.query,
              position: Math.round(q.position),
              volume: q.baseImpressions * 12,
              cpc: Number((2.4 + idx * 0.65).toFixed(2)),
              url: q.page,
              title: `${spec.name} - ${q.query}`,
            })),
            demandGaps: isClipForge
              ? [
                  {
                    keyword: 'podcast video repurposing workflow',
                    volume: 1900,
                    cpc: 3.1,
                    competition: 'medium',
                    currentPage: 'https://clipforge.app/templates/podcast-clips',
                  },
                  {
                    keyword: 'auto reframe 16:9 to 9:16 api',
                    volume: 1200,
                    cpc: 4.2,
                    competition: 'low',
                    currentPage: 'https://clipforge.app/docs/quickstart',
                  },
                ]
              : [
                  {
                    keyword: 'embeddable multi step form react',
                    volume: 1600,
                    cpc: 2.8,
                    competition: 'medium',
                    currentPage: 'https://formpulse.io/',
                  },
                ],
          },
          technical: {
            url: `https://${spec.domain}/`,
            httpStatus: 200,
            title: `${spec.name} | ${spec.tagline}`,
            titleLength: `${spec.name} | ${spec.tagline}`.length,
            metaDescription: spec.oneLiner,
            metaDescriptionLength: spec.oneLiner.length,
            h1s: [spec.tagline],
            canonical: `https://${spec.domain}/`,
            robotsMeta: 'index, follow',
            robotsTxtStatus: 200,
            sitemapStatus: 200,
            sitemapUrlCount: isClipForge ? 24 : 16,
            sitemapSampleUrls: spec.pages.map((p) => `https://${spec.domain}${p}`),
            brokenLinks: isClipForge
              ? [{ url: 'https://clipforge.app/docs/v1-webhooks', status: 404 }]
              : [],
            aiCrawlers: [
              { bot: 'Googlebot', allowed: true, matchedRule: 'Allow: /' },
              { bot: 'OAI-SearchBot', allowed: true, matchedRule: 'Allow: /' },
              {
                bot: 'Claude-SearchBot',
                allowed: !isClipForge,
                matchedRule: isClipForge ? 'WAF challenge on /templates/*' : 'Allow: /',
              },
              { bot: 'Claude-User', allowed: true, matchedRule: 'Allow: /' },
              { bot: 'ShapBot', allowed: true, matchedRule: 'Allow: /' },
            ],
          },
        });

        const socialPosts = isClipForge
          ? [
              {
                uid: `sp_demo_${siteId}_draft_1`,
                platform: 'x',
                status: 'draft',
                kind: 'post',
                tweets: [
                  'Shipped 4K vertical exports and webhook render callbacks in ClipForge today.\n\nDrop a 60-minute podcast link -> get 10 framed, captioned shorts back in under 4 minutes.\n\nFull changelog: https://clipforge.app/docs/quickstart',
                ],
                campaignSlug: 'creator-changelog',
                createdAt: daysAgo(now, 1, 3).toISOString(),
                updatedAt: daysAgo(now, 1, 3).toISOString(),
                publishedAt: null,
                publishedUrl: null,
                createdBy: 'mika',
              },
            ]
          : [
              {
                uid: `sp_demo_${siteId}_draft_1`,
                platform: 'x',
                status: 'draft',
                kind: 'post',
                tweets: [
                  'Most multi-step forms drop 40% of leads on field #3 and never tell you which field caused it.\n\nFormPulse tracks step-by-step drop-off in a 12KB embed and routes completed leads straight to Notion.\n\nTry the template: https://formpulse.io/templates/waitlist',
                ],
                campaignSlug: 'waitlist-templates',
                createdAt: daysAgo(now, 2, 1).toISOString(),
                updatedAt: daysAgo(now, 2, 1).toISOString(),
                publishedAt: null,
                publishedUrl: null,
                createdBy: 'mika',
              },
            ];

        await tx
          .insert(schema.siteProfiles)
          .values({
            siteId,
            productName: spec.name,
            tagline: spec.tagline,
            oneLiner: spec.oneLiner,
            descriptionShort: spec.descriptionShort,
            descriptionLong: spec.descriptionLong,
            category: spec.category,
            primaryUrl: `https://${spec.domain}`,
            pricingModel: 'freemium',
            startingPriceUsd: spec.startingPriceUsd,
            targetAudience: spec.targetAudience,
            keyFeatures: spec.keyFeatures,
            foundedYear: spec.foundedYear,
            notesMd: `Demo product workspace for ${spec.name} (${spec.domain}).`,
            social: {
              _arcops_seo_audit: seoAuditSnapshot,
              _arcops_social: {
                posts: socialPosts,
              },
            },
            updatedAt: now,
          })
          .onConflictDoUpdate({
            target: schema.siteProfiles.siteId,
            set: {
              productName: spec.name,
              tagline: spec.tagline,
              oneLiner: spec.oneLiner,
              descriptionShort: spec.descriptionShort,
              descriptionLong: spec.descriptionLong,
              category: spec.category,
              primaryUrl: `https://${spec.domain}`,
              pricingModel: 'freemium',
              startingPriceUsd: spec.startingPriceUsd,
              targetAudience: spec.targetAudience,
              keyFeatures: spec.keyFeatures,
              foundedYear: spec.foundedYear,
              notesMd: `Demo product workspace for ${spec.name} (${spec.domain}).`,
              social: {
                _arcops_seo_audit: seoAuditSnapshot,
                _arcops_social: {
                  posts: socialPosts,
                },
              },
              updatedAt: now,
            },
          });

        // 9i. Ops issues (ClipForge: 1 critical + 1 warning; FormPulse: 1 warning)
        await tx.insert(schema.opsIssues).values(
          isClipForge
            ? [
                {
                  issueUid: `iss_demo_${siteId}_critical_1`,
                  orgId,
                  siteId,
                  kind: 'url_probe',
                  severity: 'critical',
                  status: 'open',
                  fingerprint: 'demo:cf:broken-docs-webhook-404',
                  title: 'Broken /docs/v1-webhooks link returning HTTP 404 from pricing page',
                  summary:
                    'Automated crawl detected a 404 link referenced from /pricing and 2 external backlinks. Redirect to /docs/quickstart#webhooks.',
                  evidenceJson: {
                    url: 'https://clipforge.app/docs/v1-webhooks',
                    httpStatus: 404,
                    referrerPage: 'https://clipforge.app/pricing',
                    brokenBacklinks: 2,
                  },
                  verificationMode: 'instant_probe',
                  firstSeenAt: daysAgo(now, 2),
                  lastSeenAt: daysAgo(now, 0, -2),
                },
                {
                  issueUid: `iss_demo_${siteId}_warning_1`,
                  orgId,
                  siteId,
                  kind: 'gsc_drop',
                  severity: 'warning',
                  status: 'open',
                  fingerprint: 'demo:cf:gsc-ctr-dip-captions',
                  title: 'Search CTR slipped 12% on "automatic vertical video captions"',
                  summary:
                    'Impressions remained steady at 9,520/28d while CTR dipped from 3.5% to 3.1% after a competitor updated their SERP title.',
                  evidenceJson: {
                    query: 'automatic vertical video captions',
                    page: 'https://clipforge.app/templates/podcast-clips',
                    ctrBefore: 0.035,
                    ctrAfter: 0.031,
                  },
                  verificationMode: 'metric_window_7d',
                  firstSeenAt: daysAgo(now, 4),
                  lastSeenAt: daysAgo(now, 0, -4),
                },
              ]
            : [
                {
                  issueUid: `iss_demo_${siteId}_warning_1`,
                  orgId,
                  siteId,
                  kind: 'support_pattern',
                  severity: 'warning',
                  status: 'open',
                  fingerprint: 'demo:fp:notion-select-mapping',
                  title: '3 support tickets on Notion multi-select field mapping',
                  summary:
                    'Customers connecting multi-step forms to Notion databases are hitting field-type mismatch errors on multi-select properties.',
                  evidenceJson: {
                    ticketCount7d: 3,
                    topTopic: 'notion_multi_select_mapping',
                  },
                  verificationMode: 'manual',
                  firstSeenAt: daysAgo(now, 3),
                  lastSeenAt: daysAgo(now, 0, -3),
                },
              ],
        );

        // 9j. Inbox threads, messages, and pending_approval draft
        if (isClipForge) {
          const [thread1] = await tx
            .insert(schema.inboxThreads)
            .values({
              siteId,
              subject: 'Upgrading to Team plan + adding EU VAT ID to annual invoice',
              participantEmailsJson: ['maya.chen@example.com', 'support@clipforge.app'],
              status: 'open',
              lastMessageAt: daysAgo(now, 0, -2),
              unreadForOps: true,
              channel: 'email',
              visibility: 'private',
              classification: 'support',
              classificationReason:
                'Billing upgrade and invoice VAT request from active subscriber',
            })
            .returning({ id: schema.inboxThreads.id });

          await tx.insert(schema.inboxMessages).values({
            threadId: thread1.id,
            siteId,
            externalId: `msg_demo_${siteId}_t1_1`,
            direction: 'inbound',
            fromEmail: 'maya.chen@example.com',
            fromName: 'Maya Chen',
            toEmailsJson: ['support@clipforge.app'],
            subject: 'Upgrading to Team plan + adding EU VAT ID to annual invoice',
            snippet:
              'Hi ClipForge team, we are moving our 4 podcast editors onto ClipForge next week. Can we switch to the annual Team plan with prorated credit and include our EU VAT ID on the invoice?',
            bodyText:
              'Hi ClipForge team,\n\nWe are moving our 4 podcast editors onto ClipForge next week. Currently we are on the $49/mo Pro plan under maya.chen@example.com.\n\nCan we switch to the annual Team plan with prorated credit for the remaining days, and add our EU VAT ID to the Stripe invoice?\n\nThanks,\nMaya',
            receivedAt: daysAgo(now, 0, -2),
          });

          const pendingDraftBody = formatMikaDraftEnvelope(
            'Verified active Pro subscription ($49/mo, cus_demo_cf_01) with 27 days tenure. Team annual upgrade prorates automatically in Billing Portal and supports EU VAT ID on invoices.',
            'Hi Maya,\n\nGreat to hear your editing team is scaling up on ClipForge.\n\nYes, you can switch directly from Pro ($49/mo) to the annual Team plan in Settings -> Billing -> Manage Subscription. Stripe will automatically apply a prorated credit for the unused portion of your current monthly cycle.\n\nBefore confirming the upgrade, add your company name and EU VAT ID under Billing Information in the same portal so it appears on your annual invoice automatically.\n\nIf you want us to verify the invoice PDF right after switching, just reply here and we will check it for you.\n\nBest,\nClipForge Support',
          );

          await tx.insert(schema.inboxDrafts).values({
            siteId,
            threadId: thread1.id,
            authorUserId: legacyUserId,
            bodyText: pendingDraftBody,
            approvalStatus: 'pending_approval',
            source: 'agent_daemon',
            safetyFlagsJson: [],
            createdAt: daysAgo(now, 0, -1),
            sentAt: null,
          });

          const [thread2] = await tx
            .insert(schema.inboxThreads)
            .values({
              siteId,
              subject: 'Question on 4K vertical export webhook payload',
              participantEmailsJson: ['david.park@example.com', 'support@clipforge.app'],
              status: 'open',
              lastMessageAt: daysAgo(now, 1, -1),
              unreadForOps: false,
              channel: 'email',
              visibility: 'private',
              classification: 'support',
              classificationReason: 'Technical API webhook question from active Team customer',
            })
            .returning({ id: schema.inboxThreads.id });

          await tx.insert(schema.inboxMessages).values({
            threadId: thread2.id,
            siteId,
            externalId: `msg_demo_${siteId}_t2_1`,
            direction: 'inbound',
            fromEmail: 'david.park@example.com',
            fromName: 'David Park',
            toEmailsJson: ['support@clipforge.app'],
            subject: 'Question on 4K vertical export webhook payload',
            snippet:
              'Does the render.completed webhook include the direct MP4 download URL and caption SRT link, or do we need a second API call?',
            bodyText:
              'Hey team,\n\nWe are wiring ClipForge into our internal publishing pipeline. Does the render.completed webhook include the signed MP4 URL and SRT file link directly, or should our worker call GET /v1/renders/:id?\n\nThanks,\nDavid',
            receivedAt: daysAgo(now, 1, -1),
          });
        } else {
          const [thread3] = await tx
            .insert(schema.inboxThreads)
            .values({
              siteId,
              subject: 'Mapping multi-select answers into a Notion database',
              participantEmailsJson: ['elena.rossi@example.com', 'support@formpulse.io'],
              status: 'open',
              lastMessageAt: daysAgo(now, 0, -5),
              unreadForOps: true,
              channel: 'email',
              visibility: 'private',
              classification: 'support',
              classificationReason: 'Integration setup question from active subscriber',
            })
            .returning({ id: schema.inboxThreads.id });

          await tx.insert(schema.inboxMessages).values({
            threadId: thread3.id,
            siteId,
            externalId: `msg_demo_${siteId}_t1_1`,
            direction: 'inbound',
            fromEmail: 'elena.rossi@example.com',
            fromName: 'Elena Rossi',
            toEmailsJson: ['support@formpulse.io'],
            subject: 'Mapping multi-select answers into a Notion database',
            snippet:
              'When a visitor picks two options in our "Use Case" checkbox step, Notion rejects the payload unless the property is plain text. Is there a multi-select mapping option?',
            bodyText:
              'Hi FormPulse team,\n\nWe love the drop-off chart on our onboarding form. One quick snag: when a visitor picks two options in our "Use Case" checkbox step, our Notion database sync fails unless we switch the column to plain text.\n\nIs there a setting to map checkbox arrays to a Notion Multi-select property?\n\nBest,\nElena',
            receivedAt: daysAgo(now, 0, -5),
          });
        }

        // 9k. Learned rules & Context tree nodes (+ v1 version history)
        await tx.insert(schema.siteLearnedRules).values(
          isClipForge
            ? [
                {
                  uid: `lr_demo_${siteId}_1`,
                  orgId,
                  siteId,
                  text: 'Never promise custom enterprise SLA response times in support replies without founder approval.',
                  source: 'manual',
                  createdBy: email,
                },
                {
                  uid: `lr_demo_${siteId}_2`,
                  orgId,
                  siteId,
                  text: 'Always verify active Stripe plan tier before quoting upgrade proration or refund eligibility.',
                  source: 'review_comment',
                  createdBy: email,
                },
              ]
            : [
                {
                  uid: `lr_demo_${siteId}_1`,
                  orgId,
                  siteId,
                  text: 'Include exact bundle size (12KB gzipped) when answering performance or embed questions.',
                  source: 'manual',
                  createdBy: email,
                },
              ],
        );

        const [rootNode] = await tx
          .insert(schema.siteContextNodes)
          .values({
            siteId,
            parentId: null,
            kind: 'root',
            slug: 'root',
            path: '',
            title: `${spec.name} Knowledge Base`,
            owners: [email],
            domains: ['product', 'support', 'growth'],
            bodyMd: `# ${spec.name}\n\n${spec.descriptionLong}`,
            status: 'active',
            writePolicy: 'human_review',
            factKind: 'general',
            version: 1,
            source: 'human',
            updatedByEmail: email,
          })
          .returning({ id: schema.siteContextNodes.id });

        const [productNode] = await tx
          .insert(schema.siteContextNodes)
          .values({
            siteId,
            parentId: rootNode.id,
            kind: 'domain',
            slug: 'product',
            path: 'product',
            title: 'Product & Positioning',
            owners: [email],
            domains: ['product'],
            bodyMd: `## Overview\n\n${spec.oneLiner}\n\n## Key Features\n${spec.keyFeatures.map((f) => `- ${f}`).join('\n')}`,
            status: 'active',
            writePolicy: 'human_review',
            factKind: 'general',
            version: 1,
            source: 'human',
            updatedByEmail: email,
          })
          .returning({ id: schema.siteContextNodes.id });

        const [pricingNode] = await tx
          .insert(schema.siteContextNodes)
          .values({
            siteId,
            parentId: productNode.id,
            kind: 'leaf',
            slug: 'pricing',
            path: 'product/pricing',
            title: 'Pricing & Refund Policy',
            owners: [email],
            domains: ['product', 'support'],
            bodyMd: isClipForge
              ? '## Plans\n- Creator: $29/mo (60 export minutes)\n- Pro: $49/mo (200 export minutes, brand presets)\n- Team: $99/mo (4 seats, 4K exports, webhooks, 20% annual discount)\n\n## Refunds & Upgrades\n- Upgrades prorate automatically via Stripe Billing Portal.\n- Refunds within 14 days for unused export quota require human approval.'
              : '## Plans\n- Starter: $19/mo (2,500 submissions, Notion + Slack routing)\n- Growth: $39/mo (25,000 submissions, custom domains, drop-off analytics)\n\n## Refunds\n- 14-day self-serve refund policy reviewed by support.',
            status: 'active',
            writePolicy: 'human_review',
            factKind: 'policy',
            version: 1,
            source: 'human',
            updatedByEmail: email,
          })
          .returning({ id: schema.siteContextNodes.id });

        await tx.insert(schema.siteContextNodeVersions).values([
          {
            nodeId: rootNode.id,
            version: 1,
            title: `${spec.name} Knowledge Base`,
            bodyMd: `# ${spec.name}\n\n${spec.descriptionLong}`,
            status: 'active',
            writePolicy: 'human_review',
            factKind: 'general',
            changeType: 'added',
            changedByType: 'human',
            changedByRef: email,
          },
          {
            nodeId: productNode.id,
            version: 1,
            title: 'Product & Positioning',
            bodyMd: `## Overview\n\n${spec.oneLiner}`,
            status: 'active',
            writePolicy: 'human_review',
            factKind: 'general',
            changeType: 'added',
            changedByType: 'human',
            changedByRef: email,
          },
          {
            nodeId: pricingNode.id,
            version: 1,
            title: 'Pricing & Refund Policy',
            bodyMd: `Pricing & refund policy for ${spec.name}.`,
            status: 'active',
            writePolicy: 'human_review',
            factKind: 'policy',
            changeType: 'added',
            changedByType: 'human',
            changedByRef: email,
          },
        ]);
      }

      return { orgId, siteIds };
    });

    const envFile = writeEnv ? writeReviewerEnvFile(envFileArg, email, password) : null;

    // Never output the password.
    console.log(
      JSON.stringify({
        ok: true,
        email,
        orgId: result.orgId,
        orgSlug: REVIEWER_ORG_SLUG,
        siteIds: result.siteIds,
        envFile,
      }),
    );
  } finally {
    await appClient?.end({ timeout: 5 }).catch(() => {});
  }
}

await main().catch((err) => {
  console.error(
    JSON.stringify({
      ok: false,
      error: 'provision_reviewer_failed',
      message: err instanceof Error ? err.message : String(err),
    }),
  );
  process.exit(1);
});
