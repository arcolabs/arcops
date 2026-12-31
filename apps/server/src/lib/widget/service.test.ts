import { beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { __resetRateLimiterForTests } from '@/lib/rate-limit';
import {
  __resetWidgetBusForTests,
  disconnectGuestSubscribers,
  hasActiveWidgetSubscribers,
  publishWidgetEvent,
  revokeSiteWidgetStreams,
  subscribeWidgetEvents,
} from './bus';
import {
  computeWidgetIdentitySignature,
  generateGuestId,
  generateWidgetPublicKey,
  generateWidgetSigningSecret,
  normalizeWidgetIdentityInput,
} from './auth';
import { encryptSlot } from '@/lib/crypto';

process.env.DATABASE_URL ||= 'postgres://127.0.0.1:5432/widget_unit_test';

let assertCustomerOwnsWidgetThread: typeof import('./service').assertCustomerOwnsWidgetThread;
let buildWidgetEmbedSnippet: typeof import('./service').buildWidgetEmbedSnippet;
let createCustomerWidgetThread: typeof import('./service').createCustomerWidgetThread;
let createWidgetGuestSession: typeof import('./service').createWidgetGuestSession;
let createWidgetSession: typeof import('./service').createWidgetSession;
let getCustomerWidgetAttachment: typeof import('./service').getCustomerWidgetAttachment;
let getCustomerWidgetThread: typeof import('./service').getCustomerWidgetThread;
let getWidgetFrameConfigByPublicKey: typeof import('./service').getWidgetFrameConfigByPublicKey;
let replyCustomerWidgetThread: typeof import('./service').replyCustomerWidgetThread;
let resolveWidgetPublicOrigin: typeof import('./service').resolveWidgetPublicOrigin;
let rotateWidgetSigningSecret: typeof import('./service').rotateWidgetSigningSecret;
let upsertWidgetAdminConfig: typeof import('./service').upsertWidgetAdminConfig;

beforeAll(async () => {
  const svc = await import('./service');
  assertCustomerOwnsWidgetThread = svc.assertCustomerOwnsWidgetThread;
  buildWidgetEmbedSnippet = svc.buildWidgetEmbedSnippet;
  createCustomerWidgetThread = svc.createCustomerWidgetThread;
  createWidgetGuestSession = svc.createWidgetGuestSession;
  createWidgetSession = svc.createWidgetSession;
  getCustomerWidgetAttachment = svc.getCustomerWidgetAttachment;
  getCustomerWidgetThread = svc.getCustomerWidgetThread;
  getWidgetFrameConfigByPublicKey = svc.getWidgetFrameConfigByPublicKey;
  replyCustomerWidgetThread = svc.replyCustomerWidgetThread;
  resolveWidgetPublicOrigin = svc.resolveWidgetPublicOrigin;
  rotateWidgetSigningSecret = svc.rotateWidgetSigningSecret;
  upsertWidgetAdminConfig = svc.upsertWidgetAdminConfig;
});

function createMockDb(seed: { threads?: any[]; messages?: any[]; widgets?: any[]; sites?: any[] }) {
  const threads = [...(seed.threads ?? [])];
  const messages = [...(seed.messages ?? [])];
  const widgets = [...(seed.widgets ?? [])];
  const sites = [...(seed.sites ?? [])];

  const makeSelectChain = (rows: any[]) => {
    const chain: any = {
      from: () => chain,
      innerJoin: () => chain,
      where: () => chain,
      orderBy: () => chain,
      limit: async (n: number) => rows.slice(0, n),
      then: (resolve: any, reject: any) => Promise.resolve(rows).then(resolve, reject),
    };
    return chain;
  };

  const db: any = {
    threads,
    messages,
    select: (shape?: Record<string, unknown>) => {
      if (shape && 'widget' in shape) {
        const joined = widgets.map((w) => {
          const s = sites.find((x) => x.id === w.siteId) ?? {
            name: 'Site',
            domain: 'example.com',
            allowedOrigins: null,
          };
          return {
            widget: w,
            siteName: s.name,
            siteDomain: s.domain,
            siteAllowedOrigins: s.allowedOrigins,
          };
        });
        return makeSelectChain(joined);
      }
      if (shape && 'direction' in shape) {
        return makeSelectChain(
          messages.filter((m) => m.direction === 'inbound' || m.direction === 'outbound'),
        );
      }
      if (shape && 'attachmentsJson' in shape) {
        return makeSelectChain(messages);
      }
      if (shape && 'n' in shape) {
        return makeSelectChain([{ n: threads.filter((t) => t.unreadForOps).length }]);
      }
      if (shape && 'name' in shape && Object.keys(shape).length === 1) {
        return makeSelectChain(sites);
      }
      return makeSelectChain(threads);
    },
    insert: () => ({
      values: (vals: any) => ({
        returning: async () => {
          const row = { id: messages.length + 100, ...vals };
          messages.push(row);
          return [row];
        },
      }),
    }),
    update: () => ({
      set: (vals: any) => ({
        where: async () => {
          Object.assign(threads[0] ?? {}, vals);
        },
      }),
    }),
    transaction: async (fn: any) => fn(db),
  };
  return db;
}

describe('widget service isolation & realtime bus', () => {
  beforeEach(() => {
    __resetRateLimiterForTests();
    __resetWidgetBusForTests();
  });

  test('returns 404 when customer accesses another customer thread', async () => {
    const db = createMockDb({ threads: [] });
    await expect(
      assertCustomerOwnsWidgetThread(
        { siteId: 1, externalUserId: 'alice', threadId: 999 },
        db as any,
      ),
    ).rejects.toThrow(/Thread not found/i);

    await expect(
      getCustomerWidgetThread({ siteId: 1, externalUserId: 'alice', threadId: 999 }, db as any),
    ).rejects.toThrow(/Thread not found/i);

    await expect(
      getCustomerWidgetAttachment(
        { siteId: 1, externalUserId: 'alice', threadId: 999, messageId: 1, idx: 0 },
        db as any,
      ),
    ).rejects.toThrow(/Thread not found/i);
  });

  test('replyCustomerWidgetThread rejects unowned thread before uploading attachments to R2', async () => {
    let putCalled = false;
    const db = createMockDb({ threads: [] });
    await expect(
      replyCustomerWidgetThread(
        {
          siteId: 1,
          widgetId: 10,
          externalUserId: 'mallory',
          email: null,
          name: null,
          threadId: 55,
          body: 'hi',
          attachments: [
            { filename: 'a.txt', contentType: 'text/plain', content: Buffer.from('hello') },
          ],
        },
        {
          db: db as any,
          putAttachmentFn: async () => {
            putCalled = true;
            return { storageKey: 'x', sha256: 'y', size: 5 };
          },
        },
      ),
    ).rejects.toThrow(/Thread not found/i);
    expect(putCalled).toBe(false);
  });

  test('strips operator-only fields and filters direction IN (inbound, outbound)', async () => {
    const now = new Date('2026-12-28T10:00:00Z');
    const db = createMockDb({
      sites: [{ id: 1, name: 'Acme App' }],
      threads: [
        {
          id: 7,
          siteId: 1,
          channel: 'web_widget',
          externalUserId: 'cust_1',
          subject: 'Need help',
          status: 'waiting',
          lastMessageAt: now,
          createdAt: now,
          assigneeEmail: 'ops@internal.test',
          classification: 'support',
        },
      ],
      messages: [
        {
          id: 1,
          direction: 'inbound',
          fromName: 'Alice',
          bodyText: 'Hello',
          receivedAt: now,
          attachmentsJson: [],
          sentByEmail: null,
        },
        {
          id: 2,
          direction: 'internal_note',
          fromName: 'Ops',
          bodyText: 'SECRET NOTE',
          receivedAt: now,
          attachmentsJson: [],
          sentByEmail: 'ops@internal.test',
        },
        {
          id: 3,
          direction: 'outbound',
          fromName: 'Ops Real Name',
          bodyText: 'Reply here',
          receivedAt: now,
          attachmentsJson: [
            {
              filename: 'guide.pdf',
              content_type: 'application/pdf',
              size: 123,
              storage_key: 'inbox/1/3/0-deadbeef-guide.pdf',
            },
          ],
          sentByEmail: 'ops@internal.test',
        },
      ],
    });

    const detail = await getCustomerWidgetThread(
      { siteId: 1, externalUserId: 'cust_1', threadId: 7 },
      db as any,
    );
    expect(detail.messages.length).toBe(2);
    expect(detail.messages.some((m) => m.bodyText.includes('SECRET NOTE'))).toBe(false);
    expect(detail.messages[1]?.senderLabel).toBe('Acme App');
    expect((detail as any).assigneeEmail).toBeUndefined();
    expect((detail.messages[1] as any).sentByEmail).toBeUndefined();
    expect((detail.messages[1]?.attachments[0] as any).storage_key).toBeUndefined();
    expect(detail.messages[1]?.attachments[0]?.url).toBe(
      '/api/widget/threads/7/messages/3/attachments/0',
    );
  });

  test('replyCustomerWidgetThread reopens closed thread and publishes widgetBus event', async () => {
    const now = new Date('2026-12-28T10:00:00Z');
    const db = createMockDb({
      sites: [{ id: 1, name: 'Acme App' }],
      threads: [
        {
          id: 8,
          siteId: 1,
          channel: 'web_widget',
          externalUserId: 'cust_1',
          subject: 'Old ticket',
          status: 'closed',
          unreadForOps: false,
          lastMessageAt: now,
          createdAt: now,
        },
      ],
      messages: [],
    });
    const received: any[] = [];
    const sub = subscribeWidgetEvents(1, 'cust_1', (e) => received.push(e));
    expect(sub.ok).toBe(true);

    const msg = await replyCustomerWidgetThread(
      {
        siteId: 1,
        widgetId: 10,
        externalUserId: 'cust_1',
        email: 'cust@example.com',
        name: 'Cust',
        threadId: 8,
        body: 'Reopening this',
        attachments: [],
      },
      {
        db: db as any,
        now,
        publishInboxFn: () => {},
        enqueueDecisionFn: async () => ({}) as any,
        enqueueDraftFn: async () => ({}) as any,
      },
    );

    expect(msg.direction).toBe('inbound');
    expect(db.threads[0].status).toBe('open');
    expect(db.threads[0].unreadForOps).toBe(true);
    expect(received.length).toBe(1);
    expect(received[0]).toMatchObject({
      type: 'message_new',
      threadId: 8,
      direction: 'inbound',
      status: 'open',
    });
    if (sub.ok) sub.unsubscribe();
  });

  test('widgetBus enforces max 2 concurrent streams per (siteId, externalUserId)', () => {
    const s1 = subscribeWidgetEvents(1, 'u1', () => {});
    const s2 = subscribeWidgetEvents(1, 'u1', () => {});
    const s3 = subscribeWidgetEvents(1, 'u1', () => {});
    const otherUser = subscribeWidgetEvents(1, 'u2', () => {});

    expect(s1.ok).toBe(true);
    expect(s2.ok).toBe(true);
    expect(s3.ok).toBe(false);
    expect(otherUser.ok).toBe(true);

    const seen: any[] = [];
    const s4 = subscribeWidgetEvents(2, 'u1', (e) => seen.push(e));
    expect(s4.ok).toBe(true);
    publishWidgetEvent(1, 'u1', { type: 'thread_updated', threadId: 5, status: 'waiting' });
    expect(seen.length).toBe(0);

    if (s1.ok) s1.unsubscribe();
    const s5 = subscribeWidgetEvents(1, 'u1', () => {});
    expect(s5.ok).toBe(true);
  });

  test('enforces 10/min per-(publicKey, externalUserId) rate limit on session creation', async () => {
    const pk = generateWidgetPublicKey();
    const secret = generateWidgetSigningSecret();
    const prevKey = process.env.ENCRYPTION_KEY;
    process.env.ENCRYPTION_KEY = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
    try {
      const enc = encryptSlot(secret, 1);
      const db = createMockDb({
        sites: [{ id: 1, name: 'Acme', domain: 'acme.test', allowedOrigins: null }],
        widgets: [
          {
            id: 1,
            orgId: 'org-1',
            siteId: 1,
            publicKey: pk,
            enabled: true,
            encryptedSigningSecret: enc.ciphertext,
            signingSecretCiphertextKeyId: enc.ciphertextKeyId,
            signingSecretCredentialVersion: 1,
            encryptedPrevSigningSecret: null,
            prevSigningSecretCiphertextKeyId: null,
            prevSigningSecretExpiresAt: null,
            allowedOriginsJson: ['https://acme.test'],
            themeJson: {},
            maxAttachmentBytes: 10 * 1024 * 1024,
          },
        ],
      });
      const now = new Date();
      const ts = Math.floor(now.getTime() / 1000);
      const id = normalizeWidgetIdentityInput({ publicKey: pk, ts, userId: 'busy_user' });
      const sig = computeWidgetIdentitySignature(secret, id);

      for (let i = 0; i < 10; i++) {
        const res = await createWidgetSession(
          {
            identity: { publicKey: pk, ts, userId: 'busy_user' },
            signature: sig,
            clientIp: `1.2.3.${i}`,
          },
          { db: db as any, now },
        );
        expect(res.sessionToken.startsWith('wws1.')).toBe(true);
      }

      await expect(
        createWidgetSession(
          {
            identity: { publicKey: pk, ts, userId: 'busy_user' },
            signature: sig,
            clientIp: '1.2.3.99',
          },
          { db: db as any, now },
        ),
      ).rejects.toThrow(/Too many session requests/i);
    } finally {
      if (prevKey === undefined) delete process.env.ENCRYPTION_KEY;
      else process.env.ENCRYPTION_KEY = prevKey;
    }
  });

  test('B4: rotateWidgetSigningSecret uses FOR UPDATE and returns 409 on concurrent version mismatch', async () => {
    const prevKey = process.env.ENCRYPTION_KEY;
    process.env.ENCRYPTION_KEY = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
    try {
      const pk = generateWidgetPublicKey();
      const enc = encryptSlot(generateWidgetSigningSecret(), 1);
      let sawForUpdate = false;
      const conflictDb: any = {
        execute: async (query: any) => {
          const chunks = query?.queryChunks ?? [];
          const sqlText = chunks
            .map((c: any) => (typeof c?.value?.[0] === 'string' ? c.value.join('') : ''))
            .join('');
          if (sqlText.includes('FOR UPDATE')) sawForUpdate = true;
          return [];
        },
        select: (shape?: Record<string, unknown>) => ({
          from: () => ({
            where: () => ({
              limit: async () => {
                if (shape && 'domain' in shape) {
                  return [{ id: 1, domain: 'acme.test', allowedOrigins: null }];
                }
                return [
                  {
                    id: 1,
                    orgId: 'org-1',
                    siteId: 1,
                    publicKey: pk,
                    enabled: true,
                    encryptedSigningSecret: enc.ciphertext,
                    signingSecretCiphertextKeyId: enc.ciphertextKeyId,
                    signingSecretCredentialVersion: 2,
                    encryptedPrevSigningSecret: null,
                    prevSigningSecretCiphertextKeyId: null,
                    prevSigningSecretExpiresAt: null,
                    allowedOriginsJson: ['https://acme.test'],
                    themeJson: {},
                    maxAttachmentBytes: 10 * 1024 * 1024,
                  },
                ];
              },
            }),
          }),
        }),
        update: () => ({
          set: () => ({
            where: () => ({
              // Simulate concurrent rotation already bumped the version.
              returning: async () => [],
            }),
          }),
        }),
        transaction: async (fn: any) => fn(conflictDb),
      };

      await expect(
        rotateWidgetSigningSecret({ orgId: 'org-1', siteId: 1, graceHours: 24 }, conflictDb),
      ).rejects.toMatchObject({ code: 'widget_rotation_conflict', httpStatus: 409 });
      expect(sawForUpdate).toBe(true);
    } finally {
      if (prevKey === undefined) delete process.env.ENCRYPTION_KEY;
      else process.env.ENCRYPTION_KEY = prevKey;
    }
  });

  test('B5: revokeSiteWidgetStreams closes streams on disable and grace-aware rotation', () => {
    const reasons: string[] = [];
    const s1 = subscribeWidgetEvents(1, 'u1', () => {}, {
      secretVersion: 1,
      onRevoke: (r) => reasons.push(`s1:${r}`),
    });
    const s2 = subscribeWidgetEvents(1, 'u2', () => {}, {
      secretVersion: 2,
      onRevoke: (r) => reasons.push(`s2:${r}`),
    });
    const otherSite = subscribeWidgetEvents(2, 'u1', () => {}, {
      secretVersion: 1,
      onRevoke: (r) => reasons.push(`other:${r}`),
    });

    expect(s1.ok && s2.ok && otherSite.ok).toBe(true);

    // Rotation with grace keeps ver 2, revokes ver 1.
    expect(revokeSiteWidgetStreams(1, { minVersion: 2 })).toBe(1);
    expect(reasons).toEqual(['s1:widget_session_revoked']);

    // Disable revokes all remaining streams for site 1 only.
    expect(revokeSiteWidgetStreams(1)).toBe(1);
    expect(reasons).toEqual(['s1:widget_session_revoked', 's2:widget_disabled']);
    if (otherSite.ok) otherSite.unsubscribe();
  });

  test('B5 round-2: grace-period stream stops receiving events and disconnects after graceExpiresAtMs', () => {
    const baseMs = 1_700_000_000_000;
    const graceEndMs = baseMs + 5_000;
    const received: number[] = [];
    const revokedReasons: string[] = [];
    const clampedTo: number[] = [];

    const s1 = subscribeWidgetEvents(
      9,
      'alice',
      (evt) => {
        if (evt.type === 'thread_updated') received.push(evt.threadId);
      },
      {
        secretVersion: 1,
        expiresAtMs: baseMs + 12 * 3600_000,
        onRevoke: (r) => revokedReasons.push(r),
        onExpiryChange: (ms) => clampedTo.push(ms),
      },
    );
    expect(s1.ok).toBe(true);

    // Rotation keeps ver 1 alive until graceEndMs, clamping its expiry.
    const immediatelyClosed = revokeSiteWidgetStreams(9, {
      minVersion: 1,
      graceVersion: 1,
      graceExpiresAtMs: graceEndMs,
      nowMs: baseMs,
    });
    expect(immediatelyClosed).toBe(0);
    expect(clampedTo).toEqual([graceEndMs]);

    // Before graceEndMs, events are still delivered.
    publishWidgetEvent(
      9,
      'alice',
      { type: 'thread_updated', threadId: 101, status: 'waiting' },
      graceEndMs - 1,
    );
    expect(received).toEqual([101]);

    // At/after graceEndMs, event is NOT delivered and stream is revoked + removed.
    publishWidgetEvent(
      9,
      'alice',
      { type: 'thread_updated', threadId: 102, status: 'waiting' },
      graceEndMs,
    );
    expect(received).toEqual([101]);
    expect(revokedReasons).toEqual(['widget_session_expired']);
  });

  test('B6: failed R2 upload leaves 0 DB rows and cleans up earlier uploads; failed DB commit cleans up R2', async () => {
    const deleted: string[] = [];
    let txCalled = false;
    const failPutDb: any = {
      transaction: async () => {
        txCalled = true;
        throw new Error('should not run');
      },
    };
    let putCount = 0;
    await expect(
      createCustomerWidgetThread(
        {
          siteId: 1,
          widgetId: 10,
          externalUserId: 'u1',
          email: null,
          name: 'U1',
          subject: 'Hi',
          body: 'Test',
          clientIp: '1.1.1.1',
          attachments: [
            { filename: 'a.txt', contentType: 'text/plain', content: Buffer.from('one') },
            { filename: 'b.txt', contentType: 'text/plain', content: Buffer.from('two') },
          ],
        },
        {
          db: failPutDb,
          putAttachmentFn: async (opts) => {
            putCount += 1;
            if (putCount === 2) throw new Error('r2_down');
            return { storageKey: opts.keyOverride!, sha256: 'abc', size: opts.body.length };
          },
          deleteObjectFn: async (key) => {
            deleted.push(key);
          },
        },
      ),
    ).rejects.toThrow('r2_down');
    expect(txCalled).toBe(false);
    expect(deleted.length).toBe(1);
    expect(deleted[0]).toContain('inbox/1/ww-');

    // Now test DB commit failure cleans up uploaded R2 keys.
    const uploadedKeys: string[] = [];
    const cleanedKeys: string[] = [];
    const failTxDb: any = {
      transaction: async () => {
        throw new Error('db_deadlock');
      },
    };
    await expect(
      createCustomerWidgetThread(
        {
          siteId: 1,
          widgetId: 10,
          externalUserId: 'u2',
          email: null,
          name: 'U2',
          subject: 'Hi 2',
          body: 'Test 2',
          clientIp: '1.1.1.2',
          attachments: [
            { filename: 'c.txt', contentType: 'text/plain', content: Buffer.from('three') },
          ],
        },
        {
          db: failTxDb,
          putAttachmentFn: async (opts) => {
            uploadedKeys.push(opts.keyOverride!);
            return { storageKey: opts.keyOverride!, sha256: 'def', size: opts.body.length };
          },
          deleteObjectFn: async (key) => {
            cleanedKeys.push(key);
          },
        },
      ),
    ).rejects.toThrow('db_deadlock');
    expect(uploadedKeys.length).toBe(1);
    expect(cleanedKeys).toEqual(uploadedKeys);
  });

  test('Adv2: upsertWidgetAdminConfig clears saved title and greeting when null or empty string is sent', async () => {
    const pk = generateWidgetPublicKey();
    let savedTheme: any = null;
    const mockDb: any = {
      select: (shape?: Record<string, unknown>) => ({
        from: () => ({
          where: () => ({
            limit: async () => {
              if (shape && 'domain' in shape) {
                return [{ id: 1, domain: 'acme.test', allowedOrigins: null }];
              }
              return [
                {
                  id: 1,
                  orgId: 'org-1',
                  siteId: 1,
                  publicKey: pk,
                  enabled: true,
                  encryptedSigningSecret: 'enc',
                  signingSecretCiphertextKeyId: 'k1',
                  signingSecretCredentialVersion: 1,
                  encryptedPrevSigningSecret: null,
                  prevSigningSecretCiphertextKeyId: null,
                  prevSigningSecretExpiresAt: null,
                  allowedOriginsJson: ['https://acme.test'],
                  themeJson: {
                    accentColor: '#112233',
                    position: 'bottom-right',
                    title: 'Old Title',
                    greeting: 'Old Greeting',
                  },
                  maxAttachmentBytes: 10 * 1024 * 1024,
                  updatedAt: new Date(),
                },
              ];
            },
          }),
        }),
      }),
      update: () => ({
        set: (vals: any) => {
          savedTheme = vals.themeJson;
          return {
            where: () => ({
              returning: async () => [
                {
                  id: 1,
                  orgId: 'org-1',
                  siteId: 1,
                  publicKey: pk,
                  enabled: true,
                  allowedOriginsJson: ['https://acme.test'],
                  themeJson: vals.themeJson,
                  maxAttachmentBytes: 10 * 1024 * 1024,
                  signingSecretCredentialVersion: 1,
                  prevSigningSecretExpiresAt: null,
                  updatedAt: new Date(),
                },
              ],
            }),
          };
        },
      }),
    };

    const res = await upsertWidgetAdminConfig(
      {
        orgId: 'org-1',
        siteId: 1,
        data: { theme: { title: null, greeting: '' } },
      },
      mockDb,
    );
    expect(savedTheme).toEqual({ accentColor: '#112233', position: 'bottom-right' });
    expect(res.widget.theme).toEqual({ accentColor: '#112233', position: 'bottom-right' });
  });

  test('resolveWidgetPublicOrigin prefers BETTER_AUTH_URL in prod and infers http for loopback dev', () => {
    expect(
      resolveWidgetPublicOrigin(
        { headers: { host: 'evil.example', 'x-forwarded-host': 'spoof.example' } },
        { NODE_ENV: 'production', BETTER_AUTH_URL: 'https://arcops.cc/' },
      ),
    ).toBe('https://arcops.cc');

    expect(
      resolveWidgetPublicOrigin(
        {
          headers: {
            host: 'spoof.example',
            'x-forwarded-host': 'evil.example',
            'x-forwarded-proto': 'http',
          },
        },
        { NODE_ENV: 'production' },
      ),
    ).toBe('https://arcops.cc');

    expect(
      resolveWidgetPublicOrigin(
        { headers: { host: 'localhost:8080' } },
        { NODE_ENV: 'development' },
      ),
    ).toBe('http://localhost:8080');

    expect(
      resolveWidgetPublicOrigin(
        { headers: { host: '127.0.0.1:8080' }, socket: { encrypted: false } },
        { NODE_ENV: 'development' },
      ),
    ).toBe('http://127.0.0.1:8080');

    expect(
      resolveWidgetPublicOrigin(
        {
          headers: {
            host: 'localhost:8080',
            'x-forwarded-host': 'evil.example',
          },
        },
        { NODE_ENV: 'development' },
      ),
    ).toBe('http://localhost:8080');

    expect(
      resolveWidgetPublicOrigin(
        {
          headers: {
            host: 'arcops-server.localhost:1443',
            'x-forwarded-proto': 'https',
          },
        },
        { NODE_ENV: 'development' },
      ),
    ).toBe('https://arcops-server.localhost:1443');

    expect(
      resolveWidgetPublicOrigin(
        { headers: { host: 'evil.example/path?q=1' } },
        { NODE_ENV: 'development' },
      ),
    ).toBe('https://arcops.cc');
  });

  test('resolveWidgetPublicOrigin & buildWidgetEmbedSnippet never fall back to https://arcops.cc in self-hosted mode', () => {
    // Self-hosted production with BETTER_AUTH_URL unset -> http://localhost:8080 (never arcops.cc, never trusts spoofed Host)
    expect(
      resolveWidgetPublicOrigin(
        { headers: { host: 'spoof.example', 'x-forwarded-host': 'evil.example' } },
        { NODE_ENV: 'production', ARCOPS_SELF_HOSTED: '1' },
      ),
    ).toBe('http://localhost:8080');

    // Self-hosted Docker Compose default (NODE_ENV=production + http://localhost:8080)
    expect(
      resolveWidgetPublicOrigin(
        { headers: { host: 'spoof.example' } },
        {
          NODE_ENV: 'production',
          ARCOPS_SELF_HOSTED: '1',
          BETTER_AUTH_URL: 'http://localhost:8080/',
        },
      ),
    ).toBe('http://localhost:8080');

    // Self-hosted custom HTTPS origin
    expect(
      resolveWidgetPublicOrigin(
        { headers: { host: 'spoof.example' } },
        {
          NODE_ENV: 'production',
          ARCOPS_SELF_HOSTED: 'true',
          BETTER_AUTH_URL: 'https://ops.example.com/',
        },
      ),
    ).toBe('https://ops.example.com');

    // Self-hosted dev with missing/malformed host -> http://localhost:8080
    expect(
      resolveWidgetPublicOrigin(
        { headers: { host: 'evil.example/path?q=1' } },
        { NODE_ENV: 'development', ARCOPS_SELF_HOSTED: '1' },
      ),
    ).toBe('http://localhost:8080');

    // buildWidgetEmbedSnippet default origin uses resolveWidgetPublicOrigin() instead of hardcoded arcops.cc
    const prevSelfHosted = process.env.ARCOPS_SELF_HOSTED;
    const prevAuthUrl = process.env.BETTER_AUTH_URL;
    const prevNodeEnv = process.env.NODE_ENV;
    try {
      process.env.ARCOPS_SELF_HOSTED = '1';
      delete process.env.BETTER_AUTH_URL;
      process.env.NODE_ENV = 'production';
      expect(buildWidgetEmbedSnippet('ww_selfhost_pk')).toBe(
        '<script defer src="http://localhost:8080/w.js" data-widget="ww_selfhost_pk"></script>',
      );

      process.env.BETTER_AUTH_URL = 'https://ops.example.com';
      expect(buildWidgetEmbedSnippet('ww_selfhost_pk')).toBe(
        '<script defer src="https://ops.example.com/w.js" data-widget="ww_selfhost_pk"></script>',
      );
    } finally {
      if (prevSelfHosted === undefined) delete process.env.ARCOPS_SELF_HOSTED;
      else process.env.ARCOPS_SELF_HOSTED = prevSelfHosted;
      if (prevAuthUrl === undefined) delete process.env.BETTER_AUTH_URL;
      else process.env.BETTER_AUTH_URL = prevAuthUrl;
      if (prevNodeEnv === undefined) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = prevNodeEnv;
    }
  });

  test('guest session creation enforces origin, enabled, requireVerifiedIdentity, reuse, and 10/hr rate limit', async () => {
    const prevKey = process.env.ENCRYPTION_KEY;
    process.env.ENCRYPTION_KEY = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
    try {
      const pk = generateWidgetPublicKey();
      const enc = encryptSlot(generateWidgetSigningSecret(), 1);
      const baseWidget = {
        id: 1,
        orgId: 'org-1',
        siteId: 1,
        publicKey: pk,
        enabled: true,
        requireVerifiedIdentity: false,
        encryptedSigningSecret: enc.ciphertext,
        signingSecretCiphertextKeyId: enc.ciphertextKeyId,
        signingSecretCredentialVersion: 1,
        encryptedPrevSigningSecret: null,
        prevSigningSecretCiphertextKeyId: null,
        prevSigningSecretExpiresAt: null,
        allowedOriginsJson: ['https://app.example.com'],
        themeJson: {},
        maxAttachmentBytes: 10 * 1024 * 1024,
      };
      const db = createMockDb({
        sites: [{ id: 1, name: 'Acme', domain: 'example.com', allowedOrigins: null }],
        widgets: [baseWidget],
      });

      // Frame config exposes allowGuest: true.
      const frameCfg = await getWidgetFrameConfigByPublicKey(pk, db as any);
      expect(frameCfg?.allowGuest).toBe(true);

      // Missing Origin -> 403.
      await expect(
        createWidgetGuestSession(
          { publicKey: pk, originHeader: null, clientIp: '10.0.0.1' },
          { db: db as any, allowLocalhostHttp: false },
        ),
      ).rejects.toMatchObject({ httpStatus: 403, code: 'widget_origin_forbidden' });

      // Disallowed Origin -> 403.
      await expect(
        createWidgetGuestSession(
          { publicKey: pk, originHeader: 'https://evil.example', clientIp: '10.0.0.1' },
          { db: db as any, allowLocalhostHttp: false },
        ),
      ).rejects.toMatchObject({ httpStatus: 403, code: 'widget_origin_forbidden' });

      // Same-origin iframe call with non-frame Referer path -> 403.
      await expect(
        createWidgetGuestSession(
          {
            publicKey: pk,
            originHeader: 'https://arcops.cc',
            secFetchSite: 'cross-site',
            refererHeader: 'https://arcops.cc/other-page',
            widgetHostOrigins: ['https://arcops.cc'],
            clientIp: '10.0.0.1',
          },
          { db: db as any, allowLocalhostHttp: false },
        ),
      ).rejects.toMatchObject({ httpStatus: 403, code: 'widget_origin_forbidden' });

      // iOS WebKit sends Sec-Fetch-Site: cross-site and origin-stripped Referer on same-origin iframe fetches -> 200.
      const iosWebkitSession = await createWidgetGuestSession(
        {
          publicKey: pk,
          originHeader: 'https://arcops.cc',
          secFetchSite: 'cross-site',
          refererHeader: 'https://arcops.cc/',
          widgetHostOrigins: ['https://arcops.cc'],
          clientIp: '10.0.0.2',
        },
        { db: db as any, allowLocalhostHttp: false },
      );
      expect(iosWebkitSession.sessionToken.startsWith('wws1.')).toBe(true);

      // Same-origin iframe call WITH Sec-Fetch-Site: same-origin -> 200.
      const iframeSession = await createWidgetGuestSession(
        {
          publicKey: pk,
          originHeader: 'https://arcops.cc',
          secFetchSite: 'same-origin',
          refererHeader: `https://arcops.cc/widget/frame?pk=${pk}`,
          widgetHostOrigins: ['https://arcops.cc'],
          clientIp: '10.0.0.1',
        },
        { db: db as any, allowLocalhostHttp: false },
      );
      expect(iframeSession.sessionToken.startsWith('wws1.')).toBe(true);
      expect(iframeSession.guestToken.startsWith('g1.')).toBe(true);

      // Reusing valid guestToken preserves guestId without burning new-session quota.
      const reused = await createWidgetGuestSession(
        {
          publicKey: pk,
          guestToken: iframeSession.guestToken,
          originHeader: 'https://app.example.com',
          clientIp: '10.0.0.1',
        },
        { db: db as any, allowLocalhostHttp: false },
      );
      expect(reused.guestId).toBe(iframeSession.guestId);

      // Disabled widget -> 403.
      const disabledDb = createMockDb({
        sites: [{ id: 1, name: 'Acme', domain: 'example.com', allowedOrigins: null }],
        widgets: [{ ...baseWidget, enabled: false }],
      });
      await expect(
        createWidgetGuestSession(
          { publicKey: pk, originHeader: 'https://app.example.com', clientIp: '10.0.0.2' },
          { db: disabledDb as any, allowLocalhostHttp: false },
        ),
      ).rejects.toMatchObject({ httpStatus: 403, code: 'widget_disabled' });

      // requireVerifiedIdentity: true -> 403.
      const verifiedOnlyDb = createMockDb({
        sites: [{ id: 1, name: 'Acme', domain: 'example.com', allowedOrigins: null }],
        widgets: [{ ...baseWidget, requireVerifiedIdentity: true }],
      });
      await expect(
        createWidgetGuestSession(
          { publicKey: pk, originHeader: 'https://app.example.com', clientIp: '10.0.0.3' },
          { db: verifiedOnlyDb as any, allowLocalhostHttp: false },
        ),
      ).rejects.toMatchObject({ httpStatus: 403, code: 'widget_guest_disabled' });

      // New guest session rate limit: max 10/hour per IP + publicKey (1 already created above on 10.0.0.1).
      for (let i = 0; i < 9; i++) {
        await createWidgetGuestSession(
          { publicKey: pk, originHeader: 'https://app.example.com', clientIp: '10.0.0.1' },
          { db: db as any, allowLocalhostHttp: false },
        );
      }
      await expect(
        createWidgetGuestSession(
          { publicKey: pk, originHeader: 'https://app.example.com', clientIp: '10.0.0.1' },
          { db: db as any, allowLocalhostHttp: false },
        ),
      ).rejects.toMatchObject({ httpStatus: 429, code: 'rate_limited' });
    } finally {
      if (prevKey === undefined) delete process.env.ENCRYPTION_KEY;
      else process.env.ENCRYPTION_KEY = prevKey;
    }
  });

  test('guest thread creation requires email, blocks attachments 403, rate limits 5/hr, and marks guest metadata', async () => {
    const pk = generateWidgetPublicKey();
    const guestUid = `guest:${generateGuestId()}`;
    const inserted: any[] = [];
    const mockDb: any = {
      select: (shape?: Record<string, unknown>) => ({
        from: () => ({
          where: () => {
            if (shape && 'n' in shape) return Promise.resolve([{ n: 1 }]);
            return Promise.resolve([]);
          },
        }),
      }),
      insert: () => ({
        values: (vals: any) => ({
          returning: async () => {
            const row = {
              id: inserted.length + 1,
              createdAt: new Date(),
              receivedAt: new Date(),
              lastMessageAt: new Date(),
              ...vals,
            };
            inserted.push(row);
            return [row];
          },
        }),
      }),
      transaction: async (fn: any) => fn(mockDb),
    };

    // Missing email -> 400.
    await expect(
      createCustomerWidgetThread(
        {
          siteId: 1,
          widgetId: 10,
          publicKey: pk,
          externalUserId: guestUid,
          email: null,
          name: null,
          subject: 'Help',
          body: 'Hi',
          clientIp: '20.0.0.1',
          isGuest: true,
          attachments: [],
        },
        {
          db: mockDb,
          publishInboxFn: () => {},
          enqueueDecisionFn: async () => ({}) as any,
          enqueueDraftFn: async () => ({}) as any,
        },
      ),
    ).rejects.toMatchObject({ httpStatus: 400, code: 'invalid_email' });

    // Attachment on guest thread -> 403.
    await expect(
      createCustomerWidgetThread(
        {
          siteId: 1,
          widgetId: 10,
          publicKey: pk,
          externalUserId: guestUid,
          email: 'guest@example.com',
          name: null,
          subject: 'Help',
          body: 'Hi',
          clientIp: '20.0.0.1',
          isGuest: true,
          attachments: [
            { filename: 'a.txt', contentType: 'text/plain', content: Buffer.from('x') },
          ],
        },
        {
          db: mockDb,
          publishInboxFn: () => {},
          enqueueDecisionFn: async () => ({}) as any,
          enqueueDraftFn: async () => ({}) as any,
        },
      ),
    ).rejects.toMatchObject({ httpStatus: 403, code: 'guest_attachments_forbidden' });

    // 5 guest threads succeed with normalized email and guest: true / email_verified: false meta.
    for (let i = 0; i < 5; i++) {
      await createCustomerWidgetThread(
        {
          siteId: 1,
          widgetId: 10,
          publicKey: pk,
          externalUserId: guestUid,
          email: '  Guest@Example.COM ',
          name: null,
          subject: `Help ${i}`,
          body: 'Question',
          clientIp: '20.0.0.1',
          isGuest: true,
          attachments: [],
        },
        {
          db: mockDb,
          publishInboxFn: () => {},
          enqueueDecisionFn: async () => ({}) as any,
          enqueueDraftFn: async () => ({}) as any,
        },
      );
    }
    expect(inserted[0].externalUserId).toBe(guestUid);
    expect(inserted[0].externalSenderHandle).toBe('guest@example.com');
    expect(inserted[0].participantEmailsJson).toEqual([]);
    expect(inserted[0].channelContextJson).toMatchObject({
      user_email: 'guest@example.com',
      guest: true,
      email_verified: false,
    });
    expect(inserted[1].fromEmail).toBe('guest@example.com');
    expect(inserted[1].channelMetaJson).toMatchObject({
      guest: true,
      email_verified: false,
    });

    // 6th guest thread within 1 hour -> 429.
    await expect(
      createCustomerWidgetThread(
        {
          siteId: 1,
          widgetId: 10,
          publicKey: pk,
          externalUserId: guestUid,
          email: 'guest@example.com',
          name: null,
          subject: 'Help 6',
          body: 'Question',
          clientIp: '20.0.0.1',
          isGuest: true,
          attachments: [],
        },
        {
          db: mockDb,
          publishInboxFn: () => {},
          enqueueDecisionFn: async () => ({}) as any,
          enqueueDraftFn: async () => ({}) as any,
        },
      ),
    ).rejects.toMatchObject({ httpStatus: 429, code: 'rate_limited' });
  });

  test('hasActiveWidgetSubscribers reports active non-expired subscribers accurately', () => {
    const baseMs = 1_700_000_000_000;
    expect(hasActiveWidgetSubscribers(50, 'guest:abc', baseMs)).toBe(false);
    const sub = subscribeWidgetEvents(50, 'guest:abc', () => {}, { expiresAtMs: baseMs + 1000 });
    expect(sub.ok).toBe(true);
    expect(hasActiveWidgetSubscribers(50, 'guest:abc', baseMs)).toBe(true);
    expect(hasActiveWidgetSubscribers(50, 'guest:abc', baseMs + 1000)).toBe(false);
    expect(hasActiveWidgetSubscribers(50, 'guest:abc', baseMs)).toBe(false);
  });

  test('disconnectGuestSubscribers revokes only guest streams on target site and updates upsertWidgetAdminConfig', async () => {
    const revoked: string[] = [];
    const g1 = subscribeWidgetEvents(1, 'guest:0123456789abcdef0123456789abcdef', () => {}, {
      onRevoke: (r) => revoked.push(`g1:${r}`),
    });
    const v1 = subscribeWidgetEvents(1, 'verified_user_1', () => {}, {
      onRevoke: (r) => revoked.push(`v1:${r}`),
    });
    const otherSiteGuest = subscribeWidgetEvents(
      2,
      'guest:abcdef0123456789abcdef0123456789',
      () => {},
      { onRevoke: (r) => revoked.push(`g2:${r}`) },
    );
    expect(g1.ok && v1.ok && otherSiteGuest.ok).toBe(true);

    const pk = generateWidgetPublicKey();
    const mockDb: any = {
      select: (shape?: Record<string, unknown>) => ({
        from: () => ({
          where: () => ({
            limit: async () => {
              if (shape && 'domain' in shape) {
                return [{ id: 1, domain: 'acme.test', allowedOrigins: null }];
              }
              return [
                {
                  id: 1,
                  orgId: 'org-1',
                  siteId: 1,
                  publicKey: pk,
                  enabled: true,
                  requireVerifiedIdentity: false,
                  encryptedSigningSecret: 'enc',
                  signingSecretCiphertextKeyId: 'k1',
                  signingSecretCredentialVersion: 1,
                  encryptedPrevSigningSecret: null,
                  prevSigningSecretCiphertextKeyId: null,
                  prevSigningSecretExpiresAt: null,
                  allowedOriginsJson: ['https://acme.test'],
                  themeJson: {},
                  maxAttachmentBytes: 10 * 1024 * 1024,
                  updatedAt: new Date(),
                },
              ];
            },
          }),
        }),
      }),
      update: () => ({
        set: (vals: any) => ({
          where: () => ({
            returning: async () => [
              {
                id: 1,
                orgId: 'org-1',
                siteId: 1,
                publicKey: pk,
                enabled: true,
                requireVerifiedIdentity: vals.requireVerifiedIdentity ?? false,
                allowedOriginsJson: ['https://acme.test'],
                themeJson: {},
                maxAttachmentBytes: 10 * 1024 * 1024,
                signingSecretCredentialVersion: 1,
                prevSigningSecretExpiresAt: null,
                updatedAt: new Date(),
              },
            ],
          }),
        }),
      }),
    };

    await upsertWidgetAdminConfig(
      { orgId: 'org-1', siteId: 1, data: { requireVerifiedIdentity: true } },
      mockDb,
    );
    expect(revoked).toEqual(['g1:widget_guest_disabled']);
    expect(hasActiveWidgetSubscribers(1, 'guest:0123456789abcdef0123456789abcdef')).toBe(false);
    expect(hasActiveWidgetSubscribers(1, 'verified_user_1')).toBe(true);
    expect(hasActiveWidgetSubscribers(2, 'guest:abcdef0123456789abcdef0123456789')).toBe(true);

    // Direct helper returns 0 when no guest subscribers remain on site 1.
    expect(disconnectGuestSubscribers(1)).toBe(0);
    expect(disconnectGuestSubscribers(2)).toBe(1);
    if (v1.ok) v1.unsubscribe();
  });
});
