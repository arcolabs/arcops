// Shared zero-dependency regexes and helpers for inbound auth, verification,
// and OTP detection. Single source of truth for Layer-1 email shield exemptions
// (`inbox-email-shield.ts`) and Layer-2 sensitive-payload skipping
// (`inbox-decision.ts`).

export const SENSITIVE_AUTH_RE =
  /\b(?:sign[- ]?in (?:code|link)|log[- ]?in (?:code|link)|verification (?:code|link)|confirmation (?:code|link)|auth(?:entication)? (?:code|link)|security (?:code|pin)|recovery (?:code|link|key)|backup (?:code|key)|access code|passcode|one[- ]?time(?: pass(?:word|code)| code| pin)?|single[- ]?use (?:code|link|passcode)|otp\b|2fa\b|mfa\b|password reset|reset your password|magic link|confirm your (?:email|account)|verify your (?:email|account)|temporary password)\b/i;

export const SENSITIVE_AUTH_LOCALIZED_RE =
  /(?:验证码|驗證碼|登录码|登錄碼|动态码|動態碼|一次性密码|一次性密碼|重置密码|重置密碼|認証コード|確認コード|인증번호|인증 코드|código de verificación|code de vérification|bestätigungscode)/i;

export const AUTH_CONTEXT_RE =
  /\b(?:sign(?:ing)?[- ]?in|log(?:ging)?[- ]?in|authenticat(?:e|ing|ion)|verif(?:y|ying|ication)|two[- ]?factor|2fa|mfa|reset(?:ting)? (?:your )?password|account recovery|confirm(?:ing)? (?:your )?(?:email|account|identity))\b/i;

export const CONTEXTUAL_AUTH_CODE_RE =
  /(?:\b(?:code|pin|otp)\b[^.\r\n]{0,40}\b[A-Z0-9]{4,8}\b|\b\d{4,8}\b[^.\r\n]{0,40}\b(?:code|pin|otp)\b|\b(?:enter|use|type|input|paste)\s+(?:this\s+|the\s+)?(?:code|pin|\d{4,8})\b)/i;

export const CODE_ASSIGNMENT_RE =
  /\b(?:code|pin|otp)\b(?:\s+is|\s*[:：=＝])\s*(?:\d{4,8}|\d{3}[- ]\d{3}|[A-Z0-9]{4,8})\b/i;

export const ENTER_CODE_PROMPT_RE =
  /\b(?:enter|use|type|input|paste)\s+(?:this|the)\s+(?:code|pin|otp)\b/i;

export const STANDALONE_AUTH_DIGITS_RE =
  /(?:^|[\s:(\[])(?!(?:19|20)\d{2}(?=$|[\s.,:;!)\]-]))(?:\d{4,8}|\d{3}[- ]\d{3})(?=$|[\s.,:;!)\]])/m;

export const HTTP_URL_RE = /\bhttps?:\/\/[^\s"'<>]+/i;

export const SENSITIVE_AUTH_URL_RE =
  /(https?:\/\/[^/\s"'<>]+)\/[^\s"'<>]*(?:login|signin|sign-in|log-in|auth|verify|confirm|reset|magic|token|sso|oauth|activate|recover)[^\s"'<>]*/gi;

export const STANDALONE_CODE_LINE_RE =
  /(?:^\s*(?:\d{4,8}|\d{3}[- ]\d{3})\s*$|:\s*(?:\d{4,8}|\d{3}[- ]\d{3})(?=$|[\s.,:;!)\]]))/m;

export const SHORT_LIVED_OR_CONFIDENTIAL_RE =
  /\b(?:(?:expires?|valid) (?:in|for) \d+\s*(?:sec(?:ond)?s?|min(?:ute)?s?|h(?:ou)?rs?)|do not share|don't share|never share|keep (?:this|it) (?:private|secret|confidential))\b/i;

// Matches real auth/verify/confirm/reset/magic URLs and tokenized login links,
// while rejecting bare marketing `/login` CTAs.
export const TRANSACTIONAL_AUTH_URL_RE =
  /https?:\/\/[^/\s"'<>]+\/[^\s"'<>]*(?:(?:verif(?:y|ication)|confirm|reset|magic|activate|recover|otp|email[-_]?token|validate)[^\s"'<>]*|(?:login|signin|sign-in|log-in|auth)[^\s"'<>]*(?:[?&](?:token|code|key|sig|secret|t|c|hash|nonce)=|\/[A-Za-z0-9._~-]{16,}))/i;

export const EXPLICIT_TRANSACTIONAL_AUTH_RE =
  /\b(?:(?:your|the)\s+(?:[a-z0-9._-]+\s+){0,2}(?:verification|confirmation|sign[- ]?in|log[- ]?in|auth(?:entication)?|security|access|recovery|one[- ]?time|otp)\s+(?:code|pin|link|token|passcode)|(?:verification|confirmation|sign[- ]?in|log[- ]?in|security|one[- ]?time)\s+(?:code|pin)\s*(?:is|[:：=＝])|confirm\s+your\s+(?:email(?:\s+address)?|account|registration|submission|listing)|verify\s+your\s+(?:email(?:\s+address)?|account|identity|submission|listing|ownership|domain)|activate\s+your\s+account|create\s+your\s+account|complete\s+your\s+(?:registration|sign[- ]?up)|finish\s+(?:creating|setting\s+up)\s+your\s+account|reset\s+your\s+password|click\s+(?:the\s+(?:button|link)\s+(?:below\s+)?)?to\s+(?:verify|confirm|sign\s+in|log\s+in|activate|reset))\b/i;

export const LOCALIZED_OTP_CODE_RE =
  /(?:[:：=＝]\s*(?:\d{4,8}|\d{3}[- ]\d{3})(?=$|[\s.,:;!。；！？)\]])|(?:验证码|驗證碼|登录码|登錄碼|动态码|動態碼|一次性密码|一次性密碼|認証コード|確認コード|인증번호|인증 코드)[^\r\n]{0,20}(?:\d{4,8}|\d{3}[- ]\d{3}))/i;

export const TRANSACTIONAL_PROMO_DISQUALIFIER_RE =
  /\b(?:weekly\s+digest|daily\s+digest|monthly\s+digest|unsubscribe\s+from\s+this\s+list|mailing\s+list|promotional|special\s+offer|\d{1,2}%\s*off|limited[- ]time\s+offer|(?:promo|coupon|discount|voucher|referral)\s+code|flash\s+sale|black\s+friday|cyber\s+monday|free\s+webinar|reserve\s+your\s+seat|claim\s+your\s+(?:spot|discount|offer|bonus)|newsletter\s+issue|this\s+week(?:'s|\s+in)|confirm\s+your\s+subscription|subscribed\s+to\s+(?:our\s+)?newsletter|(?:weekly|daily|monthly)\s+newsletter)\b/i;

const MAX_TRANSACTIONAL_PLAIN_CHARS = 4_000;
const TRANSACTIONAL_TOP_CHARS = 1_200;
const MAX_URL_SCAN_CHARS = 16_000;

/**
 * Returns true when an inbound email looks like a genuine, concise
 * transactional verification / account-setup / OTP message rather than a
 * newsletter, digest, or promotional blast.
 */
export function isTransactionalVerificationEmail(input: {
  subject?: string | null;
  plainBody?: string | null;
  bodyHtml?: string | null;
}): boolean {
  const subject = (input.subject ?? '').trim();
  const plain = (input.plainBody ?? '').trim();
  if (plain.length > MAX_TRANSACTIONAL_PLAIN_CHARS) return false;

  const fullPlain = `${subject}\n${plain}`.trim();
  const topText = `${subject}\n${plain.slice(0, TRANSACTIONAL_TOP_CHARS)}`.trim();
  if (!topText) return false;

  if (TRANSACTIONAL_PROMO_DISQUALIFIER_RE.test(fullPlain)) return false;

  const combinedForUrls = [plain, input.bodyHtml ?? '']
    .filter(Boolean)
    .join('\n')
    .slice(0, MAX_URL_SCAN_CHARS);
  const hasStrongCodeCandidate =
    CONTEXTUAL_AUTH_CODE_RE.test(topText) ||
    CODE_ASSIGNMENT_RE.test(topText) ||
    STANDALONE_CODE_LINE_RE.test(topText) ||
    LOCALIZED_OTP_CODE_RE.test(topText);
  const hasTransactionalAuthUrl = TRANSACTIONAL_AUTH_URL_RE.test(combinedForUrls);
  const hasAnyHttpUrl = HTTP_URL_RE.test(combinedForUrls);

  // Tier 1: explicit personal/imperative verification or localized OTP phrase
  // paired with a code or any HTTP URL (supports ESP click-tracked verify links).
  if (
    (EXPLICIT_TRANSACTIONAL_AUTH_RE.test(topText) || SENSITIVE_AUTH_LOCALIZED_RE.test(topText)) &&
    (hasStrongCodeCandidate || hasAnyHttpUrl)
  ) {
    return true;
  }

  // Tier 2: broader auth phrase/context paired with a strong OTP code or explicit
  // transactional auth URL (blocks product announcements like "Introducing 2FA!"
  // or bare marketing `/login` links).
  if (
    (SENSITIVE_AUTH_RE.test(topText) || AUTH_CONTEXT_RE.test(topText)) &&
    (hasStrongCodeCandidate || hasTransactionalAuthUrl)
  ) {
    return true;
  }

  return false;
}
