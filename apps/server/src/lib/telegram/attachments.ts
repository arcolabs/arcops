import { and, desc, eq } from 'drizzle-orm';
import {
  inboxMessages,
  inboxThreads,
  telegramBots,
  type TelegramInboundAttachment,
} from '@/db/schema';
import { decrypt } from '@/lib/crypto';
import type { InboxAttachment } from '@/lib/inbox';
import { putAttachment, safeFilename } from '@/lib/r2';
import { downloadTelegramFile } from '@/lib/telegram/client';

export const TG_INBOUND_R2_MAX_BYTES = 10 * 1024 * 1024;
export const TG_PROXY_MAX_BYTES = 20 * 1024 * 1024;
export const TG_DOWNLOAD_TIMEOUT_MS = 15_000;

export const SAFE_INLINE_IMAGE_MIME_TYPES = new Set([
  'image/jpeg',
  'image/png',
  'image/webp',
  'image/gif',
]);

const IMAGE_EXT_TO_MIME: Readonly<Record<string, string>> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
};

const MIME_TO_EXT: Readonly<Record<string, string>> = {
  'image/jpeg': '.jpg',
  'image/png': '.png',
  'image/webp': '.webp',
  'image/gif': '.gif',
  'application/pdf': '.pdf',
  'text/plain': '.txt',
  'text/csv': '.csv',
  'application/json': '.json',
  'application/zip': '.zip',
  'video/mp4': '.mp4',
  'audio/mpeg': '.mp3',
  'audio/ogg': '.ogg',
};

export type PersistedTelegramAttachment = InboxAttachment & {
  tg_file_id?: string | null;
};

export type TelegramAttachmentDbHandle = {
  select: (...args: any[]) => any;
  update: (...args: any[]) => any;
  transaction?: <T>(fn: (tx: TelegramAttachmentDbHandle) => Promise<T>) => Promise<T>;
};

export function sniffRasterImageMime(
  bytes: Buffer,
): 'image/png' | 'image/jpeg' | 'image/webp' | 'image/gif' | null {
  if (bytes.length >= 8) {
    if (
      bytes[0] === 0x89 &&
      bytes[1] === 0x50 &&
      bytes[2] === 0x4e &&
      bytes[3] === 0x47 &&
      bytes[4] === 0x0d &&
      bytes[5] === 0x0a &&
      bytes[6] === 0x1a &&
      bytes[7] === 0x0a
    ) {
      return 'image/png';
    }
  }
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return 'image/jpeg';
  }
  if (bytes.length >= 6) {
    const hdr6 = bytes.subarray(0, 6).toString('ascii');
    if (hdr6 === 'GIF87a' || hdr6 === 'GIF89a') return 'image/gif';
  }
  if (
    bytes.length >= 12 &&
    bytes.subarray(0, 4).toString('ascii') === 'RIFF' &&
    bytes.subarray(8, 12).toString('ascii') === 'WEBP'
  ) {
    return 'image/webp';
  }
  return null;
}

export function extractTgAttachmentsFromChannelMeta(
  channelMetaJson: unknown,
): TelegramInboundAttachment[] {
  if (!channelMetaJson || typeof channelMetaJson !== 'object') return [];
  const rawList = (channelMetaJson as { tg_attachments?: unknown }).tg_attachments;
  if (!Array.isArray(rawList)) return [];
  const out: TelegramInboundAttachment[] = [];
  for (const raw of rawList) {
    if (!raw || typeof raw !== 'object') continue;
    const item = raw as Partial<TelegramInboundAttachment>;
    const fileId = typeof item.fileId === 'string' ? item.fileId.trim() : '';
    if (!fileId) continue;
    const kind =
      item.kind === 'photo' ||
      item.kind === 'document' ||
      item.kind === 'sticker' ||
      item.kind === 'animation' ||
      item.kind === 'video' ||
      item.kind === 'voice' ||
      item.kind === 'audio'
        ? item.kind
        : 'document';
    out.push({
      kind,
      fileId,
      fileUniqueId: typeof item.fileUniqueId === 'string' ? item.fileUniqueId : null,
      fileName:
        typeof item.fileName === 'string' && item.fileName.trim() ? item.fileName.trim() : null,
      mimeType:
        typeof item.mimeType === 'string' && item.mimeType.trim() ? item.mimeType.trim() : null,
      fileSize:
        typeof item.fileSize === 'number' && Number.isFinite(item.fileSize) && item.fileSize >= 0
          ? item.fileSize
          : null,
      width:
        typeof item.width === 'number' && Number.isFinite(item.width) && item.width >= 0
          ? item.width
          : null,
      height:
        typeof item.height === 'number' && Number.isFinite(item.height) && item.height >= 0
          ? item.height
          : null,
    });
  }
  return out;
}

export function normalizeTgAttachmentMime(att: TelegramInboundAttachment): string {
  let mime =
    typeof att.mimeType === 'string' ? att.mimeType.split(';')[0]?.trim().toLowerCase() || '' : '';
  if (mime === 'image/jpg') mime = 'image/jpeg';
  if (mime && SAFE_INLINE_IMAGE_MIME_TYPES.has(mime)) return mime;

  if ((!mime || mime === 'application/octet-stream') && typeof att.fileName === 'string') {
    const lower = att.fileName.trim().toLowerCase();
    for (const [ext, inferred] of Object.entries(IMAGE_EXT_TO_MIME)) {
      if (lower.endsWith(ext)) return inferred;
    }
  }
  if (!mime && att.kind === 'photo') return 'image/jpeg';
  return mime || 'application/octet-stream';
}

export function buildTelegramAttachmentFilename(
  att: TelegramInboundAttachment,
  idx: number,
  filePath?: string | null,
): string {
  const existing = typeof att.fileName === 'string' ? att.fileName.trim() : '';
  if (existing) {
    return safeFilename(existing, `telegram-${att.kind}-${idx + 1}`);
  }
  let ext = '';
  if (typeof filePath === 'string' && filePath.includes('.')) {
    const candidate = filePath.slice(filePath.lastIndexOf('.')).toLowerCase();
    if (/^\.[a-z0-9]{1,8}$/.test(candidate)) {
      ext = candidate;
    }
  }
  if (!ext) {
    const mime = normalizeTgAttachmentMime(att);
    ext = MIME_TO_EXT[mime] ?? '';
  }
  return safeFilename(`telegram-${att.kind}-${idx + 1}${ext}`, `telegram-${att.kind}-${idx + 1}`);
}

export function isAutoHydratableTgAttachment(att: TelegramInboundAttachment): boolean {
  if (att.kind !== 'photo' && att.kind !== 'document' && att.kind !== 'animation') {
    return false;
  }
  if (typeof att.fileSize === 'number' && Number.isFinite(att.fileSize)) {
    return att.fileSize <= TG_INBOUND_R2_MAX_BYTES;
  }
  return true;
}

export function mapTelegramAttachmentsToInboxAttachments(
  tgAttachments: TelegramInboundAttachment[],
): InboxAttachment[] {
  return tgAttachments.map((att, idx) => {
    const contentType = normalizeTgAttachmentMime(att);
    const isInlineImage = SAFE_INLINE_IMAGE_MIME_TYPES.has(contentType);
    return {
      filename: buildTelegramAttachmentFilename(att, idx),
      content_type: contentType,
      size: typeof att.fileSize === 'number' && Number.isFinite(att.fileSize) ? att.fileSize : null,
      storage_key: null,
      sha256: null,
      content_id: null,
      disposition: isInlineImage ? 'inline' : 'attachment',
      attachment_error: null,
      downloadable: true,
    };
  });
}

function mapTelegramAttachmentsWithProvenance(
  tgAttachments: TelegramInboundAttachment[],
): PersistedTelegramAttachment[] {
  const mapped = mapTelegramAttachmentsToInboxAttachments(tgAttachments);
  return mapped.map((item, idx) => ({
    filename: item.filename,
    content_type: item.content_type,
    size: item.size,
    storage_key: item.storage_key,
    sha256: item.sha256,
    content_id: item.content_id,
    disposition: item.disposition,
    attachment_error: item.attachment_error,
    tg_file_id: tgAttachments[idx]?.fileId ?? null,
  }));
}

async function mergePersistedAttachmentsInTx(
  dbHandle: TelegramAttachmentDbHandle,
  opts: {
    siteId: number;
    messageId: number;
    tgAttachments: TelegramInboundAttachment[];
    updatesByIdx: Map<number, PersistedTelegramAttachment>;
  },
): Promise<PersistedTelegramAttachment[]> {
  const run = async (tx: TelegramAttachmentDbHandle): Promise<PersistedTelegramAttachment[]> => {
    const selectQuery = tx
      .select({ attachmentsJson: inboxMessages.attachmentsJson })
      .from(inboxMessages)
      .where(and(eq(inboxMessages.id, opts.messageId), eq(inboxMessages.siteId, opts.siteId)));
    const rows =
      typeof selectQuery.for === 'function'
        ? await selectQuery.for('update').limit(1)
        : typeof selectQuery.limit === 'function'
          ? await selectQuery.limit(1)
          : await selectQuery;
    const existingRow = Array.isArray(rows) ? rows[0] : undefined;

    const baseList = mapTelegramAttachmentsWithProvenance(opts.tgAttachments);
    const existingList = Array.isArray(existingRow?.attachmentsJson)
      ? (existingRow.attachmentsJson as PersistedTelegramAttachment[])
      : [];

    const maxLen = Math.max(baseList.length, existingList.length);
    const merged: PersistedTelegramAttachment[] = [];

    for (let i = 0; i < maxLen; i++) {
      const fallback = baseList[i];
      const current = existingList[i];
      const hasCurrent = Boolean(current && typeof current === 'object');
      const currentObj = hasCurrent ? (current as PersistedTelegramAttachment) : undefined;

      let chosen: PersistedTelegramAttachment;
      if (fallback && currentObj) {
        chosen = {
          ...fallback,
          ...currentObj,
          tg_file_id:
            typeof currentObj.tg_file_id === 'string' && currentObj.tg_file_id.trim()
              ? currentObj.tg_file_id
              : fallback.tg_file_id,
        };
      } else if (currentObj) {
        chosen = { ...currentObj };
      } else {
        chosen = { ...fallback! };
      }

      const incoming = opts.updatesByIdx.get(i);
      if (incoming) {
        const currentHasStorage =
          typeof chosen.storage_key === 'string' && chosen.storage_key.trim().length > 0;
        const incomingHasStorage =
          typeof incoming.storage_key === 'string' && incoming.storage_key.trim().length > 0;
        // Never overwrite an already-hydrated R2 object with a failed or empty write.
        if (!currentHasStorage || incomingHasStorage) {
          chosen = {
            ...incoming,
            tg_file_id:
              typeof incoming.tg_file_id === 'string' && incoming.tg_file_id.trim()
                ? incoming.tg_file_id
                : chosen.tg_file_id,
          };
        }
      }

      merged.push(chosen);
    }

    await tx
      .update(inboxMessages)
      .set({ attachmentsJson: merged })
      .where(and(eq(inboxMessages.id, opts.messageId), eq(inboxMessages.siteId, opts.siteId)));

    return merged;
  };

  if (typeof dbHandle.transaction === 'function') {
    return dbHandle.transaction(run);
  }
  return run(dbHandle);
}

export async function resolveTelegramBotTokenForThread(
  dbHandle: Pick<TelegramAttachmentDbHandle, 'select'>,
  params: {
    siteId: number;
    threadId?: number | null;
    botId?: number | null;
  },
): Promise<string | null> {
  let targetBotId = params.botId ?? null;
  if (!targetBotId && params.threadId) {
    const [thread] = await dbHandle
      .select({ tgBotId: inboxThreads.tgBotId })
      .from(inboxThreads)
      .where(and(eq(inboxThreads.id, params.threadId), eq(inboxThreads.siteId, params.siteId)))
      .limit(1);
    targetBotId = thread?.tgBotId ?? null;
  }

  const [bot] = await dbHandle
    .select({
      encryptedBotToken: telegramBots.encryptedBotToken,
      ciphertextKeyId: telegramBots.ciphertextKeyId,
    })
    .from(telegramBots)
    .where(
      targetBotId
        ? and(eq(telegramBots.id, targetBotId), eq(telegramBots.siteId, params.siteId))
        : and(eq(telegramBots.siteId, params.siteId), eq(telegramBots.status, 'active')),
    )
    .orderBy(desc(telegramBots.id))
    .limit(1);

  if (!bot?.encryptedBotToken) return null;
  return decrypt(bot.encryptedBotToken, bot.ciphertextKeyId);
}

export async function hydrateTelegramMessageAttachmentsToR2(opts: {
  db: TelegramAttachmentDbHandle;
  siteId: number;
  messageId: number;
  threadId?: number | null;
  botId?: number | null;
  tgAttachments: TelegramInboundAttachment[];
  downloadTelegramFileFn?: typeof downloadTelegramFile;
  putAttachmentFn?: typeof putAttachment;
}): Promise<PersistedTelegramAttachment[] | null> {
  if (opts.tgAttachments.length === 0) return null;
  if (!opts.putAttachmentFn && !process.env.R2_BUCKET_NAME) return null;

  const botToken = await resolveTelegramBotTokenForThread(opts.db, {
    siteId: opts.siteId,
    threadId: opts.threadId,
    botId: opts.botId,
  });
  if (!botToken) return null;

  const downloadFn = opts.downloadTelegramFileFn ?? downloadTelegramFile;
  const putFn = opts.putAttachmentFn ?? putAttachment;
  const results: PersistedTelegramAttachment[] = [];
  let shouldPersist = false;

  for (let idx = 0; idx < opts.tgAttachments.length; idx++) {
    const att = opts.tgAttachments[idx]!;
    const baseMime = normalizeTgAttachmentMime(att);
    const baseFilename = buildTelegramAttachmentFilename(att, idx);
    const baseEntry: PersistedTelegramAttachment = {
      filename: baseFilename,
      content_type: baseMime,
      size: typeof att.fileSize === 'number' && Number.isFinite(att.fileSize) ? att.fileSize : null,
      storage_key: null,
      sha256: null,
      content_id: null,
      disposition: SAFE_INLINE_IMAGE_MIME_TYPES.has(baseMime) ? 'inline' : 'attachment',
      attachment_error: null,
      tg_file_id: att.fileId,
    };

    if (!isAutoHydratableTgAttachment(att)) {
      results.push(baseEntry);
      continue;
    }

    let uploaded = false;
    try {
      const downloaded = await downloadFn(botToken, att.fileId, {
        maxBytes: TG_INBOUND_R2_MAX_BYTES,
        timeoutMs: TG_DOWNLOAD_TIMEOUT_MS,
      });
      const sniffed = sniffRasterImageMime(downloaded.bytes);
      const isDeclaredImage = SAFE_INLINE_IMAGE_MIME_TYPES.has(baseMime) || att.kind === 'photo';
      const contentType = sniffed ?? (isDeclaredImage ? 'application/octet-stream' : baseMime);
      const filename = buildTelegramAttachmentFilename(att, idx, downloaded.filePath);
      const disposition: 'inline' | 'attachment' = sniffed !== null ? 'inline' : 'attachment';

      let putResult: { storageKey: string; sha256: string; size: number };
      try {
        putResult = await putFn({
          siteId: opts.siteId,
          messageId: opts.messageId,
          idx,
          filename,
          contentType,
          body: downloaded.bytes,
        });
        uploaded = true;
      } catch (uploadErr) {
        console.error(
          `[telegram/attachments] r2 upload failed site=${opts.siteId} msg=${opts.messageId} idx=${idx}: ${(uploadErr as Error).message}`,
        );
        results.push({
          ...baseEntry,
          filename,
          content_type: contentType,
          size: downloaded.bytes.length,
          disposition,
          attachment_error: 'upload_failed',
        });
        continue;
      }

      shouldPersist = true;
      results.push({
        filename,
        content_type: contentType,
        size: putResult.size,
        storage_key: putResult.storageKey,
        sha256: putResult.sha256,
        content_id: null,
        disposition,
        attachment_error: null,
        tg_file_id: att.fileId,
      });
    } catch (err) {
      if (uploaded) continue;
      const msg = (err as Error).message;
      const isOversized = msg === 'attachment_too_large';
      if (isOversized) {
        shouldPersist = true;
      } else {
        console.error(
          `[telegram/attachments] download failed site=${opts.siteId} msg=${opts.messageId} idx=${idx}: ${msg}`,
        );
      }
      results.push({
        ...baseEntry,
        attachment_error: isOversized ? 'oversized' : 'fetch_failed',
      });
    }
  }

  if (!shouldPersist) return null;

  const updatesByIdx = new Map<number, PersistedTelegramAttachment>();
  for (let i = 0; i < results.length; i++) {
    updatesByIdx.set(i, results[i]!);
  }

  return mergePersistedAttachmentsInTx(opts.db, {
    siteId: opts.siteId,
    messageId: opts.messageId,
    tgAttachments: opts.tgAttachments,
    updatesByIdx,
  });
}

export async function hydrateSingleTelegramAttachmentToR2(opts: {
  db: TelegramAttachmentDbHandle;
  siteId: number;
  messageId: number;
  idx: number;
  tgAttachments: TelegramInboundAttachment[];
  filename: string;
  contentType: string;
  bytes: Buffer;
  putAttachmentFn?: typeof putAttachment;
}): Promise<PersistedTelegramAttachment | null> {
  if (opts.idx < 0 || opts.idx >= opts.tgAttachments.length) return null;
  if (opts.bytes.length > TG_INBOUND_R2_MAX_BYTES) return null;
  if (!opts.putAttachmentFn && !process.env.R2_BUCKET_NAME) return null;

  const tgAtt = opts.tgAttachments[opts.idx]!;
  const putFn = opts.putAttachmentFn ?? putAttachment;
  const sniffed = sniffRasterImageMime(opts.bytes);
  const disposition: 'inline' | 'attachment' = sniffed !== null ? 'inline' : 'attachment';
  const resolvedContentType = sniffed ?? opts.contentType;

  try {
    const putResult = await putFn({
      siteId: opts.siteId,
      messageId: opts.messageId,
      idx: opts.idx,
      filename: opts.filename,
      contentType: resolvedContentType,
      body: opts.bytes,
    });

    const updatedItem: PersistedTelegramAttachment = {
      filename: opts.filename,
      content_type: resolvedContentType,
      size: putResult.size,
      storage_key: putResult.storageKey,
      sha256: putResult.sha256,
      content_id: null,
      disposition,
      attachment_error: null,
      tg_file_id: tgAtt.fileId,
    };
    const merged = await mergePersistedAttachmentsInTx(opts.db, {
      siteId: opts.siteId,
      messageId: opts.messageId,
      tgAttachments: opts.tgAttachments,
      updatesByIdx: new Map([[opts.idx, updatedItem]]),
    });

    return merged[opts.idx] ?? updatedItem;
  } catch (err) {
    console.error(
      `[telegram/attachments] lazy hydrate failed site=${opts.siteId} msg=${opts.messageId} idx=${opts.idx}: ${(err as Error).message}`,
    );
    return null;
  }
}
