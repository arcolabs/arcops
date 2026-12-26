// Plain-text body for inbound-mail notifications (Lark card).
//
// The notification shows what the sender newly wrote, not the whole quoted
// conversation. Quoted lines ("> …", HTML <blockquote>) are dropped wherever
// they appear, so inline answers written between quotes are kept. Unquoted
// history blocks (Outlook/Feishu header blocks, "Original Message") end the
// new content. The full message, history included, stays in the Arcops thread.

export const NOTIFICATION_BODY_MAX_CHARS = 8000;

const ENTITIES: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
};

const INNERMOST_BLOCKQUOTE = /<blockquote\b[^>]*>(?:(?!<blockquote\b)[\s\S])*?<\/blockquote>/gi;

export function htmlToText(html: string): string {
  let withoutQuotes = html.replace(/<(script|style|head)[\s\S]*?<\/\1>/gi, '');
  // Remove quoted history innermost-first so nested quotes collapse fully.
  for (let i = 0; i < 20; i++) {
    const next = withoutQuotes.replace(INNERMOST_BLOCKQUOTE, '\n');
    if (next === withoutQuotes) break;
    withoutQuotes = next;
  }
  return withoutQuotes
    .replace(/<\/(p|div|li|tr|thead|tbody|tfoot|h[1-6]|ul|ol|table)>/gi, '\n')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (match, code: string) => {
      if (code[0] === '#') {
        const n =
          code[1]?.toLowerCase() === 'x'
            ? parseInt(code.slice(2), 16)
            : parseInt(code.slice(1), 10);
        return Number.isFinite(n) && n > 0 && n < 0x110000 ? String.fromCodePoint(n) : match;
      }
      return ENTITIES[code.toLowerCase()] ?? match;
    })
    .split('\n')
    .map((line) => line.replace(/[ \t]+/g, ' ').trim())
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

// "On … wrote:" / "在 … 写道：" attribution lines introduce quotes; they are
// dropped like the quotes themselves (the answer may follow inline).
function isAttribution(lines: string[], i: number): number {
  const line = lines[i].trim();
  if (/^on\s.+\bwrote:\s*$/i.test(line) || /^在\s*.+写道[:：]\s*$/.test(line)) return 1;
  const next = (lines[i + 1] ?? '').trim();
  if (/^on\s.+$/i.test(line) && line.length < 200 && /\bwrote:\s*$/i.test(next)) return 2;
  return 0;
}

// Unquoted history: everything from here on is the earlier conversation.
function isUnquotedHistoryStart(lines: string[], i: number): boolean {
  const line = lines[i].trim();
  if (/^-{2,}\s*(original message|forwarded message|原始邮件)\s*-{2,}\s*$/i.test(line)) return true;
  if (/^(from|发件人)\s*[:：].+$/i.test(line)) {
    const following = lines
      .slice(i + 1, i + 5)
      .map((l) => l.trim())
      .join('\n');
    return /^(sent|date|to|subject|发送时间|时间|收件人|主题)\s*[:：]/im.test(following);
  }
  return false;
}

export function stripQuotedHistory(text: string): { text: string; stripped: boolean } {
  const lines = text.replace(/\r\n?/g, '\n').split('\n');
  const kept: string[] = [];
  let stripped = false;
  for (let i = 0; i < lines.length; i++) {
    if (i > 0 && isUnquotedHistoryStart(lines, i)) {
      stripped = true;
      break;
    }
    const attribution = isAttribution(lines, i);
    if (attribution > 0) {
      stripped = true;
      i += attribution - 1;
      continue;
    }
    if (/^\s*>/.test(lines[i])) {
      stripped = true;
      continue;
    }
    kept.push(lines[i]);
  }
  const result = kept
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  // Never return nothing for a mail that only quotes: fall back to the original.
  return result ? { text: result, stripped } : { text: text.trim(), stripped: false };
}

export function notificationBody(input: { text?: string | null; html?: string | null }): {
  body: string;
  truncated: boolean;
  historyStripped: boolean;
} {
  const htmlStripped = !input.text && Boolean(input.html && /<blockquote\b/i.test(input.html));
  const raw = (input.text ?? (input.html ? htmlToText(input.html) : ''))
    .replace(/\r\n?/g, '\n')
    .replace(/ /g, ' ');
  const { text, stripped } = stripQuotedHistory(raw);
  const historyStripped = stripped || htmlStripped;
  // Count and cut by code point so an emoji is never split into a lone surrogate.
  const chars = Array.from(text);
  if (chars.length <= NOTIFICATION_BODY_MAX_CHARS) {
    return { body: text, truncated: false, historyStripped };
  }
  return {
    body: chars.slice(0, NOTIFICATION_BODY_MAX_CHARS).join('').trimEnd(),
    truncated: true,
    historyStripped,
  };
}

type AttachmentLike = { filename?: unknown; content_id?: unknown; disposition?: unknown };

// Explicit MIME disposition decides; Content-ID is only a fallback for older
// records stored without a disposition.
function isListedAttachment(a: AttachmentLike): boolean {
  if (a.disposition === 'attachment') return true;
  if (a.disposition === 'inline') return false;
  return !a.content_id;
}

export function notificationAttachmentNames(attachments: unknown): string[] {
  if (!Array.isArray(attachments)) return [];
  return attachments
    .filter(
      (a): a is AttachmentLike & { filename: string } =>
        typeof a === 'object' &&
        a !== null &&
        typeof (a as AttachmentLike).filename === 'string' &&
        Boolean((a as { filename: string }).filename) &&
        isListedAttachment(a as AttachmentLike),
    )
    .map((a) => a.filename);
}
