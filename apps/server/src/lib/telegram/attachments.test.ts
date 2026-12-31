import { describe, expect, test } from 'bun:test';
import { getTableName, type Table } from 'drizzle-orm';
import { encryptSlot } from '@/lib/crypto';
import type { TelegramInboundAttachment } from '@/db/schema';
import {
  buildTelegramAttachmentFilename,
  extractTgAttachmentsFromChannelMeta,
  hydrateSingleTelegramAttachmentToR2,
  hydrateTelegramMessageAttachmentsToR2,
  isAutoHydratableTgAttachment,
  mapTelegramAttachmentsToInboxAttachments,
  normalizeTgAttachmentMime,
  sniffRasterImageMime,
  TG_INBOUND_R2_MAX_BYTES,
  type TelegramAttachmentDbHandle,
} from '@/lib/telegram/attachments';

process.env.ENCRYPTION_KEY = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';

const PNG_BYTES = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x01, 0x02]);
const JPG_BYTES = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46]);
const PDF_BYTES = Buffer.from('%PDF-1.4\nhello\n');

function createMockDb(seed: {
  threads?: Array<{ id: number; siteId: number; tgBotId: number | null }>;
  bots?: Array<{
    id: number;
    siteId: number;
    status: string;
    encryptedBotToken: string;
    ciphertextKeyId: string | null;
  }>;
  messages?: Array<{ id: number; siteId: number; attachmentsJson: unknown }>;
}): TelegramAttachmentDbHandle & {
  messages: Array<{ id: number; siteId: number; attachmentsJson: unknown }>;
  state: { updates: number; txLocks: number };
} {
  const messages = seed.messages ?? [];
  const state = { updates: 0, txLocks: 0 };
  let txQueue = Promise.resolve();

  const handle: TelegramAttachmentDbHandle = {
    async transaction(fn) {
      let release!: () => void;
      const prev = txQueue;
      txQueue = new Promise<void>((resolve) => {
        release = resolve;
      });
      await prev;
      state.txLocks += 1;
      try {
        return await fn(handle);
      } finally {
        release();
      }
    },
    select() {
      let tableName = '';
      const chain: any = {
        from(t: Table) {
          tableName = getTableName(t);
          return chain;
        },
        where() {
          return chain;
        },
        for() {
          return chain;
        },
        orderBy() {
          return chain;
        },
        limit() {
          return chain;
        },
        then(resolve: (rows: any[]) => unknown) {
          if (tableName === 'inbox_threads')
            return Promise.resolve(seed.threads ?? []).then(resolve);
          if (tableName === 'telegram_bots') return Promise.resolve(seed.bots ?? []).then(resolve);
          if (tableName === 'inbox_messages') {
            return Promise.resolve(
              messages.map((m) => ({
                ...m,
                attachmentsJson: Array.isArray(m.attachmentsJson)
                  ? structuredClone(m.attachmentsJson)
                  : m.attachmentsJson,
              })),
            ).then(resolve);
          }
          return Promise.resolve([]).then(resolve);
        },
      };
      return chain;
    },
    update(t: Table) {
      const tableName = getTableName(t);
      let nextSet: Record<string, unknown> = {};
      const chain: any = {
        set(vals: Record<string, unknown>) {
          nextSet = vals;
          return chain;
        },
        where() {
          state.updates += 1;
          if (tableName === 'inbox_messages' && messages[0]) {
            messages[0].attachmentsJson = nextSet.attachmentsJson;
          }
          return Promise.resolve([]);
        },
      };
      return chain;
    },
  };

  return Object.assign(handle, {
    messages,
    state,
  });
}

describe('telegram/attachments helpers', () => {
  test('extracts valid tg_attachments entries and drops invalid items', () => {
    const out = extractTgAttachmentsFromChannelMeta({
      tg_attachments: [
        { kind: 'photo', fileId: 'file_1', mimeType: 'image/jpeg', fileSize: 1200 },
        { kind: 'document', fileId: '  ', mimeType: 'application/pdf' },
        null,
        { kind: 'unknown_kind', fileId: 'file_2', fileName: 'report.pdf' },
      ],
    });

    expect(out).toEqual([
      {
        kind: 'photo',
        fileId: 'file_1',
        fileUniqueId: null,
        fileName: null,
        mimeType: 'image/jpeg',
        fileSize: 1200,
        width: null,
        height: null,
      },
      {
        kind: 'document',
        fileId: 'file_2',
        fileUniqueId: null,
        fileName: 'report.pdf',
        mimeType: null,
        fileSize: null,
        width: null,
        height: null,
      },
    ]);
  });

  test('normalizes MIME types and generates safe fallback filenames', () => {
    const photo: TelegramInboundAttachment = { kind: 'photo', fileId: 'p1', mimeType: 'image/jpg' };
    expect(normalizeTgAttachmentMime(photo)).toBe('image/jpeg');
    expect(buildTelegramAttachmentFilename(photo, 0, 'photos/file_42.JPG')).toBe(
      'telegram-photo-1.jpg',
    );
    expect(buildTelegramAttachmentFilename(photo, 1)).toBe('telegram-photo-2.jpg');

    const imgDoc: TelegramInboundAttachment = {
      kind: 'document',
      fileId: 'd1',
      fileName: '../../err.png',
      mimeType: 'application/octet-stream',
    };
    expect(normalizeTgAttachmentMime(imgDoc)).toBe('image/png');
    expect(buildTelegramAttachmentFilename(imgDoc, 0)).toBe('.._.._err.png');
  });

  test('isAutoHydratableTgAttachment enforces kind and 10MB threshold', () => {
    expect(isAutoHydratableTgAttachment({ kind: 'photo', fileId: 'p1', fileSize: 1024 })).toBe(
      true,
    );
    expect(
      isAutoHydratableTgAttachment({
        kind: 'document',
        fileId: 'd1',
        fileSize: TG_INBOUND_R2_MAX_BYTES,
      }),
    ).toBe(true);
    expect(
      isAutoHydratableTgAttachment({
        kind: 'document',
        fileId: 'd2',
        fileSize: TG_INBOUND_R2_MAX_BYTES + 1,
      }),
    ).toBe(false);
    expect(isAutoHydratableTgAttachment({ kind: 'video', fileId: 'v1', fileSize: 1024 })).toBe(
      false,
    );
    expect(isAutoHydratableTgAttachment({ kind: 'voice', fileId: 'a1', fileSize: 1024 })).toBe(
      false,
    );
    expect(isAutoHydratableTgAttachment({ kind: 'sticker', fileId: 's1', fileSize: 1024 })).toBe(
      false,
    );
  });

  test('mapTelegramAttachmentsToInboxAttachments maps images as inline and omits tg_file_id', () => {
    const mapped = mapTelegramAttachmentsToInboxAttachments([
      { kind: 'photo', fileId: 'p1', mimeType: 'image/jpeg', fileSize: 2048 },
      { kind: 'document', fileId: 'd1', fileName: 'spec.pdf', mimeType: 'application/pdf' },
    ]);
    expect(mapped).toEqual([
      {
        filename: 'telegram-photo-1.jpg',
        content_type: 'image/jpeg',
        size: 2048,
        storage_key: null,
        sha256: null,
        content_id: null,
        disposition: 'inline',
        attachment_error: null,
        downloadable: true,
      },
      {
        filename: 'spec.pdf',
        content_type: 'application/pdf',
        size: null,
        storage_key: null,
        sha256: null,
        content_id: null,
        disposition: 'attachment',
        attachment_error: null,
        downloadable: true,
      },
    ]);
  });

  test('sniffRasterImageMime matches magic bytes and rejects non-images', () => {
    expect(sniffRasterImageMime(PNG_BYTES)).toBe('image/png');
    expect(sniffRasterImageMime(JPG_BYTES)).toBe('image/jpeg');
    expect(sniffRasterImageMime(PDF_BYTES)).toBeNull();
  });
});

describe('hydrateTelegramMessageAttachmentsToR2', () => {
  const enc = encryptSlot('123456:fake-tg-token');
  const encryptedBotToken = enc.ciphertext!;
  const ciphertextKeyId = enc.ciphertextKeyId;

  test('downloads and persists photo + <=10MB document to R2 with tg_file_id provenance', async () => {
    const db = createMockDb({
      threads: [{ id: 20, siteId: 6, tgBotId: 2 }],
      bots: [
        {
          id: 2,
          siteId: 6,
          status: 'active',
          encryptedBotToken,
          ciphertextKeyId,
        },
      ],
      messages: [{ id: 3563, siteId: 6, attachmentsJson: null }],
    });

    const uploaded: Array<{ idx: number; filename: string; contentType: string; size: number }> =
      [];
    const result = await hydrateTelegramMessageAttachmentsToR2({
      db,
      siteId: 6,
      messageId: 3563,
      threadId: 20,
      tgAttachments: [
        { kind: 'photo', fileId: 'file_photo_1', mimeType: 'image/jpeg' },
        {
          kind: 'document',
          fileId: 'file_pdf_2',
          fileName: 'log.pdf',
          mimeType: 'application/pdf',
        },
      ],
      downloadTelegramFileFn: async (_token, fileId) =>
        fileId === 'file_photo_1'
          ? { bytes: PNG_BYTES, filePath: 'photos/pic.png', fileSize: PNG_BYTES.length }
          : { bytes: PDF_BYTES, filePath: 'documents/log.pdf', fileSize: PDF_BYTES.length },
      putAttachmentFn: async (opts) => {
        uploaded.push({
          idx: opts.idx,
          filename: opts.filename,
          contentType: opts.contentType,
          size: opts.body.length,
        });
        return {
          storageKey: `inbox/${opts.siteId}/${opts.messageId}/${opts.idx}-${opts.filename}`,
          sha256: `sha_${opts.idx}`,
          size: opts.body.length,
        };
      },
    });

    expect(uploaded).toHaveLength(2);
    expect(uploaded[0]).toMatchObject({
      idx: 0,
      contentType: 'image/png',
      filename: 'telegram-photo-1.png',
    });
    expect(uploaded[1]).toMatchObject({
      idx: 1,
      contentType: 'application/pdf',
      filename: 'log.pdf',
    });
    expect(db.state.updates).toBe(1);
    expect(result).toEqual([
      {
        filename: 'telegram-photo-1.png',
        content_type: 'image/png',
        size: PNG_BYTES.length,
        storage_key: 'inbox/6/3563/0-telegram-photo-1.png',
        sha256: 'sha_0',
        content_id: null,
        disposition: 'inline',
        attachment_error: null,
        tg_file_id: 'file_photo_1',
      },
      {
        filename: 'log.pdf',
        content_type: 'application/pdf',
        size: PDF_BYTES.length,
        storage_key: 'inbox/6/3563/1-log.pdf',
        sha256: 'sha_1',
        content_id: null,
        disposition: 'attachment',
        attachment_error: null,
        tg_file_id: 'file_pdf_2',
      },
    ]);
  });

  test('preserves index alignment on partial failure and records non-auto-hydrated items without error', async () => {
    const db = createMockDb({
      threads: [{ id: 20, siteId: 6, tgBotId: 2 }],
      bots: [
        {
          id: 2,
          siteId: 6,
          status: 'active',
          encryptedBotToken,
          ciphertextKeyId,
        },
      ],
      messages: [{ id: 3564, siteId: 6, attachmentsJson: null }],
    });

    const result = await hydrateTelegramMessageAttachmentsToR2({
      db,
      siteId: 6,
      messageId: 3564,
      threadId: 20,
      tgAttachments: [
        { kind: 'video', fileId: 'file_vid_0', fileName: 'clip.mp4', mimeType: 'video/mp4' },
        { kind: 'photo', fileId: 'file_fail_1', mimeType: 'image/jpeg' },
        { kind: 'photo', fileId: 'file_ok_2', mimeType: 'image/jpeg' },
      ],
      downloadTelegramFileFn: async (_token, fileId) => {
        if (fileId === 'file_fail_1') throw new Error('network_timeout');
        return { bytes: JPG_BYTES, filePath: 'photos/ok.jpg', fileSize: JPG_BYTES.length };
      },
      putAttachmentFn: async (opts) => ({
        storageKey: `inbox/${opts.siteId}/${opts.messageId}/${opts.idx}-${opts.filename}`,
        sha256: `sha_${opts.idx}`,
        size: opts.body.length,
      }),
    });

    expect(result).toHaveLength(3);
    expect(result![0]).toMatchObject({
      storage_key: null,
      attachment_error: null,
      tg_file_id: 'file_vid_0',
    });
    expect(result![1]).toMatchObject({
      storage_key: null,
      attachment_error: 'fetch_failed',
      tg_file_id: 'file_fail_1',
    });
    expect(result![2]).toMatchObject({
      storage_key: 'inbox/6/3564/2-telegram-photo-3.jpg',
      attachment_error: null,
      tg_file_id: 'file_ok_2',
    });
  });

  test('returns null cleanly when bot token is missing', async () => {
    const db = createMockDb({
      threads: [{ id: 20, siteId: 6, tgBotId: 99 }],
      bots: [],
      messages: [{ id: 3565, siteId: 6, attachmentsJson: null }],
    });

    const result = await hydrateTelegramMessageAttachmentsToR2({
      db,
      siteId: 6,
      messageId: 3565,
      threadId: 20,
      tgAttachments: [{ kind: 'photo', fileId: 'file_photo_1', mimeType: 'image/jpeg' }],
      putAttachmentFn: async () => {
        throw new Error('should not upload');
      },
    });

    expect(result).toBeNull();
    expect(db.state.updates).toBe(0);
  });
});

describe('hydrateSingleTelegramAttachmentToR2', () => {
  test('lazy-hydrates a single index without clobbering existing sibling entries', async () => {
    const db = createMockDb({
      messages: [
        {
          id: 4000,
          siteId: 6,
          attachmentsJson: [
            {
              filename: 'first.jpg',
              content_type: 'image/jpeg',
              size: 100,
              storage_key: 'inbox/6/4000/0-first.jpg',
              sha256: 'sha_existing',
              content_id: null,
              disposition: 'inline',
              attachment_error: null,
              tg_file_id: 'f0',
            },
          ],
        },
      ],
    });

    const updated = await hydrateSingleTelegramAttachmentToR2({
      db,
      siteId: 6,
      messageId: 4000,
      idx: 1,
      tgAttachments: [
        { kind: 'photo', fileId: 'f0', mimeType: 'image/jpeg' },
        { kind: 'photo', fileId: 'f1', mimeType: 'image/png' },
      ],
      filename: 'second.png',
      contentType: 'image/png',
      bytes: PNG_BYTES,
      putAttachmentFn: async (opts) => ({
        storageKey: `inbox/${opts.siteId}/${opts.messageId}/${opts.idx}-${opts.filename}`,
        sha256: 'sha_new',
        size: opts.body.length,
      }),
    });

    expect(updated).toMatchObject({
      storage_key: 'inbox/6/4000/1-second.png',
      sha256: 'sha_new',
      tg_file_id: 'f1',
      disposition: 'inline',
    });
    const stored = db.messages[0]!.attachmentsJson as Array<Record<string, unknown>>;
    expect(stored).toHaveLength(2);
    expect(stored[0]!.storage_key).toBe('inbox/6/4000/0-first.jpg');
    expect(stored[0]!.tg_file_id).toBe('f0');
    expect(stored[1]!.storage_key).toBe('inbox/6/4000/1-second.png');
    expect(stored[1]!.tg_file_id).toBe('f1');
  });

  test('serializes concurrent lazy-hydrate writes and never lets failed batch hydrate overwrite hydrated storage_key', async () => {
    const enc = encryptSlot('123456:fake-tg-token');
    const db = createMockDb({
      threads: [{ id: 20, siteId: 6, tgBotId: 2 }],
      bots: [
        {
          id: 2,
          siteId: 6,
          status: 'active',
          encryptedBotToken: enc.ciphertext!,
          ciphertextKeyId: enc.ciphertextKeyId,
        },
      ],
      messages: [{ id: 4001, siteId: 6, attachmentsJson: null }],
    });

    const tgAttachments: TelegramInboundAttachment[] = [
      { kind: 'photo', fileId: 'f0', mimeType: 'image/png' },
      { kind: 'photo', fileId: 'f1', mimeType: 'image/jpeg' },
    ];

    await Promise.all([
      hydrateSingleTelegramAttachmentToR2({
        db,
        siteId: 6,
        messageId: 4001,
        idx: 0,
        tgAttachments,
        filename: 'p0.png',
        contentType: 'image/png',
        bytes: PNG_BYTES,
        putAttachmentFn: async (opts) => {
          await new Promise((r) => setTimeout(r, 15));
          return {
            storageKey: `inbox/${opts.siteId}/${opts.messageId}/${opts.idx}-${opts.filename}`,
            sha256: 'sha_0',
            size: opts.body.length,
          };
        },
      }),
      hydrateSingleTelegramAttachmentToR2({
        db,
        siteId: 6,
        messageId: 4001,
        idx: 1,
        tgAttachments,
        filename: 'p1.jpg',
        contentType: 'image/jpeg',
        bytes: JPG_BYTES,
        putAttachmentFn: async (opts) => {
          await new Promise((r) => setTimeout(r, 5));
          return {
            storageKey: `inbox/${opts.siteId}/${opts.messageId}/${opts.idx}-${opts.filename}`,
            sha256: 'sha_1',
            size: opts.body.length,
          };
        },
      }),
    ]);

    const afterConcurrent = db.messages[0]!.attachmentsJson as Array<Record<string, unknown>>;
    expect(db.state.txLocks).toBe(2);
    expect(afterConcurrent[0]!.storage_key).toBe('inbox/6/4001/0-p0.png');
    expect(afterConcurrent[1]!.storage_key).toBe('inbox/6/4001/1-p1.jpg');

    // A later batch hydrate where item 0 fails (oversized/timeout) must NOT overwrite item 0's hydrated storage_key.
    await hydrateTelegramMessageAttachmentsToR2({
      db,
      siteId: 6,
      messageId: 4001,
      threadId: 20,
      tgAttachments,
      downloadTelegramFileFn: async (_token, fileId) => {
        if (fileId === 'f0') throw new Error('attachment_too_large');
        return { bytes: JPG_BYTES, filePath: 'photos/p1.jpg', fileSize: JPG_BYTES.length };
      },
      putAttachmentFn: async (opts) => ({
        storageKey: `inbox/${opts.siteId}/${opts.messageId}/${opts.idx}-re-${opts.filename}`,
        sha256: 'sha_re',
        size: opts.body.length,
      }),
    });

    const afterBatch = db.messages[0]!.attachmentsJson as Array<Record<string, unknown>>;
    expect(afterBatch[0]!.storage_key).toBe('inbox/6/4001/0-p0.png');
    expect(afterBatch[0]!.attachment_error).toBeNull();
  });
});
