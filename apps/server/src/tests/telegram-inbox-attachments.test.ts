import { describe, expect, test } from 'bun:test';
import { Readable } from 'node:stream';
import { getTableName, type Table } from 'drizzle-orm';
import { createInboxAttachmentHandler } from '@/routes/api/sites/$id/inbox/messages/$messageId/attachments/$idx';
import { TelegramApiError } from '@/lib/telegram/client';

const PNG_BYTES = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0xde, 0xad]);
const HTML_BYTES = Buffer.from('<html><script>alert(1)</script></html>');

function makeRes() {
  const headers: Record<string, string> = {};
  const chunks: Buffer[] = [];
  const res: any = {
    statusCode: 200,
    headersSent: false,
    headers,
    status(code: number) {
      res.statusCode = code;
      return res;
    },
    setHeader(name: string, val: string | number) {
      headers[name.toLowerCase()] = String(val);
      return res;
    },
    json(body: any) {
      res.jsonBody = body;
      res.headersSent = true;
      return res;
    },
    send(body: Buffer | string) {
      chunks.push(Buffer.isBuffer(body) ? body : Buffer.from(body));
      res.headersSent = true;
      return res;
    },
    write(chunk: Buffer | string) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      res.headersSent = true;
      return true;
    },
    end(chunk?: Buffer | string) {
      if (chunk !== undefined) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      }
      res.headersSent = true;
      res.ended = true;
      return res;
    },
    on() {
      return res;
    },
    once() {
      return res;
    },
    emit() {
      return true;
    },
    removeListener() {
      return res;
    },
    destroy() {
      res.destroyed = true;
      return res;
    },
    getBody() {
      return Buffer.concat(chunks);
    },
  };
  return res;
}

function makeDb(opts: {
  siteFound?: boolean;
  msg?: { id: number; threadId: number; channelMetaJson: unknown } | null;
}) {
  const siteFound = opts.siteFound ?? true;
  return {
    select() {
      let tableName = '';
      const chain: any = {
        from(t: Table) {
          tableName = getTableName(t);
          return chain;
        },
        where() {
          if (tableName === 'sites') return Promise.resolve(siteFound ? [{ id: 6 }] : []);
          if (tableName === 'inbox_messages') return Promise.resolve(opts.msg ? [opts.msg] : []);
          return Promise.resolve([]);
        },
      };
      return chain;
    },
  } as any;
}

describe('inbox attachment route handler (R2 + Telegram proxy)', () => {
  test('serves hydrated attachment from R2 without calling Telegram proxy', async () => {
    let tgCalled = false;
    const handler = createInboxAttachmentHandler({
      db: makeDb({
        msg: {
          id: 3563,
          threadId: 2349,
          channelMetaJson: {
            tg_attachments: [{ kind: 'photo', fileId: 'f_1', mimeType: 'image/png' }],
          },
        },
      }),
      siteInRequestOrgFn: async () => true,
      getMessageBodyFn: async () => ({
        text: '[Photo/screenshot attached]',
        html: null,
        text_source: 'body',
        truncated: false,
        attachments: [
          {
            filename: 'telegram-photo-1.png',
            content_type: 'image/png',
            size: PNG_BYTES.length,
            storage_key: 'inbox/6/3563/0-telegram-photo-1.png',
            sha256: 'abc',
            content_id: null,
            disposition: 'inline',
            attachment_error: null,
          },
        ],
      }),
      getAttachmentStreamFn: async () => Readable.from([PNG_BYTES]),
      downloadTelegramFileFn: async () => {
        tgCalled = true;
        throw new Error('should not call telegram');
      },
    });

    const res = makeRes();
    await handler(
      { method: 'GET', query: { id: '6', messageId: '3563', idx: '0', inline: '1' } },
      res,
    );
    await new Promise((resolve) => setTimeout(resolve, 10));

    expect(tgCalled).toBe(false);
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toBe('image/png');
    expect(res.headers['content-disposition']).toContain('inline');
    expect(res.headers['content-security-policy']).toBe("sandbox; default-src 'none'");
    expect(res.getBody().equals(PNG_BYTES)).toBe(true);
  });

  test('proxies historical Telegram photo on demand, sniffs MIME, and triggers lazy hydrate', async () => {
    const hydrated: Array<{ idx: number; contentType: string; size: number }> = [];
    const handler = createInboxAttachmentHandler({
      db: makeDb({
        msg: {
          id: 3563,
          threadId: 2349,
          channelMetaJson: {
            tg_attachments: [{ kind: 'photo', fileId: 'f_hist_1', mimeType: 'image/jpeg' }],
          },
        },
      }),
      siteInRequestOrgFn: async () => true,
      getMessageBodyFn: async () => ({
        text: '[Photo/screenshot attached]',
        html: null,
        text_source: 'body',
        truncated: false,
        attachments: [
          {
            filename: 'telegram-photo-1.jpg',
            content_type: 'image/jpeg',
            size: null,
            storage_key: null,
            sha256: null,
            content_id: null,
            disposition: 'inline',
            attachment_error: null,
          },
        ],
      }),
      resolveTelegramBotTokenFn: async () => '123:tok',
      downloadTelegramFileFn: async () => ({
        bytes: PNG_BYTES,
        filePath: 'photos/file_1.png',
        fileSize: PNG_BYTES.length,
      }),
      hydrateSingleAttachmentFn: async (opts) => {
        hydrated.push({
          idx: opts.idx,
          contentType: opts.contentType,
          size: opts.bytes.length,
        });
        return null;
      },
    });

    const res = makeRes();
    await handler(
      { method: 'GET', query: { id: '6', messageId: '3563', idx: '0', inline: '1' } },
      res,
    );

    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toBe('image/png');
    expect(res.headers['content-disposition']).toContain('inline');
    expect(res.headers['content-security-policy']).toBe("sandbox; default-src 'none'");
    expect(res.headers['x-content-type-options']).toBe('nosniff');
    expect(res.getBody().equals(PNG_BYTES)).toBe(true);
    expect(hydrated).toEqual([{ idx: 0, contentType: 'image/png', size: PNG_BYTES.length }]);
  });

  test('forces attachment disposition when bytes fail raster MIME sniff on ?inline=1', async () => {
    const handler = createInboxAttachmentHandler({
      db: makeDb({
        msg: {
          id: 3564,
          threadId: 2349,
          channelMetaJson: {
            tg_attachments: [{ kind: 'photo', fileId: 'f_spoof', mimeType: 'image/png' }],
          },
        },
      }),
      siteInRequestOrgFn: async () => true,
      getMessageBodyFn: async () => ({
        text: '',
        html: null,
        text_source: 'body',
        truncated: false,
        attachments: [],
      }),
      resolveTelegramBotTokenFn: async () => '123:tok',
      downloadTelegramFileFn: async () => ({
        bytes: HTML_BYTES,
        filePath: 'photos/fake.png',
        fileSize: HTML_BYTES.length,
      }),
      hydrateSingleAttachmentFn: async () => null,
    });

    const res = makeRes();
    await handler(
      { method: 'GET', query: { id: '6', messageId: '3564', idx: '0', inline: '1' } },
      res,
    );

    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toBe('application/octet-stream');
    expect(res.headers['content-disposition']).toContain('attachment');
    expect(res.headers['content-disposition']).not.toContain('inline');
    expect(res.headers['content-security-policy']).toBeUndefined();
  });

  test('returns 404 on cross-tenant denial and maps Telegram 404/oversized errors', async () => {
    const deniedHandler = createInboxAttachmentHandler({
      db: makeDb({ msg: null }),
      siteInRequestOrgFn: async () => false,
    });
    const deniedRes = makeRes();
    await deniedHandler(
      { method: 'GET', query: { id: '6', messageId: '3563', idx: '0' } },
      deniedRes,
    );
    expect(deniedRes.statusCode).toBe(404);

    const notFoundHandler = createInboxAttachmentHandler({
      db: makeDb({
        msg: {
          id: 3563,
          threadId: 2349,
          channelMetaJson: { tg_attachments: [{ kind: 'photo', fileId: 'missing' }] },
        },
      }),
      siteInRequestOrgFn: async () => true,
      getMessageBodyFn: async () => ({
        text: '',
        html: null,
        text_source: 'body',
        truncated: false,
        attachments: [],
      }),
      resolveTelegramBotTokenFn: async () => '123:tok',
      downloadTelegramFileFn: async () => {
        throw new TelegramApiError({
          method: 'getFile',
          httpStatus: 404,
          description: 'Not found',
        });
      },
    });
    const nfRes = makeRes();
    await notFoundHandler(
      { method: 'GET', query: { id: '6', messageId: '3563', idx: '0' } },
      nfRes,
    );
    expect(nfRes.statusCode).toBe(404);
    expect(nfRes.jsonBody.error.code).toBe('attachment_unavailable');

    const oversizedHandler = createInboxAttachmentHandler({
      db: makeDb({
        msg: {
          id: 3563,
          threadId: 2349,
          channelMetaJson: { tg_attachments: [{ kind: 'document', fileId: 'huge' }] },
        },
      }),
      siteInRequestOrgFn: async () => true,
      getMessageBodyFn: async () => ({
        text: '',
        html: null,
        text_source: 'body',
        truncated: false,
        attachments: [],
      }),
      resolveTelegramBotTokenFn: async () => '123:tok',
      downloadTelegramFileFn: async () => {
        throw new Error('attachment_too_large');
      },
    });
    const ovRes = makeRes();
    await oversizedHandler(
      { method: 'GET', query: { id: '6', messageId: '3563', idx: '0' } },
      ovRes,
    );
    expect(ovRes.statusCode).toBe(413);
    expect(ovRes.jsonBody.error.code).toBe('attachment_too_large');
  });
});
