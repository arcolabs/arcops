export type InboxChannel = 'email' | 'telegram' | 'discord' | 'web_widget';
export type InboxVisibility = 'private' | 'public_group';

export interface CheckInboxOutboundSafetyInput {
  body: string;
  channel?: InboxChannel;
  visibility?: InboxVisibility;
  siteDomain?: string | null;
  allowedSupportEmails?: readonly string[];
  tgUsername?: string | null;
  allowedTgHandles?: readonly string[] | null;
  forbiddenTerms?: readonly string[];
}

export interface InboxSafetyFlag {
  code: string;
  scope: 'all' | 'public_group';
  matchPreview: string;
  message: string;
}

export interface InboxOutboundSafetyResult {
  ok: boolean;
  blocked: boolean;
  safetyFlags: string[];
  details: InboxSafetyFlag[];
}

export const SECRET_PATTERNS: readonly RegExp[] = [
  /-----BEGIN[^\r\n]*PRIVATE KEY-----[\s\S]*?-----END[^\r\n]*PRIVATE KEY-----/g,
  /\bsk-[A-Za-z0-9_-]{8,}/g,
  /\b(?:sk|rk|pk)_(?:live|test)_[A-Za-z0-9]{8,}/g,
  /\bwhsec_[A-Za-z0-9]{8,}/g,
  /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{16,}/g,
  /\bgithub_pat_[A-Za-z0-9_]{16,}/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
  /\bxox[abprs]-[A-Za-z0-9-]+\b/g,
  /\bnousw_[A-Za-z0-9_-]{16,}/g,
  /\bts_[A-Za-z0-9_-]{16,}/g,
  /\bAIza[0-9A-Za-z_-]{20,}/g,
  /\b(?:vc_(?:live|test)|fal|mimo|gsk|hf)_[A-Za-z0-9_-]{8,}/g,
  /\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi,
  /\b(?:postgres(?:ql)?|mysql|redis|mongodb(?:\+srv)?):\/\/[^/\s:@]+:[^@\s]+@/gi,
];

const LOCAL_PATH_PATTERNS: readonly RegExp[] = [
  /(?:^|[\s"'`(])~\/(?:\.ssh|\.arcops|\.config|\.local|[^\s"'`)]+)/g,
  /(?:^|[\s"'`(])\/(?:home|Users)\/[A-Za-z0-9._-]+(?:\/[^\s"'`)]*)?/g,
  /(?:^|[\s"'`(])\/(?:root\/[^\s"'`)]*|etc\/(?:passwd|shadow|ssh\/[^\s"'`)]*))/g,
  /(?:^|[\s"'`(])[A-Za-z]:\\Users\\[^\s"'`)]+/gi,
];

const INTERNAL_CHANNEL_RE = /\bchannel\s*#\d+/i;

const INTERNAL_SQL_TABLE_RE =
  /\b(?:payment_orders|inbox_threads|inbox_messages|inbox_drafts|inbox_outbound_deliveries|telegram_bots|telegram_inbound_buffers|telegram_updates_seen|discord_bots|discord_inbound_buffers|discord_messages_seen|discord_customer_links|discord_moderation_actions|discord_moderation_overrides|provider_accounts|credit_transactions|workspace_feature_grants|platform_product_entitlements|api_tokens)\b/i;

const INTERNAL_NOTES_PATTERNS: readonly RegExp[] = [
  /(?:^|\r?\n)[ \t]*---+(?:[ \t]*\r?\n(?:[ \t]*\r?\n)*[ \t]*|[ \t]+)(?:\*{0,2}|#{1,3}[ \t]+)(?:Notes?|Internal[ \t]+notes?|Review[ \t]+notes?|Operator[ \t]+notes?|Admin[ \t]+notes?|Agent[ \t]+notes?|Investigation(?:[ \t]+summary)?|Draft[ \t]+notes?)\*{0,2}[ \t]*[:—-]/i,
  /(?:^|\r?\n)[ \t]*(?:\*{0,2}|#{1,3}[ \t]+)(?:Internal[ \t]+notes?|Notes[ \t]+for[ \t]+(?:operator|human|reviewer|team)|Operator[ \t]+notes?|Admin[ \t]+notes?)\*{0,2}[ \t]*:/i,
  /<!--\s*mika-investigation:/i,
];

/**
 * Converts HTML into plain text for outbound safety scanning while preserving
 * line breaks across block tags and retaining Mika comment markers.
 */
export function htmlToSafetyScanText(html: string): string {
  return html
    .replace(/<hr\b[^>]*\/?>/gi, '\n---\n')
    .replace(/<br\b[^>]*\/?>/gi, '\n')
    .replace(/<\/(?:p|div|li|h[1-6]|blockquote|pre|tr)>/gi, '\n')
    .replace(/<(?!\!--\s*mika-investigation:)[^>]+>/gi, ' ')
    .replace(/[ \t]+/g, ' ')
    .replace(/ *\n */g, '\n')
    .trim();
}

const EMAIL_RE = /[A-Za-z0-9._%+-]+@([A-Za-z0-9.-]+\.[A-Za-z]{2,})/g;

const FINANCIAL_AMOUNT_PATTERNS: readonly RegExp[] = [
  /(?:[$€]\s*\d+(?:[.,]\d{1,2})?|\d+(?:[.,]\d{1,2})?\s*(?:USD|USDT|USDC)\b)/i,
  /(?:[¥￥]\s*\d+(?:[.,]\d{1,2})?|\b\d+(?:[.,]\d{1,2})?\s*(?:RMB|CNY)\b)/i,
  /\b\d+(?:[.,]\d+)?\s*credits?\b/i,
  /(?:余额|账户余额|剩余额度|剩余积分|balance|wallet|remaining|credited|refunded)[^\n.]{0,24}\d+(?:[.,]\d+)?/i,
  /\d+(?:[.,]\d+)?[^\n.]{0,16}(?:元|余额|credits?\s+(?:left|remaining)|in\s+your\s+account)/i,
];

const ORDER_ID_PATTERNS: readonly RegExp[] = [
  /\b(?:order(?:\s*(?:id|no|number|#))?|invoice(?:\s*(?:id|no|number|#))?)[\s:#=-]*[A-Za-z0-9_-]{5,}\b/i,
  /(?:订单号|交易单号|商户单号|流水号)[\s：:#=-]*[A-Za-z0-9_-]{5,}/,
  /\b(?:ord|pi|ch|cs_live|cs_test|sub|re|py)_[A-Za-z0-9]{8,}\b/,
];

const TX_HASH_PATTERNS: readonly RegExp[] = [
  /\b0x[0-9a-fA-F]{64}\b/,
  /(?:tx|txid|hash|transaction|哈希|交易哈希)[\s：:#=-]*[0-9a-fA-F]{32,64}\b/i,
  /\b[0-9a-f]{64}\b/i,
];

const WALLET_ADDRESS_PATTERNS: readonly RegExp[] = [
  /\b0x[0-9a-fA-F]{40}\b/,
  /\bT[1-9A-HJ-NP-Za-km-z]{33}\b/,
  /\bbc1[qpzry9x8gf2tvdw0s3jn54khce6mua7l]{25,}\b/i,
];

// Matches international E.164 / US / CN phone formats without triggering on YYYY-MM-DD dates or semvers.
const PHONE_RE =
  /(?:^|[\s(,：:])(?:\+\d{1,3}[\s.-]?(?:\(\d{1,4}\)[\s.-]?)?(?:\d[\s.-]?){7,12}\d|\(\d{3}\)\s*\d{3}[\s.-]\d{4}|\b1[3-9]\d[\s.-]?\d{4}[\s.-]?\d{4}\b|\b\d{3}[\s.-]\d{3}[\s.-]\d{4}\b)(?=$|[\s).,;!?'"\]])/g;

const TG_HANDLE_RE = /(?:^|[\s(,：:;!?'"\[])@([A-Za-z][A-Za-z0-9_]{3,31})(?=$|[\s).,;!?'"\]])/g;

function normalizeDomain(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const cleaned = raw
    .trim()
    .toLowerCase()
    .replace(/^https?:\/\//, '')
    .replace(/\/.*$/, '')
    .replace(/^www\./, '');
  return cleaned || null;
}

function normalizeHandle(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const cleaned = raw.trim().replace(/^@+/, '').toLowerCase();
  return cleaned || null;
}

export function collectAllowedTelegramHandles(input: {
  tgUsername?: string | null;
  botUsername?: string | null;
  extraHandles?: readonly (string | null | undefined)[];
}): string[] {
  const out = new Set<string>();
  for (const candidate of [input.tgUsername, input.botUsername, ...(input.extraHandles ?? [])]) {
    const normalized = normalizeHandle(candidate);
    if (normalized) out.add(normalized);
  }
  return [...out];
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function buildForbiddenTermRegex(term: string): RegExp {
  const escaped = escapeRegExp(term);
  const asciiWord =
    /^[A-Za-z0-9][A-Za-z0-9 ._-]*[A-Za-z0-9]$/.test(term) || /^[A-Za-z0-9]$/.test(term);
  return asciiWord ? new RegExp(`\\b${escaped}\\b`, 'i') : new RegExp(escaped, 'i');
}

function maskPreview(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.length <= 8) return '[REDACTED]';
  return `${trimmed.slice(0, 4)}…${trimmed.slice(-2)}`;
}

function addFlag(flags: InboxSafetyFlag[], seen: Set<string>, flag: InboxSafetyFlag): void {
  if (seen.has(flag.code)) return;
  seen.add(flag.code);
  flags.push(flag);
}

export function checkInboxOutboundSafety(
  input: CheckInboxOutboundSafetyInput,
): InboxOutboundSafetyResult {
  const body = input.body ?? '';
  const channel: InboxChannel = input.channel ?? 'email';
  const visibility: InboxVisibility = input.visibility ?? 'private';
  const isPublicGroup = visibility === 'public_group';

  const details: InboxSafetyFlag[] = [];
  const seen = new Set<string>();

  for (const pattern of SECRET_PATTERNS) {
    pattern.lastIndex = 0;
    const m = pattern.exec(body);
    if (m) {
      addFlag(details, seen, {
        code: 'secret_pattern',
        scope: 'all',
        matchPreview: maskPreview(m[0]),
        message: 'Contains credential, API key, bearer token, private key, or DSN secret.',
      });
      break;
    }
  }

  for (const pattern of LOCAL_PATH_PATTERNS) {
    pattern.lastIndex = 0;
    const m = pattern.exec(body);
    if (m) {
      addFlag(details, seen, {
        code: 'local_file_path',
        scope: 'all',
        matchPreview: m[0].trim().slice(0, 32),
        message: 'Contains local workstation or server filesystem path.',
      });
      break;
    }
  }

  const channelMatch = body.match(INTERNAL_CHANNEL_RE);
  if (channelMatch) {
    addFlag(details, seen, {
      code: 'internal_channel_identifier',
      scope: 'all',
      matchPreview: channelMatch[0],
      message: 'Contains internal channel #N identifier.',
    });
  }

  const sqlMatch = body.match(INTERNAL_SQL_TABLE_RE);
  if (sqlMatch) {
    addFlag(details, seen, {
      code: 'internal_sql_table_name',
      scope: 'all',
      matchPreview: sqlMatch[0],
      message: 'Contains internal database table name.',
    });
  }

  for (const pattern of INTERNAL_NOTES_PATTERNS) {
    const m = body.match(pattern);
    if (m) {
      addFlag(details, seen, {
        code: 'internal_notes_in_body',
        scope: 'all',
        matchPreview: m[0].replace(/\s+/g, ' ').trim().slice(0, 40),
        message: 'Contains internal review or operator notes block in customer reply body.',
      });
      break;
    }
  }

  if (Array.isArray(input.forbiddenTerms)) {
    for (const rawTerm of input.forbiddenTerms) {
      const term = rawTerm.trim();
      if (!term) continue;
      const re = buildForbiddenTermRegex(term);
      const m = body.match(re);
      if (m) {
        addFlag(details, seen, {
          code: 'forbidden_term',
          scope: 'all',
          matchPreview: m[0],
          message: `Contains site-configured forbidden term (${term}).`,
        });
        break;
      }
    }
  }

  if (isPublicGroup || channel === 'telegram') {
    // Public-group PII/account redlines only trigger when visibility is public_group.
    if (isPublicGroup) {
      const siteDomain = normalizeDomain(input.siteDomain);
      const allowedEmails = new Set(
        (input.allowedSupportEmails ?? []).map((e) => e.trim().toLowerCase()).filter(Boolean),
      );

      EMAIL_RE.lastIndex = 0;
      let emailMatch: RegExpExecArray | null;
      while ((emailMatch = EMAIL_RE.exec(body)) !== null) {
        const fullEmail = emailMatch[0].toLowerCase();
        const emailDomain = emailMatch[1]?.toLowerCase().replace(/^www\./, '') ?? '';
        const isSiteOwnEmail =
          allowedEmails.has(fullEmail) || (siteDomain !== null && emailDomain === siteDomain);
        if (!isSiteOwnEmail) {
          addFlag(details, seen, {
            code: 'email_address_in_public_group',
            scope: 'public_group',
            matchPreview: maskPreview(fullEmail),
            message: 'Third-party or customer email address cannot be posted in a public group.',
          });
          break;
        }
      }

      for (const pattern of FINANCIAL_AMOUNT_PATTERNS) {
        const m = body.match(pattern);
        if (m) {
          addFlag(details, seen, {
            code: 'financial_amount_in_public_group',
            scope: 'public_group',
            matchPreview: m[0].trim().slice(0, 32),
            message:
              'Account balance, credit count, or monetary amount cannot be posted in a public group.',
          });
          break;
        }
      }

      for (const pattern of ORDER_ID_PATTERNS) {
        const m = body.match(pattern);
        if (m) {
          addFlag(details, seen, {
            code: 'order_id_in_public_group',
            scope: 'public_group',
            matchPreview: maskPreview(m[0]),
            message: 'Order or payment identifier cannot be posted in a public group.',
          });
          break;
        }
      }

      for (const pattern of TX_HASH_PATTERNS) {
        const m = body.match(pattern);
        if (m) {
          addFlag(details, seen, {
            code: 'tx_hash_in_public_group',
            scope: 'public_group',
            matchPreview: maskPreview(m[0]),
            message: 'Transaction hash cannot be posted in a public group.',
          });
          break;
        }
      }

      for (const pattern of WALLET_ADDRESS_PATTERNS) {
        const m = body.match(pattern);
        if (m) {
          addFlag(details, seen, {
            code: 'wallet_address_in_public_group',
            scope: 'public_group',
            matchPreview: maskPreview(m[0]),
            message: 'Crypto wallet address cannot be posted in a public group.',
          });
          break;
        }
      }

      PHONE_RE.lastIndex = 0;
      const phoneMatch = PHONE_RE.exec(body);
      if (phoneMatch) {
        addFlag(details, seen, {
          code: 'phone_number_in_public_group',
          scope: 'public_group',
          matchPreview: maskPreview(phoneMatch[0]),
          message: 'Phone number cannot be posted in a public group.',
        });
      }

      const allowedHandles = new Set<string>();
      const ownHandle = normalizeHandle(input.tgUsername);
      if (ownHandle) allowedHandles.add(ownHandle);
      for (const rawHandle of input.allowedTgHandles ?? []) {
        const normalized = normalizeHandle(rawHandle);
        if (normalized) allowedHandles.add(normalized);
      }
      TG_HANDLE_RE.lastIndex = 0;
      let handleMatch: RegExpExecArray | null;
      while ((handleMatch = TG_HANDLE_RE.exec(body)) !== null) {
        const handle = handleMatch[1]?.toLowerCase() ?? '';
        if (!handle) continue;
        if (allowedHandles.has(handle)) continue;
        addFlag(details, seen, {
          code: 'third_party_handle_in_public_group',
          scope: 'public_group',
          matchPreview: `@${handle}`,
          message: 'Third-party @username handle cannot be mentioned in a public group.',
        });
        break;
      }
    }
  }

  const safetyFlags = details.map((d) => d.code);
  return {
    ok: safetyFlags.length === 0,
    blocked: safetyFlags.length > 0,
    safetyFlags,
    details,
  };
}
