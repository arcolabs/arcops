import { afterEach, beforeEach, describe, expect, it, mock } from 'bun:test';

import type { ParsedInbound } from '@/lib/inbox';
import {
  agentJobs,
  inboxDrafts,
  inboxMessages,
  inboxThreads,
  mikaTasks,
  organization,
  siteAgentPolicies,
  siteLearnedRules,
  sites,
} from '@/db/schema';

type FakeSite = {
  id: number;
  orgId: string;
  name: string;
  domain: string;
  archivedAt: Date | null;
};

type FakeThread = {
  id: number;
  siteId: number;
  subject: string | null;
  participantEmailsJson: string[];
  status: string;
  lastMessageAt: Date;
  unreadForOps: boolean;
  snoozedUntil: Date | null;
  classification?: string | null;
  classificationReason?: string | null;
};

type FakeMessage = {
  id: number;
  threadId: number;
  siteId: number;
  externalId: string | null;
  direction: string;
  fromEmail: string;
  fromName: string | null;
  bodyText: string | null;
  snippet: string | null;
  receivedAt: Date;
  contentFingerprint?: string | null;
  channelMetaJson?: Record<string, unknown> | null;
};

const state = {
  site: null as FakeSite | null,
  orgMetadata: null as string | null,
  policy: null as {
    enabledWorkflowsJson?: unknown;
    rateLimitsJson?: unknown;
  } | null,
  threads: new Map<number, FakeThread>(),
  messages: new Map<number, FakeMessage>(),
  drafts: [] as Array<Record<string, unknown>>,
  agentJobs: [] as Array<Record<string, unknown>>,
  mikaTasks: [] as Array<Record<string, unknown>>,
  nextThreadId: 100,
  nextMessageId: 500,
  nextDraftId: 700,
};

const emittedEvents: Array<{
  siteId: number;
  type: string;
  data: Record<string, unknown>;
}> = [];
const triageCalls: Array<Record<string, unknown>> = [];
let triageCalledSignal: (() => void) | null = null;

function resetFakeState(opts?: {
  domain?: string;
  orgMetadata?: string | null;
  policy?: { enabledWorkflowsJson?: unknown; rateLimitsJson?: unknown } | null;
}) {
  state.site = {
    id: 42,
    orgId: 'org-local-triage',
    name: 'Test Product',
    domain: opts?.domain ?? 'exampleapp.me',
    archivedAt: null,
  };
  state.orgMetadata = opts?.orgMetadata ?? null;
  state.policy = opts?.policy ?? null;
  state.threads.clear();
  state.messages.clear();
  state.drafts.length = 0;
  state.agentJobs.length = 0;
  state.mikaTasks.length = 0;
  state.nextThreadId = 100;
  state.nextMessageId = 500;
  state.nextDraftId = 700;
  emittedEvents.length = 0;
  triageCalls.length = 0;
  triageCalledSignal = null;
}

function sqlQueryText(query: unknown): string {
  if (!query || typeof query !== 'object') return String(query ?? '');
  const chunks = (query as { queryChunks?: unknown[] }).queryChunks;
  if (!Array.isArray(chunks)) return JSON.stringify(query);
  return chunks
    .map((chunk) => {
      if (chunk && typeof chunk === 'object' && 'value' in chunk) {
        const val = (chunk as { value?: unknown }).value;
        return Array.isArray(val) ? val.join('') : String(val ?? '');
      }
      return '';
    })
    .join('');
}

function selectResultForTable(table: unknown): unknown[] {
  if (table === sites) {
    return state.site ? [state.site] : [];
  }
  if (table === organization) {
    return state.site ? [{ metadata: state.orgMetadata }] : [];
  }
  if (table === siteAgentPolicies) {
    return state.policy ? [state.policy] : [];
  }
  if (table === inboxThreads) {
    // Handles both unread-count aggregate and candidate/existing thread reads.
    const all = [...state.threads.values()];
    const unreadCount = all.filter(
      (t) => t.unreadForOps && t.status !== 'closed' && t.status !== 'spam',
    ).length;
    if (all.length === 0) return [{ n: unreadCount }];
    return all.map((t) => ({ ...t, n: unreadCount }));
  }
  if (table === inboxMessages) {
    return [...state.messages.values()];
  }
  if (table === inboxDrafts) {
    return state.drafts;
  }
  if (table === mikaTasks) {
    return state.mikaTasks;
  }
  if (table === siteLearnedRules) {
    return [];
  }
  return [];
}

function makeSelectChain(table: unknown): unknown {
  const rows = selectResultForTable(table);
  const base = {
    then: (resolve: (value: unknown) => unknown) => resolve(rows),
  };
  return new Proxy(base, {
    get(target, prop) {
      if (prop === 'then') return target.then;
      return () => makeSelectChain(table);
    },
  });
}

function makeFakeDb(): any {
  const handle: any = {
    select: () => ({
      from: (table: unknown) => makeSelectChain(table),
    }),
    insert: (table: unknown) => ({
      values: (val: Record<string, unknown>) => {
        const execInsert = () => {
          if (table === inboxThreads) {
            const id = ++state.nextThreadId;
            const thread: FakeThread = {
              id,
              siteId: Number(val.siteId),
              subject: (val.subject as string | null) ?? null,
              participantEmailsJson: (val.participantEmailsJson as string[]) ?? [],
              status: String(val.status ?? 'open'),
              lastMessageAt: (val.lastMessageAt as Date) ?? new Date(),
              unreadForOps: Boolean(val.unreadForOps),
              snoozedUntil: null,
              classification: (val.classification as string | null | undefined) ?? null,
              classificationReason: (val.classificationReason as string | null | undefined) ?? null,
            };
            state.threads.set(id, thread);
            return [{ id }];
          }
          if (table === inboxMessages) {
            const externalId = (val.externalId as string | null) ?? null;
            if (
              ignoreConflicts &&
              externalId &&
              [...state.messages.values()].some((m) => m.externalId === externalId)
            ) {
              return [];
            }
            const id = ++state.nextMessageId;
            const msg: FakeMessage = {
              id,
              threadId: Number(val.threadId),
              siteId: Number(val.siteId),
              externalId,
              direction: String(val.direction ?? 'inbound'),
              fromEmail: String(val.fromEmail ?? ''),
              fromName: (val.fromName as string | null) ?? null,
              bodyText: (val.bodyText as string | null) ?? null,
              snippet: (val.snippet as string | null) ?? null,
              receivedAt: (val.receivedAt as Date) ?? new Date(),
              contentFingerprint: (val.contentFingerprint as string | null | undefined) ?? null,
              channelMetaJson:
                (val.channelMetaJson as Record<string, unknown> | null | undefined) ?? null,
            };
            state.messages.set(id, msg);
            return [{ id }];
          }
          if (table === inboxDrafts) {
            const id = ++state.nextDraftId;
            state.drafts.push({ id, sentAt: null, ...val });
            return [{ id }];
          }
          if (table === mikaTasks) {
            state.mikaTasks.push({ ...val });
            return [{ taskUid: String(val.taskUid ?? 'mtask_test') }];
          }
          return [{ id: 1 }];
        };
        let ignoreConflicts = false;
        const chain: any = {
          onConflictDoNothing: () => {
            ignoreConflicts = true;
            return chain;
          },
          returning: async () => execInsert(),
          then: (resolve: (value: unknown) => unknown) => resolve(execInsert()),
        };
        return chain;
      },
    }),
    update: (table: unknown) => ({
      set: (patch: Record<string, unknown>) => ({
        where: async () => {
          if (table === inboxThreads) {
            for (const thread of state.threads.values()) {
              Object.assign(thread, patch);
            }
          }
          if (table === inboxDrafts) {
            for (const draft of state.drafts) {
              Object.assign(draft, patch);
            }
          }
          if (table === agentJobs) {
            for (const job of state.agentJobs) {
              Object.assign(job, patch);
            }
          }
          return [];
        },
      }),
    }),
    delete: () => ({
      where: async () => [],
    }),
    execute: async (query: unknown) => {
      const text = sqlQueryText(query);
      if (text.includes('FROM sites')) {
        return state.site ? [{ org_id: state.site.orgId }] : [];
      }
      if (text.includes('FROM inbox_threads')) {
        return [...state.threads.values()];
      }
      return [];
    },
    transaction: async (fn: (tx: unknown) => Promise<unknown>) => fn(handle),
  };
  return handle;
}

const fakeDb = makeFakeDb();

mock.module('@/db/client', () => ({
  db: fakeDb,
}));

let inLocalTriageSuite = false;

const emitSpecifier: string = '@/lib/events/emit?triage-guard=1';
const realEmit = (await import(emitSpecifier)) as typeof import('@/lib/events/emit');

mock.module('@/lib/events/emit', () => ({
  ...realEmit,
  emitSiteEvent: async (
    siteId: number,
    type: string,
    data: Record<string, unknown>,
    ...rest: unknown[]
  ): Promise<unknown> => {
    if (!inLocalTriageSuite) {
      return (realEmit.emitSiteEvent as (...args: unknown[]) => unknown)(
        siteId,
        type,
        data,
        ...rest,
      );
    }
    emittedEvents.push({ siteId, type, data });
    return null;
  },
  emitEvent: async (...args: unknown[]): Promise<unknown> => {
    if (!inLocalTriageSuite) {
      return (realEmit.emitEvent as (...a: unknown[]) => unknown)(...args);
    }
    return null;
  },
  resolveSiteOrg: async (...args: unknown[]): Promise<unknown> => {
    if (!inLocalTriageSuite) {
      return (realEmit.resolveSiteOrg as (...a: unknown[]) => unknown)(...args);
    }
    return state.site ? { orgId: state.site.orgId, domain: state.site.domain } : null;
  },
}));

const inboxSpecifier: string = '@/lib/inbox?triage-guard=1';
const realInbox = (await import(inboxSpecifier)) as typeof import('@/lib/inbox');
mock.module('@/lib/inbox', () => realInbox);

const {
  DEFAULT_LOCAL_TRIAGE_DOMAINS,
  extractAutoResponderHeaders,
  handleInboundWebhook,
  isAutoResponderInbound,
  isCloudTriageDisabledByPolicy,
  isSelfManagedLocalTriageDomain,
} = realInbox;

const localTriageSpecifier: string = '@/lib/inbox-local-triage?triage-guard=1';
const realLocalTriage = (await import(
  localTriageSpecifier
)) as typeof import('@/lib/inbox-local-triage');
mock.module('@/lib/inbox-local-triage', () => realLocalTriage);
const { loadSiteTriagePolicyState } = realLocalTriage;

const draftsRouteSpecifier: string =
  '@/routes/api/sites/$id/inbox/threads/$threadId/drafts?triage-guard=1';
const { handler: draftsHandler } = (await import(
  draftsRouteSpecifier
)) as typeof import('@/routes/api/sites/$id/inbox/threads/$threadId/drafts');

function makeInbound(overrides: Partial<ParsedInbound> = {}): ParsedInbound {
  return {
    messageId: `<msg-${Math.random().toString(36).slice(2)}@customer.test>`,
    envelopeTo: 'support@exampleapp.me',
    from: { email: 'alice@customer.test', name: 'Alice' },
    to: ['support@exampleapp.me'],
    cc: [],
    subject: 'API key billing question',
    text: 'Hi team, my topup failed today.',
    html: null,
    attachments: [],
    receivedAt: new Date().toISOString(),
    ...overrides,
  };
}

let savedControlUrl: string | undefined;
let savedControlSecret: string | undefined;
let savedLocalDomains: string | undefined;
let savedBillingEnforcement: string | undefined;

beforeEach(() => {
  inLocalTriageSuite = true;
  savedControlUrl = process.env.EMPLOYEE_CONTROL_URL;
  savedControlSecret = process.env.EMPLOYEE_CONTROL_SECRET;
  savedLocalDomains = process.env.NOUS_LOCAL_TRIAGE_DOMAINS;
  savedBillingEnforcement = process.env.ARCOPS_BILLING_ENFORCEMENT_ENABLED;
  process.env.EMPLOYEE_CONTROL_URL = 'http://127.0.0.1:8081';
  process.env.EMPLOYEE_CONTROL_SECRET = 'test-employee-control-secret-32-chars';
  process.env.ARCOPS_BILLING_ENFORCEMENT_ENABLED = '0';
  delete process.env.NOUS_LOCAL_TRIAGE_DOMAINS;
  resetFakeState();
});

afterEach(() => {
  inLocalTriageSuite = false;
  if (savedControlUrl === undefined) delete process.env.EMPLOYEE_CONTROL_URL;
  else process.env.EMPLOYEE_CONTROL_URL = savedControlUrl;
  if (savedControlSecret === undefined) delete process.env.EMPLOYEE_CONTROL_SECRET;
  else process.env.EMPLOYEE_CONTROL_SECRET = savedControlSecret;
  if (savedLocalDomains === undefined) delete process.env.NOUS_LOCAL_TRIAGE_DOMAINS;
  else process.env.NOUS_LOCAL_TRIAGE_DOMAINS = savedLocalDomains;
  if (savedBillingEnforcement === undefined) delete process.env.ARCOPS_BILLING_ENFORCEMENT_ENABLED;
  else process.env.ARCOPS_BILLING_ENFORCEMENT_ENABLED = savedBillingEnforcement;
});

describe('isSelfManagedLocalTriageDomain', () => {
  it('defaults to no built-in domains when NOUS_LOCAL_TRIAGE_DOMAINS is unset', () => {
    expect(DEFAULT_LOCAL_TRIAGE_DOMAINS).toEqual([]);
    for (const domain of [
      'exampleapp.me',
      'exampleco.example.com',
      'arcops.cc',
      'thirdparty-saas.com',
      '',
      null,
    ]) {
      expect(isSelfManagedLocalTriageDomain(domain)).toBe(false);
    }
  });

  it('matches domains and subdomains configured via NOUS_LOCAL_TRIAGE_DOMAINS case-insensitively', () => {
    const env = 'Custom-Bridge.dev, https://www.partner.io/, example-local.test';
    expect(isSelfManagedLocalTriageDomain('custom-bridge.dev', env)).toBe(true);
    expect(isSelfManagedLocalTriageDomain('PARTNER.IO', env)).toBe(true);
    expect(isSelfManagedLocalTriageDomain('https://www.partner.io/', env)).toBe(true);
    expect(isSelfManagedLocalTriageDomain('support.example-local.test', env)).toBe(true);
    expect(isSelfManagedLocalTriageDomain('not-partner.io', env)).toBe(false);
    expect(isSelfManagedLocalTriageDomain('other.com', env)).toBe(false);
  });
});

describe('isCloudTriageDisabledByPolicy', () => {
  it('detects opt-out flags on site policy and organization metadata', () => {
    expect(isCloudTriageDisabledByPolicy({ enabledWorkflowsJson: { inbox_triage: false } })).toBe(
      true,
    );
    expect(isCloudTriageDisabledByPolicy({ enabledWorkflowsJson: { cloud_triage: false } })).toBe(
      true,
    );
    expect(isCloudTriageDisabledByPolicy({ rateLimitsJson: { cloudTriage: false } })).toBe(true);
    expect(isCloudTriageDisabledByPolicy({ rateLimitsJson: { disableCloudTriage: true } })).toBe(
      true,
    );
    expect(
      isCloudTriageDisabledByPolicy({
        orgMetadata: JSON.stringify({ _arcops_settings: { cloudTriage: false } }),
      }),
    ).toBe(true);
    expect(
      isCloudTriageDisabledByPolicy({
        orgMetadata: JSON.stringify({ _arcops_settings: { disableCloudTriage: true } }),
      }),
    ).toBe(true);

    expect(
      isCloudTriageDisabledByPolicy({
        enabledWorkflowsJson: { inbox_triage: true },
        rateLimitsJson: { cloudTriage: true },
        orgMetadata: JSON.stringify({ _arcops_settings: { autoReview: true } }),
      }),
    ).toBe(false);
  });
});

describe('isAutoResponderInbound', () => {
  it('detects auto-responder senders, subjects, and RFC loop headers', () => {
    for (const sender of [
      'no-reply@accounts.google.com',
      'NoReply@stripe.com',
      'MAILER-DAEMON@mx.example.com',
      'postmaster@mail.example.com',
      'bounce@amazonses.com',
      'auto-reply@acme.test',
      'autoreply@acme.test',
    ]) {
      expect(isAutoResponderInbound({ fromEmail: sender, subject: 'Notice' })).toBe(true);
    }

    for (const subject of [
      'Automatic Reply: I am away',
      'Auto-Reply: Support ticket',
      'Auto Reply: Vacation',
      'Out of Office: Re: Question',
      'Undeliverable: Invoice',
      'Delivery Status Notification (Failure)',
      'Mail delivery failed: returning message to sender',
    ]) {
      expect(isAutoResponderInbound({ fromEmail: 'user@example.com', subject })).toBe(true);
    }

    expect(
      isAutoResponderInbound({
        fromEmail: 'user@example.com',
        subject: 'Re: Help',
        headers: { 'Auto-Submitted': 'auto-replied' },
      }),
    ).toBe(true);
    expect(
      isAutoResponderInbound({
        fromEmail: 'user@example.com',
        subject: 'Re: Help',
        headers: { 'auto-submitted': 'auto-generated; owner=1' },
      }),
    ).toBe(true);
    expect(
      isAutoResponderInbound({
        fromEmail: 'user@example.com',
        subject: 'Re: Help',
        headers: { 'X-Auto-Response-Suppress': 'All' },
      }),
    ).toBe(true);
    expect(
      isAutoResponderInbound({
        fromEmail: 'user@example.com',
        subject: 'Digest',
        headers: { Precedence: 'bulk' },
      }),
    ).toBe(true);
    expect(
      isAutoResponderInbound({
        fromEmail: 'user@example.com',
        subject: 'Away',
        headers: { Precedence: 'auto_reply' },
      }),
    ).toBe(true);
  });

  it('allows normal human emails including Auto-Submitted: no', () => {
    expect(
      isAutoResponderInbound({
        fromEmail: 'alice@customer.test',
        subject: 'Need help with automatic billing',
        headers: {
          'Auto-Submitted': 'no',
          Precedence: 'normal',
        },
      }),
    ).toBe(false);
    expect(
      isAutoResponderInbound({
        fromEmail: 'alice@customer.test',
        subject: 'Re: API error',
        headers: { 'Auto-Submitted': 'NO; charset=utf-8' },
      }),
    ).toBe(false);
  });

  it('allows automated notifications while still blocking bounces, auto-replies, and OOO loops', () => {
    expect(
      isAutoResponderInbound({
        fromEmail: 'no-reply@substack.com',
        subject: '974156 is your Substack verification code',
        headers: {
          'Auto-Submitted': 'auto-generated',
          'X-Auto-Response-Suppress': 'All',
          Precedence: 'bulk',
        },
        allowAutomatedNotification: true,
      }),
    ).toBe(false);

    for (const blocked of [
      {
        fromEmail: 'mailer-daemon@substack.com',
        subject: 'Verification notice',
      },
      {
        fromEmail: 'auto-reply@example.com',
        subject: 'Verify your email',
      },
      {
        fromEmail: 'no-reply@example.com',
        subject: 'Automatic Reply: Verify your email',
      },
      {
        fromEmail: 'no-reply@example.com',
        subject: 'Out of Office: Verify your email',
      },
      {
        fromEmail: 'no-reply@example.com',
        subject: 'Verify your email',
        headers: { 'Auto-Submitted': 'auto-replied; owner=1' },
      },
      {
        fromEmail: 'no-reply@example.com',
        subject: 'Verify your email',
        headers: { Precedence: 'auto_reply' },
      },
    ]) {
      expect(
        isAutoResponderInbound({
          ...blocked,
          allowAutomatedNotification: true,
        }),
      ).toBe(true);
    }
  });

  it('extractAutoResponderHeaders extracts from Map-like and plain header bags', () => {
    const mapHeaders = new Map<string, unknown>([
      ['auto-submitted', 'auto-replied'],
      ['X-Auto-Response-Suppress', 'All'],
      ['x-unrelated', 'ignore-me'],
    ]);
    expect(extractAutoResponderHeaders(mapHeaders)).toEqual({
      'auto-submitted': 'auto-replied',
      'x-auto-response-suppress': 'All',
    });

    expect(
      extractAutoResponderHeaders({
        Precedence: 'bulk',
        Subject: 'Hello',
      }),
    ).toEqual({
      precedence: 'bulk',
    });

    expect(extractAutoResponderHeaders({ Subject: 'Hello' })).toBeUndefined();
  });
});

describe('handleInboundWebhook & triggerMikaInboundTriage local-triage & loop guards', () => {
  it('skips cloud Mika triage for NOUS_LOCAL_TRIAGE_DOMAINS, emits inbox.message.received, and keeps thread open/unread', async () => {
    process.env.NOUS_LOCAL_TRIAGE_DOMAINS = 'local-alpha.example, local-beta.example';
    for (const domain of ['Local-Alpha.Example', 'local-beta.example']) {
      resetFakeState({ domain });
      const res = await handleInboundWebhook(
        makeInbound({
          envelopeTo: `support@${domain.toLowerCase()}`,
          to: [`support@${domain.toLowerCase()}`],
        }),
        { siteId: 42, expectedAddress: `support@${domain.toLowerCase()}` },
      );

      expect(res).toMatchObject({ siteId: 42 });
      expect(triageCalls).toHaveLength(0);
      expect(emittedEvents).toHaveLength(1);
      expect(emittedEvents[0]?.type).toBe('inbox.message.received');
      const thread = [...state.threads.values()][0];
      expect(thread?.status).toBe('open');
      expect(thread?.unreadForOps).toBe(true);
    }
  });

  it('skips cloud Mika triage when NOUS_LOCAL_TRIAGE_DOMAINS matches siteRow.domain', async () => {
    resetFakeState({ domain: 'Custom-Local.example' });
    process.env.NOUS_LOCAL_TRIAGE_DOMAINS = 'other.dev, custom-local.example';

    await handleInboundWebhook(
      makeInbound({
        envelopeTo: 'support@custom-local.example',
        to: ['support@custom-local.example'],
      }),
      { siteId: 42, expectedAddress: 'support@custom-local.example' },
    );

    expect(triageCalls).toHaveLength(0);
    expect(emittedEvents).toHaveLength(1);
    expect(emittedEvents[0]?.type).toBe('inbox.message.received');
    const thread = [...state.threads.values()][0];
    expect(thread?.status).toBe('open');
    expect(thread?.unreadForOps).toBe(true);
  });

  it('skips cloud Mika triage when site or org policy disables cloud triage', async () => {
    resetFakeState({
      domain: 'thirdparty.example',
      policy: { enabledWorkflowsJson: { inbox_triage: false } },
    });
    await handleInboundWebhook(
      makeInbound({
        envelopeTo: 'support@thirdparty.example',
        to: ['support@thirdparty.example'],
      }),
      { siteId: 42, expectedAddress: 'support@thirdparty.example' },
    );
    expect(triageCalls).toHaveLength(0);
    expect(emittedEvents).toHaveLength(1);
    expect([...state.threads.values()][0]).toMatchObject({ status: 'open', unreadForOps: true });

    resetFakeState({
      domain: 'thirdparty.example',
      orgMetadata: JSON.stringify({ _arcops_settings: { cloudTriage: false } }),
    });
    await handleInboundWebhook(
      makeInbound({
        envelopeTo: 'support@thirdparty.example',
        to: ['support@thirdparty.example'],
      }),
      { siteId: 42, expectedAddress: 'support@thirdparty.example' },
    );
    expect(triageCalls).toHaveLength(0);
    expect(emittedEvents).toHaveLength(1);
    expect([...state.threads.values()][0]).toMatchObject({ status: 'open', unreadForOps: true });
  });

  it('marks auto-responder emails closed (unreadForOps: false) and skips triage + notifications', async () => {
    // 1. Sender loop guard
    resetFakeState({ domain: 'thirdparty.example' });
    await handleInboundWebhook(
      makeInbound({
        from: { email: 'NoReply@notifications.vendor', name: 'Vendor' },
        envelopeTo: 'support@thirdparty.example',
        to: ['support@thirdparty.example'],
      }),
      { siteId: 42, expectedAddress: 'support@thirdparty.example' },
    );
    expect(triageCalls).toHaveLength(0);
    expect(emittedEvents).toHaveLength(0);
    expect([...state.threads.values()][0]).toMatchObject({ status: 'closed', unreadForOps: false });

    // 2. Auto-Submitted header loop guard on existing open thread preserves status/unread/snooze
    resetFakeState({ domain: 'thirdparty.example' });
    const existingSnooze = new Date(Date.now() + 3_600_000);
    state.threads.set(77, {
      id: 77,
      siteId: 42,
      subject: 'Your ticket',
      participantEmailsJson: ['alice@customer.test'],
      status: 'open',
      lastMessageAt: new Date(Date.now() - 60_000),
      unreadForOps: true,
      snoozedUntil: existingSnooze,
    });
    state.messages.set(88, {
      id: 88,
      threadId: 77,
      siteId: 42,
      externalId: '<orig-88@arcops.cc>',
      direction: 'outbound',
      fromEmail: 'support@thirdparty.example',
      fromName: null,
      bodyText: 'How can we help?',
      snippet: 'How can we help?',
      receivedAt: new Date(Date.now() - 60_000),
    });

    await handleInboundWebhook(
      makeInbound({
        from: { email: 'alice@customer.test', name: 'Alice' },
        envelopeTo: 'support@thirdparty.example',
        to: ['support@thirdparty.example'],
        inReplyTo: '<orig-88@arcops.cc>',
        headers: { 'Auto-Submitted': 'auto-replied' },
      }),
      { siteId: 42, expectedAddress: 'support@thirdparty.example' },
    );
    expect(triageCalls).toHaveLength(0);
    expect(emittedEvents).toHaveLength(0);
    expect(state.threads.get(77)).toMatchObject({
      status: 'open',
      unreadForOps: true,
      snoozedUntil: existingSnooze,
    });

    // 3. X-Auto-Response-Suppress header loop guard
    resetFakeState({ domain: 'exampleapp.me' });
    await handleInboundWebhook(
      makeInbound({
        headers: { 'X-Auto-Response-Suppress': 'All' },
      }),
      { siteId: 42, expectedAddress: 'support@exampleapp.me' },
    );
    expect(triageCalls).toHaveLength(0);
    expect(emittedEvents).toHaveLength(0);
    expect([...state.threads.values()][0]).toMatchObject({ status: 'closed', unreadForOps: false });
  });

  it('applies inbound email shield verdicts, suppresses notifications on phishing/marketing, and keeps real support open', async () => {
    resetFakeState({ domain: 'exampleapp.me' });
    await handleInboundWebhook(
      makeInbound({
        from: { email: 'info@rp.minometric.com', name: 'Amazon Web Services' },
        subject: 'Action Required: Your AWS account is suspended',
        text: 'Your Amazon Web Services billing balance is overdue. Verify your account immediately.',
      }),
      { siteId: 42, expectedAddress: 'support@exampleapp.me' },
    );
    expect(emittedEvents).toHaveLength(0);
    expect([...state.threads.values()][0]).toMatchObject({
      status: 'spam',
      unreadForOps: false,
      classification: 'phishing',
    });
    const phishMsg = [...state.messages.values()][0];
    expect(phishMsg?.contentFingerprint).toMatch(/^[0-9a-f]{32}$/);
    expect((phishMsg?.channelMetaJson as any)?.email_shield?.classification).toBe('phishing');

    resetFakeState({ domain: 'exampleapp.me' });
    await handleInboundWebhook(
      makeInbound({
        from: { email: 'sam@wired.business', name: 'Sam' },
        subject: 'Weekly Growth Digest',
        text: 'This week in SaaS. Unsubscribe anytime at https://wired.business/unsubscribe',
        headers: { 'list-unsubscribe': '<https://wired.business/unsubscribe>' },
      }),
      { siteId: 42, expectedAddress: 'support@exampleapp.me' },
    );
    expect(emittedEvents).toHaveLength(0);
    expect([...state.threads.values()][0]).toMatchObject({
      status: 'closed',
      unreadForOps: false,
      classification: 'marketing',
    });

    resetFakeState({ domain: 'exampleapp.me' });
    await handleInboundWebhook(
      makeInbound({
        from: { email: 'alice@customer.test', name: 'Alice' },
        subject: 'ETH top-up not credited',
        text: 'Hi team, I sent 0.1 ETH 15 minutes ago and it is still not showing on my balance.',
      }),
      { siteId: 42, expectedAddress: 'support@exampleapp.me' },
    );
    expect(emittedEvents).toHaveLength(1);
    expect(emittedEvents[0]?.type).toBe('inbox.message.received');
    expect([...state.threads.values()][0]).toMatchObject({
      status: 'open',
      unreadForOps: true,
      classification: 'support',
    });

    resetFakeState({ domain: 'exampleapp.me' });
    await handleInboundWebhook(
      makeInbound({
        from: { email: 'noreply@notify.cloudflare.com', name: 'Cloudflare' },
        subject: 'SSL certificate renewed for exampleapp.me',
        text: 'Your Cloudflare Universal SSL certificate for exampleapp.me has been renewed.',
        trustedAuthResults: 'mx.cloudflare.net; dmarc=pass header.from=notify.cloudflare.com',
      }),
      { siteId: 42, expectedAddress: 'support@exampleapp.me' },
    );
    expect(emittedEvents).toHaveLength(1);
    expect(emittedEvents[0]?.type).toBe('inbox.message.received');
    expect([...state.threads.values()][0]).toMatchObject({
      status: 'open',
      unreadForOps: true,
      classification: 'support',
    });

    // Forged raw MIME Authentication-Results without trustedAuthResults must NOT bypass noreply prefix guard.
    resetFakeState({ domain: 'exampleapp.me' });
    await handleInboundWebhook(
      makeInbound({
        from: { email: 'noreply@notify.cloudflare.com', name: 'Cloudflare' },
        subject: 'Notice',
        text: 'Raw MIME only without trusted gateway verification.',
        headers: {
          'authentication-results': 'mx.evil.test; dmarc=pass header.from=notify.cloudflare.com',
        },
      }),
      { siteId: 42, expectedAddress: 'support@exampleapp.me' },
    );
    expect(emittedEvents).toHaveLength(0);
    expect([...state.threads.values()][0]).toMatchObject({
      status: 'closed',
      unreadForOps: false,
      classification: 'auto_reply',
    });

    // Bounce / mailer-daemon on a DMARC-verified protected domain is still silently closed as auto_reply.
    resetFakeState({ domain: 'exampleapp.me' });
    await handleInboundWebhook(
      makeInbound({
        from: { email: 'mailer-daemon@stripe.com', name: 'Mail Delivery Subsystem' },
        subject: 'Notice',
        text: 'Message delivery delay notification.',
        trustedAuthResults: 'mx.cloudflare.net; dmarc=pass header.from=stripe.com',
      }),
      { siteId: 42, expectedAddress: 'support@exampleapp.me' },
    );
    expect(emittedEvents).toHaveLength(0);
    expect([...state.threads.values()][0]).toMatchObject({
      status: 'closed',
      unreadForOps: false,
      classification: 'auto_reply',
    });

    // Consecutive OTP resends from the same no-reply sender with the same subject
    // match the open support thread (Layer 0) and must stay open/unread with
    // suppress_auto_draft: true instead of being reclassified as auto_reply.
    resetFakeState({ domain: 'exampleapp.me' });
    await handleInboundWebhook(
      makeInbound({
        from: { email: 'no-reply@substack.com', name: 'Substack' },
        subject: '登录验证码',
        text: '您的验证码：482910，请在 5 分钟内输入完成验证。',
        headers: {
          'list-unsubscribe': '<https://email.mg1.substack.com/unsubscribe>',
          'auto-submitted': 'auto-generated',
          precedence: 'bulk',
        },
      }),
      { siteId: 42, expectedAddress: 'support@exampleapp.me' },
    );
    await handleInboundWebhook(
      makeInbound({
        messageId: '<otp-resend-2@substack.com>',
        from: { email: 'no-reply@substack.com', name: 'Substack' },
        subject: '登录验证码',
        text: '您的验证码：654321，请在 5 分钟内输入完成验证。',
        headers: {
          'list-unsubscribe': '<https://email.mg1.substack.com/unsubscribe>',
          'auto-submitted': 'auto-generated',
          precedence: 'bulk',
        },
      }),
      { siteId: 42, expectedAddress: 'support@exampleapp.me' },
    );
    expect(emittedEvents).toHaveLength(2);
    expect([...state.threads.values()]).toHaveLength(1);
    expect([...state.threads.values()][0]).toMatchObject({
      status: 'open',
      unreadForOps: true,
      classification: 'support',
      classificationReason: 'transactional_verification_exempt',
    });
    expect([...state.messages.values()]).toHaveLength(2);
    for (const msg of state.messages.values()) {
      expect(
        (msg.channelMetaJson?.email_shield as Record<string, unknown> | undefined)
          ?.suppress_auto_draft,
      ).toBe(true);
    }

    // Inbound blocked sender onto an existing open thread transitions it to spam and cancels queued auto-jobs in tx.
    resetFakeState({
      domain: 'exampleapp.me',
      policy: { rateLimitsJson: { inboxBlocklist: ['blocked@spammer.test'] } },
    });
    state.threads.set(101, {
      id: 101,
      siteId: 42,
      subject: 'Initial subject',
      participantEmailsJson: ['blocked@spammer.test'],
      status: 'open',
      lastMessageAt: new Date(Date.now() - 60_000),
      unreadForOps: true,
      snoozedUntil: null,
      classification: 'support',
    });
    state.messages.set(501, {
      id: 501,
      threadId: 101,
      siteId: 42,
      externalId: '<first-501@spammer.test>',
      direction: 'inbound',
      fromEmail: 'blocked@spammer.test',
      fromName: 'Spammer',
      bodyText: 'Initial body',
      snippet: 'Initial body',
      receivedAt: new Date(Date.now() - 60_000),
    });
    state.agentJobs.push({
      id: 88,
      threadId: 101,
      status: 'queued',
      triggerMessageId: 501,
      manualOverride: false,
    });
    await handleInboundWebhook(
      makeInbound({
        from: { email: 'blocked@spammer.test', name: 'Spammer' },
        subject: 'Re: Initial subject',
        inReplyTo: '<first-501@spammer.test>',
        text: 'Second blocked message',
      }),
      { siteId: 42, expectedAddress: 'support@exampleapp.me' },
    );
    expect(state.threads.get(101)?.status).toBe('spam');
    expect(state.agentJobs[0]).toMatchObject({
      status: 'canceled',
      errorMessage: 'thread_spam',
    });

    // Duplicate Message-ID redelivery from a blocked sender onto an existing open thread
    // is a pure no-op: leaves existing open thread, pending drafts, and queued agentJobs untouched.
    resetFakeState({
      domain: 'exampleapp.me',
      policy: { rateLimitsJson: { inboxBlocklist: ['blocked@spammer.test'] } },
    });
    state.threads.set(101, {
      id: 101,
      siteId: 42,
      subject: 'Initial subject',
      participantEmailsJson: ['blocked@spammer.test'],
      status: 'open',
      lastMessageAt: new Date(Date.now() - 60_000),
      unreadForOps: true,
      snoozedUntil: null,
      classification: 'support',
    });
    state.messages.set(501, {
      id: 501,
      threadId: 101,
      siteId: 42,
      externalId: '<dup-501@spammer.test>',
      direction: 'inbound',
      fromEmail: 'blocked@spammer.test',
      fromName: 'Spammer',
      bodyText: 'Initial body',
      snippet: 'Initial body',
      receivedAt: new Date(Date.now() - 60_000),
    });
    state.drafts.push({
      id: 701,
      threadId: 101,
      siteId: 42,
      status: 'pending',
      sentAt: null,
      bodyText: 'Pending operator draft',
    });
    state.agentJobs.push({
      id: 89,
      threadId: 101,
      status: 'queued',
      triggerMessageId: 501,
      manualOverride: false,
      errorMessage: null,
    });
    const dupRes = await handleInboundWebhook(
      makeInbound({
        messageId: '<dup-501@spammer.test>',
        from: { email: 'blocked@spammer.test', name: 'Spammer' },
        subject: 'Re: Initial subject',
        inReplyTo: '<dup-501@spammer.test>',
        text: 'Duplicate delivery',
      }),
      { siteId: 42, expectedAddress: 'support@exampleapp.me' },
    );
    expect(dupRes).toMatchObject({ siteId: 42, threadId: 101, messageId: 501 });
    expect(emittedEvents).toHaveLength(0);
    expect(state.threads.get(101)?.status).toBe('open');
    expect(state.drafts[0]?.status).toBe('pending');
    expect(state.agentJobs[0]).toMatchObject({
      status: 'queued',
      errorMessage: null,
    });
  });
});

function fakeRes() {
  const res: any = {
    statusCode: 0,
    headers: {} as Record<string, string>,
    body: undefined as unknown,
    setHeader(k: string, v: string) {
      res.headers[k.toLowerCase()] = v;
      return res;
    },
    status(n: number) {
      res.statusCode = n;
      return res;
    },
    json(o: unknown) {
      res.body = o;
      return res;
    },
    end() {
      return res;
    },
  };
  return res;
}

describe('secondary Mika mail-drafting entry points respect local triage guard', () => {
  it('drafts route action=revise returns 409 local_triage_managed for self-managed and policy-disabled sites', async () => {
    const invokeRevise = async () => {
      const res = fakeRes();
      await draftsHandler(
        {
          method: 'POST',
          query: { id: '42', threadId: '91' },
          body: {
            action: 'revise',
            instruction: 'Make it shorter',
            current_body: 'Hello customer',
          },
          headers: {},
          user: { userId: 1, email: 'kai@arco.test' },
          org: { orgId: 'org-local-triage', siteConstraint: null, source: 'session' },
        },
        res,
      );
      return res;
    };

    // 1. Self-managed domain -> 409 local_triage_managed
    process.env.NOUS_LOCAL_TRIAGE_DOMAINS = 'local-managed.example';
    resetFakeState({ domain: 'local-managed.example' });
    state.threads.set(91, {
      id: 91,
      siteId: 42,
      subject: 'API help',
      participantEmailsJson: ['alice@customer.test'],
      status: 'open',
      lastMessageAt: new Date(),
      unreadForOps: true,
      snoozedUntil: null,
    });
    const localRes = await invokeRevise();
    expect(localRes.statusCode).toBe(409);
    expect(localRes.body).toMatchObject({ error: { code: 'local_triage_managed' } });
    expect(triageCalls).toHaveLength(0);

    // 2. Policy opt-out on third-party domain -> 409 local_triage_managed
    resetFakeState({
      domain: 'thirdparty.example',
      orgMetadata: JSON.stringify({ _arcops_settings: { cloudTriage: false } }),
    });
    state.threads.set(91, {
      id: 91,
      siteId: 42,
      subject: 'API help',
      participantEmailsJson: ['alice@customer.test'],
      status: 'open',
      lastMessageAt: new Date(),
      unreadForOps: true,
      snoozedUntil: null,
    });
    const policyRes = await invokeRevise();
    expect(policyRes.statusCode).toBe(409);
    expect(policyRes.body).toMatchObject({ error: { code: 'local_triage_managed' } });
    expect(triageCalls).toHaveLength(0);

    // 3. Enabled third-party domain -> 410 cloud_triage_retired
    resetFakeState({ domain: 'thirdparty.example' });
    state.threads.set(91, {
      id: 91,
      siteId: 42,
      subject: 'API help',
      participantEmailsJson: ['alice@customer.test'],
      status: 'open',
      lastMessageAt: new Date(),
      unreadForOps: true,
      snoozedUntil: null,
    });
    const retiredRes = await invokeRevise();
    expect(retiredRes.statusCode).toBe(410);
    expect(retiredRes.body).toMatchObject({ error: { code: 'cloud_triage_retired' } });
    expect(triageCalls).toHaveLength(0);
  });

  it('loadSiteTriagePolicyState propagates DB errors and inbound/draft handlers fail closed', async () => {
    const throwingDb = {
      select: () => ({
        from: () => ({
          where: () => ({
            limit: async () => {
              throw new Error('transient_db_failure');
            },
          }),
        }),
      }),
    } as any;

    await expect(loadSiteTriagePolicyState(throwingDb, 42, 'org-local-triage')).rejects.toThrow(
      'transient_db_failure',
    );

    resetFakeState({ domain: 'thirdparty.example' });
    state.threads.set(91, {
      id: 91,
      siteId: 42,
      subject: 'API help',
      participantEmailsJson: ['alice@customer.test'],
      status: 'open',
      lastMessageAt: new Date(),
      unreadForOps: true,
      snoozedUntil: null,
    });

    const origSelect = fakeDb.select;
    fakeDb.select = () => ({
      from: (table: unknown) => {
        if (table === siteAgentPolicies) {
          return {
            where: () => ({
              limit: async () => {
                throw new Error('transient_db_failure');
              },
            }),
          };
        }
        return origSelect().from(table);
      },
    });

    try {
      await handleInboundWebhook(
        makeInbound({
          envelopeTo: 'support@thirdparty.example',
          to: ['support@thirdparty.example'],
        }),
        { siteId: 42, expectedAddress: 'support@thirdparty.example' },
      );
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(triageCalls).toHaveLength(0);
      expect(emittedEvents).toHaveLength(1);
    } finally {
      fakeDb.select = origSelect;
    }
  });
});
