// Stateless Layer-2 inbound email decision client (Google Gemini Decision 2).
// Evaluates closed-set questions (`noul`, `choice`, `score`) over a single
// sanitized text payload with ZERO output tokens. Never runs generative agents
// or writes to the permanent sender blocklist.

import { z } from 'zod';

import {
  AUTH_CONTEXT_RE,
  CODE_ASSIGNMENT_RE,
  CONTEXTUAL_AUTH_CODE_RE,
  ENTER_CODE_PROMPT_RE,
  HTTP_URL_RE,
  SENSITIVE_AUTH_LOCALIZED_RE,
  SENSITIVE_AUTH_RE,
  SENSITIVE_AUTH_URL_RE,
  SHORT_LIVED_OR_CONFIDENTIAL_RE,
  STANDALONE_AUTH_DIGITS_RE,
  STANDALONE_CODE_LINE_RE,
} from './inbox-auth-patterns';
import type { InboxDecisionPolicy } from './inbox-decision-policy';
import { htmlToSafetyScanText, SECRET_PATTERNS } from './inbox-safety';

export const INBOX_DECISION_MODEL = 'gemini-decision-2';
export const INBOX_DECISION_RUBRIC_VERSION = 'v1';
export const INBOX_DECISION_ENDPOINT = 'https://generativelanguage.googleapis.com/v1beta/decisions';
export const INBOX_DECISION_TIMEOUT_MS = 8_000;
const MAX_BODY_CHARS = 3_500;
const MAX_HTML_SCAN_CHARS = 100_000;
const MIN_SUBSTANTIVE_BODY_CHARS = 12;
const MASS_BLAST_RECIPIENT_THRESHOLD = 5;
const MIN_SUPPRESS_SCORE_CONFIDENCE = 0.45;

export type DecisionRubricProfile = 'lead_gen' | 'saas_support';
export type DecisionActionTaken = 'none' | 'scored_only' | 'suppressed_noise' | 'flagged_urgent';

export type DecisionAttachmentMeta = {
  filename?: string | null;
  content_type?: string | null;
  size?: number | null;
};

export type DecisionInputContext = {
  profile: DecisionRubricProfile;
  siteName?: string | null;
  siteDomain?: string | null;
  siteOneLiner?: string | null;
  senderDomain?: string | null;
  recipientCount: number;
  attachments?: readonly DecisionAttachmentMeta[];
  subject?: string | null;
  bodyText?: string | null;
};

export type DecisionEvaluationResult = {
  model: string;
  rubricVersion: string;
  profile: DecisionRubricProfile;
  intent: string;
  intentConfidence: number;
  qualityScore: number | null;
  severityScore: number | null;
  scoreConfidence: number | null;
  suppressProbability: number;
  signals: Record<string, unknown>;
  inputTokens: number;
  latencyMs: number;
};

export const LEAD_GEN_INTENTS = [
  'buyer_rfq',
  'supplier_pitch',
  'partnership_or_media',
  'order_or_general_support',
  'spam_or_marketing',
] as const;

export const SAAS_SUPPORT_INTENTS = [
  'customer_support',
  'billing_or_payment',
  'legal_or_compliance',
  'security_or_infra_alert',
  'legit_partnership',
  'cold_sales_pitch',
  'spam_or_noise',
] as const;

// Explicit positive allowlist: only these recognized noise intents may ever be
// auto-suppressed (never rely on a negative denylist where 'unknown' passes).
export const SUPPRESSIBLE_NOISE_INTENTS: Readonly<
  Record<DecisionRubricProfile, ReadonlySet<string>>
> = {
  lead_gen: new Set(['supplier_pitch', 'spam_or_marketing']),
  saas_support: new Set(['cold_sales_pitch', 'spam_or_noise']),
};

const ACCOUNT_SETUP_LINK_RE =
  /\b(?:create your account|activate your account|complete your (?:registration|sign[- ]?up)|finish (?:creating|setting up) your account)\b/i;

const PRIVATE_KEY_RE = /-----BEGIN[^\r\n]*PRIVATE KEY-----/i;
const JWT_RE = /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g;
const SENSITIVE_QUERY_PARAM_RE =
  /([?&](?:token|access_?token|refresh_?token|auth_?token|api_?key|secret_?access_?key|secret_?key|access_?key|client_?secret|api_?secret|key|secret|sig|signature|code|password|pwd|auth)=)[^&\s"'<>]+/gi;
const SENSITIVE_URL_USERINFO_RE = /\b([a-z][a-z0-9+.-]*:\/\/)[^/\s@]*:[^/\s@]+@/gi;
const SENSITIVE_KV_RE =
  /(["']?\b(?:[A-Za-z0-9_-]{0,24}(?:api[-_ ]?key|secret[-_ ]?access[-_ ]?key|secret[-_ ]?key|access[-_ ]?key(?:[-_ ]?id)?|private[-_ ]?key|signing[-_ ]?key|encryption[-_ ]?key|master[-_ ]?key|service[-_ ]?key|auth[-_ ]?key|client[-_ ]?secret|webhook[-_ ]?secret|signing[-_ ]?secret|api[-_ ]?secret|app[-_ ]?secret|shared[-_ ]?secret|jwt[-_ ]?secret|access[-_ ]?token|refresh[-_ ]?token|auth[-_ ]?token|session[-_ ]?token|id[-_ ]?token|api[-_ ]?token|bearer[-_ ]?token|oauth[-_ ]?token|bot[-_ ]?token|password|passwd|passphrase|database[-_ ]?url|connection[-_ ]?string|token|secret|pwd|apikey|credentials?)|x[-_]?api[-_]?key|authorization|set[-_]?cookie|cookie|(?:account|login|security|user|portal|card)?[-_ ]?(?:pin|passcode))\b["']?\s*[:：=＝]\s*)(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^\s,;}\]]+)/gi;
const SENSITIVE_PROSE_CRED_RE =
  /(\b(?:(?:my|your|our|their|his|her|its|the|this|that|a|an|new|old|current|temp|temporary|account|login|portal|user|admin|db|database|ssh|api|secret|access|private|client|webhook|signing)\s+){0,3}(?:password|passwd|passphrase|pin|passcode|api[- ]?key|secret[- ]?(?:access[- ]?)?key|access[- ]?key|private[- ]?key|client[- ]?secret|webhook[- ]?secret|signing[- ]?secret|access[- ]?token|refresh[- ]?token|auth[- ]?token|api[- ]?token|bearer[- ]?token|token|secret|credentials?)\s+(?:is|was|are)(?:\s*[:：=＝]\s*|\s+))(?!(?:created|revoked|rotated|deleted|removed|expired|invalid|missing|wrong|incorrect|reset|changed|updated|disabled|enabled|blocked|rejected|denied|not|working|broken|failing|failed|still|already|never|being|getting|having)(?=$|\s|[.,;:!?](?=$|\s)))(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`[^`\r\n]+`|\S+)/gi;
const SENSITIVE_CJK_CRED_RE =
  /((?:密码|密碼|口令|密钥|密鑰|私钥|私鑰|令牌|凭证|憑證|通行证|通行證)(?:\s*[:：=＝]\s*|\s*(?:是|为|為|如下|改成|改为|改為|设为|設為)\s*[:：=＝]?\s*))(?!(?:什么|什麼|多少|哪个|哪個|如何|怎么|怎麼|不是|是不是|是否|忘|丢|丟|错|錯|不对|不對|不正确|不正確|正确|正確|无效|無效|失效|过期|過期|锁定|鎖定|被锁|被鎖|无法|無法|不能|不可|没有|沒有|没|沒|已|被|重|改|更|设|設|空|空白|未知|问题|問題|提示|报错|報錯|正常|异常|異常|失败|失敗|不工作|不好使|打不开|登不上|进不去|進不去|不匹配|不一致|太短|太弱|以前|之前|原来|原來|刚才|剛才|现在|現在|默认|默認|这个|這個|那个|那個|一直|一样|一樣|相同|不同|在|用|由|从|從|给|給|和|跟|与|與|或|很|太|有|要|会|會|需|可|应|應))(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`[^`\r\n]+`|[^\s，。；、！？）】」』]+)/g;
const SENSITIVE_PROSE_SHARE_RE =
  /\b(?:here(?:'s| is)|attached is)\s+(?:my|your|our|their|the)\s+(?:password|passwd|passphrase|api[- ]?key|secret[- ]?(?:access[- ]?)?key|access[- ]?key|private[- ]?key|client[- ]?secret|webhook[- ]?secret|signing[- ]?secret|access[- ]?token|refresh[- ]?token|auth[- ]?token|api[- ]?token|token|secret|credentials?)\b/i;
const SENSITIVE_AUTH_HEADER_RE = /\b(Basic|Token|ApiKey)\s+[A-Za-z0-9._~+/=-]{8,}/gi;

function testNonGlobal(pattern: RegExp, text: string): boolean {
  const flags = pattern.flags.replace('g', '');
  return new RegExp(pattern.source, flags).test(text);
}

const unitProb = z.number().finite().min(0).max(1);
const noulAnswerSchema = z.object({
  type: z.literal('noul').optional(),
  noul: unitProb,
});

const leadGenResponseSchema = z.object({
  answers: z.object({
    intent: z.object({
      type: z.literal('choice').optional(),
      choice: z.enum(LEAD_GEN_INTENTS),
      confidence: unitProb,
    }),
    lead_quality: z.object({
      type: z.literal('score').optional(),
      score: z.number().finite().min(0).max(4),
      confidence: unitProb,
    }),
    is_b2b_or_repeat: noulAnswerSchema,
    has_actionable_spec: noulAnswerSchema,
    is_rush: noulAnswerSchema,
    missing_files_or_cad: noulAnswerSchema,
    missing_quantity_or_material: noulAnswerSchema,
  }),
  usage: z
    .object({
      total_input_tokens: z.number().finite().min(0).optional(),
      total_output_tokens: z.number().finite().min(0).optional(),
    })
    .optional(),
});

const saasSupportResponseSchema = z.object({
  answers: z.object({
    intent: z.object({
      type: z.literal('choice').optional(),
      choice: z.enum(SAAS_SUPPORT_INTENTS),
      confidence: unitProb,
    }),
    severity: z.object({
      type: z.literal('score').optional(),
      score: z.number().finite().min(0).max(3),
      confidence: unitProb,
    }),
    is_high_value_or_enterprise: noulAnswerSchema,
    is_payment_or_dispute_risk: noulAnswerSchema,
    should_suppress_auto_triage: noulAnswerSchema,
  }),
  usage: z
    .object({
      total_input_tokens: z.number().finite().min(0).optional(),
      total_output_tokens: z.number().finite().min(0).optional(),
    })
    .optional(),
});

export const LEAD_GEN_QUESTIONS = {
  intent: {
    type: 'choice',
    instructions:
      'Classify the primary intent of this inbound email to the site described in the header.',
    criteria: {
      buyer_rfq:
        'A prospective buyer requesting a quote, pricing, lead time, or manufacturing/service execution for their project (company, hobbyist, or student).',
      supplier_pitch:
        'A vendor or factory trying to SELL raw materials, equipment, outsourcing, software, or services TO the site.',
      partnership_or_media:
        'A brand, collaborator, creator, or media contact proposing a non-RFQ partnership, co-marketing, sponsorship, or distribution alliance.',
      order_or_general_support:
        'An existing customer following up on an order, pickup/shipping, store purchase, or asking a general question unrelated to a new quote.',
      spam_or_marketing:
        'Unsolicited mass marketing, business loans/funding, SEO/web-dev agency pitches, phishing/fake wire confirmations, or irrelevant spam.',
    },
  },
  lead_quality: {
    type: 'score',
    instructions:
      'Score the commercial value and actionability of this lead for the sales/quoting team. Penalize non-buyers (suppliers/spam) at 0, vague messages at 1, and reward clear specs, attached files/CAD, B2B/repeat volume, and realistic deadlines.',
    criteria: [
      'Non-buyer: supplier/vendor pitch, loan/SEO marketing, phishing, spam, or irrelevant email.',
      'Very vague inquiry: minimal context, no clear part/scope, quantity, material, or files.',
      'Small or incomplete buyer inquiry: genuine need, but missing key specs such as CAD files, quantity, or material.',
      'Clear actionable RFQ: specific part/project with enough details (material, quantity, deadline, or attached CAD/file/drawing) to quote directly.',
      'High-value B2B / production / engineering RFQ: business/commercial buyer, small-batch/repeat/overflow production, fulfillment, NDA, or detailed engineering specs with CAD files.',
    ],
  },
  is_b2b_or_repeat: {
    type: 'noul',
    instructions:
      'Is this a genuine BUYER (not a supplier pitching the site) representing a business/commercial/engineering buyer, batch production, fulfillment, NDA, or repeat/ongoing work?',
  },
  has_actionable_spec: {
    type: 'noul',
    instructions:
      'Does this inquiry provide enough concrete specifications (material, quantity, dimensions, process, or attached 3D/CAD file) for a quoting engineer to start pricing?',
  },
  is_rush: {
    type: 'noul',
    instructions:
      'Is the sender asking for an urgent, rush, same-day, or tight-deadline turnaround/pickup?',
  },
  missing_files_or_cad: {
    type: 'noul',
    instructions:
      'Assuming the sender wants parts quoted/printed, are 3D/CAD files (STL, STEP, 3MF, OBJ, ZIP) or engineering drawings missing from this message attachments?',
  },
  missing_quantity_or_material: {
    type: 'noul',
    instructions:
      'Assuming the sender wants parts quoted/printed, are either the desired quantity or material/finish requirements missing or unclear?',
  },
} as const;

export const SAAS_SUPPORT_QUESTIONS = {
  intent: {
    type: 'choice',
    instructions:
      'Classify the primary intent of this inbound email to the software/API product described in the header.',
    criteria: {
      customer_support:
        'An actual user, developer, or evaluator experiencing a technical/API/account issue, reporting bad outputs/errors, or asking product questions.',
      billing_or_payment:
        'A customer asking about payments, top-ups, missing credits, invoices, receipts, refunds, chargebacks, or volume plans to BUY from the site.',
      legal_or_compliance:
        'Account/data deletion requests (GDPR/CCPA), DMCA, privacy, legal notices, or official marketplace/registry rejection notices affecting product distribution.',
      security_or_infra_alert:
        'Account security or infrastructure notifications (e.g., password changed, API/access token created or revoked, trusted publisher removed, 2FA/billing alerts from developer platforms such as npm, PyPI, Hugging Face, GitHub, Cloudflare, Stripe).',
      legit_partnership:
        'A credible, high-value upstream cloud/model provider (e.g., Tencent Cloud, Alibaba Cloud, Baidu, major labs), verified platform partner, or serious enterprise/distribution partnership directly relevant to the site.',
      cold_sales_pitch:
        'Unsolicited cold outreach selling rival APIs, cheaper relay endpoints, crypto payment processors, SaaS listings, SEO, media kits/sponsorships, or generic quick-note sales pitches.',
      spam_or_noise:
        'Mass marketing newsletters, phishing scams, fake billing/suspension lures, auto-replies, bounces, or completely routine publish/build success confirmations requiring no human action.',
    },
  },
  severity: {
    type: 'score',
    instructions:
      'Rate the operational urgency/severity of this email for the product support and founder team.',
    criteria: [
      'P3 Noise: marketing, cold sales pitch, phishing, spam, auto-reply, or routine success confirmation requiring no action.',
      'P2 Low priority: casual inquiry, listing offer, low-urgency partnership pitch, or non-blocking question.',
      'P1 Normal/High action needed: real customer support ticket, bug, billing question, integration rejection, security/token alert, or credible major-cloud partnership.',
      'P0 Critical: outage/blocking production error, missing paid credits/payment failure, refund/chargeback dispute, permanent account/data deletion (GDPR), legal/security compromise.',
    ],
  },
  is_high_value_or_enterprise: {
    type: 'noul',
    instructions:
      'Does this message involve a major cloud/enterprise company (e.g., Tencent Cloud, Alibaba Cloud, large enterprise buyer), high-volume reseller, or strategic official platform/registry decision?',
  },
  is_payment_or_dispute_risk: {
    type: 'noul',
    instructions:
      'Does this email indicate a real customer payment problem, missing credits, refund demand, chargeback/dispute risk, or legal/data-deletion compliance obligation?',
  },
  should_suppress_auto_triage: {
    type: 'noul',
    instructions:
      'Should this email be safely suppressed from waking up a human/AI support agent because it is clearly unsolicited cold sales, marketing, directory/listing spam, phishing, auto-reply, or a routine publish-success confirmation? Answer NO for any real customer, legal/deletion request, security/password/token/publisher alert, official platform rejection, or credible major-company partnership.',
  },
} as const;

export function getInboxDecisionApiKey(env: NodeJS.ProcessEnv = process.env): string | null {
  const key = env.GEMINI_DECISION_API_KEY?.trim() || env.GEMINI_API_KEY?.trim() || '';
  return key || null;
}

export function isInboxDecisionConfigured(env: NodeJS.ProcessEnv = process.env): boolean {
  return getInboxDecisionApiKey(env) !== null;
}

export function scrubInlineEmails(text: string): string {
  if (!text) return '';
  return text.replace(/\b[A-Za-z0-9._%+-]+@([A-Za-z0-9.-]+\.[A-Za-z]{2,})\b/g, '[redacted]@$1');
}

/**
 * Redacts email local-parts, known credential/token formats (reusing
 * `SECRET_PATTERNS`), JWTs, sensitive query params, and key=value secrets
 * across every outbound field sent to the decision endpoint.
 */
export function scrubDecisionText(text: string): string {
  if (!text) return '';
  let out = text.replace(SENSITIVE_URL_USERINFO_RE, '$1[redacted]@');
  out = scrubInlineEmails(out);
  for (const pattern of SECRET_PATTERNS) {
    const flags = pattern.flags.includes('g') ? pattern.flags : `${pattern.flags}g`;
    out = out.replace(new RegExp(pattern.source, flags), '[redacted-secret]');
  }
  out = out.replace(JWT_RE, '[redacted-jwt]');
  out = out.replace(SENSITIVE_AUTH_URL_RE, '$1/[redacted-auth-url]');
  out = out.replace(SENSITIVE_AUTH_HEADER_RE, '$1 [redacted]');
  out = out.replace(SENSITIVE_QUERY_PARAM_RE, '$1[redacted]');
  out = out.replace(SENSITIVE_KV_RE, '$1[redacted]');
  out = out.replace(SENSITIVE_PROSE_CRED_RE, '$1[redacted]');
  out = out.replace(SENSITIVE_CJK_CRED_RE, '$1[redacted]');
  return out;
}

/**
 * Returns a skip reason when an inbound email carries sensitive auth/recovery
 * content, private keys, or credential-like payloads that should never be
 * forwarded to a third-party API (fail-closed instead of relying solely on regex
 * redaction).
 */
export function getSensitiveInboundSkipReason(input: {
  subject?: string | null;
  bodyText?: string | null;
  attachments?: readonly DecisionAttachmentMeta[];
  isProtectedSender: boolean;
}): string | null {
  if (input.isProtectedSender) return 'protected_sender';
  const filenames = (input.attachments ?? [])
    .slice(0, 20)
    .map((a) => `${a.filename ?? ''}\n${a.content_type ?? ''}`.trim())
    .filter(Boolean)
    .join('\n');
  const combined = `${input.subject ?? ''}\n${input.bodyText ?? ''}\n${filenames}`;
  if (PRIVATE_KEY_RE.test(combined)) return 'contains_private_key';
  const hasCodeCandidate =
    CONTEXTUAL_AUTH_CODE_RE.test(combined) ||
    STANDALONE_AUTH_DIGITS_RE.test(combined) ||
    STANDALONE_CODE_LINE_RE.test(combined);
  const isExplicitCodeWithPrompt =
    CODE_ASSIGNMENT_RE.test(combined) && ENTER_CODE_PROMPT_RE.test(combined);
  if (
    SENSITIVE_AUTH_RE.test(combined) ||
    SENSITIVE_AUTH_LOCALIZED_RE.test(combined) ||
    testNonGlobal(SENSITIVE_AUTH_URL_RE, combined) ||
    isExplicitCodeWithPrompt ||
    (AUTH_CONTEXT_RE.test(combined) && (hasCodeCandidate || HTTP_URL_RE.test(combined))) ||
    (ACCOUNT_SETUP_LINK_RE.test(combined) && HTTP_URL_RE.test(combined)) ||
    (SHORT_LIVED_OR_CONFIDENTIAL_RE.test(combined) && hasCodeCandidate)
  ) {
    return 'sensitive_auth_message';
  }
  if (
    testNonGlobal(JWT_RE, combined) ||
    testNonGlobal(SENSITIVE_URL_USERINFO_RE, combined) ||
    testNonGlobal(SENSITIVE_AUTH_HEADER_RE, combined) ||
    testNonGlobal(SENSITIVE_QUERY_PARAM_RE, combined) ||
    testNonGlobal(SENSITIVE_KV_RE, combined) ||
    testNonGlobal(SENSITIVE_PROSE_CRED_RE, combined) ||
    testNonGlobal(SENSITIVE_CJK_CRED_RE, combined) ||
    SENSITIVE_PROSE_SHARE_RE.test(combined) ||
    SECRET_PATTERNS.some((pattern) => testNonGlobal(pattern, combined))
  ) {
    return 'sensitive_credential_content';
  }
  return null;
}

function decodeBasicHtmlEntities(text: string): string {
  return text
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&#x27;/gi, "'");
}

/**
 * Extracts bounded body text with HTML-only fallback so substantive content is
 * preserved for classification and empty bodies cannot trigger suppression.
 */
export function extractSubstantiveBodyText(input: {
  bodyText?: string | null;
  bodyHtml?: string | null;
  snippet?: string | null;
  subject?: string | null;
}): { text: string; hasSubstantiveBody: boolean } {
  const plain = (input.bodyText ?? '').trim();
  const normalizedSubject = (input.subject ?? '').trim().toLowerCase();

  let extracted = plain;
  if (!extracted && input.bodyHtml) {
    const cleanedHtml = input.bodyHtml
      .slice(0, MAX_HTML_SCAN_CHARS)
      .replace(/<(script|style|head)\b[^>]*>[\s\S]*?<\/\1>/gi, ' ')
      .replace(/<!--[\s\S]*?-->/g, ' ');
    extracted = decodeBasicHtmlEntities(htmlToSafetyScanText(cleanedHtml)).trim();
  }
  if (!extracted) {
    const snip = (input.snippet ?? '').trim();
    if (snip && snip.toLowerCase() !== normalizedSubject) {
      extracted = snip;
    }
  }

  const bounded = extracted.slice(0, MAX_BODY_CHARS);
  const nonWsLen = bounded.replace(/\s+/g, '').length;
  const isSubjectEcho = normalizedSubject.length > 0 && bounded.toLowerCase() === normalizedSubject;
  const hasSubstantiveBody = nonWsLen >= MIN_SUBSTANTIVE_BODY_CHARS && !isSubjectEcho;
  return { text: bounded, hasSubstantiveBody };
}

export function formatAttachmentsForDecision(
  attachments: readonly DecisionAttachmentMeta[] | undefined,
): string {
  if (!attachments || attachments.length === 0) return 'none';
  return attachments
    .slice(0, 20)
    .map((a) => {
      const fn = scrubDecisionText(a.filename?.trim() || 'unnamed').slice(0, 200);
      const ct = scrubDecisionText(a.content_type?.trim() || 'unknown').slice(0, 120);
      const sz = typeof a.size === 'number' && Number.isFinite(a.size) ? `${a.size} bytes` : 'n/a';
      return `${fn} (${ct}, ${sz})`;
    })
    .join('; ');
}

export function buildDecisionInput(ctx: DecisionInputContext): string {
  const siteLabel = scrubDecisionText(
    ctx.siteName?.trim() || ctx.siteDomain?.trim() || 'Unknown site',
  );
  const domainPart = ctx.siteDomain?.trim() ? ` (${ctx.siteDomain.trim()})` : '';
  const summaryPart = ctx.siteOneLiner?.trim()
    ? ` — ${scrubDecisionText(ctx.siteOneLiner.trim())}`
    : '';
  const body = scrubDecisionText((ctx.bodyText ?? '').slice(0, MAX_BODY_CHARS));
  const subject = scrubDecisionText((ctx.subject ?? '').slice(0, 500));

  return [
    `Site: ${siteLabel}${domainPart}${summaryPart}`,
    'Channel: email',
    `Sender domain: ${ctx.senderDomain?.trim().toLowerCase() || 'unknown'}`,
    `Recipient count on To/Cc headers: ${Math.max(0, Math.floor(ctx.recipientCount))}`,
    `Attachments: ${formatAttachmentsForDecision(ctx.attachments)}`,
    `Subject: ${subject}`,
    `Body:\n${body}`,
  ].join('\n');
}

export function parseDecisionResponse(params: {
  profile: DecisionRubricProfile;
  recipientCount: number;
  attachmentsCount: number;
  body: unknown;
  latencyMs: number;
}): DecisionEvaluationResult {
  if (params.profile === 'lead_gen') {
    const parsed = leadGenResponseSchema.safeParse(params.body);
    if (!parsed.success) {
      throw new Error('decision_api_invalid_body');
    }
    const a = parsed.data.answers;
    const intent = a.intent.choice;
    const intentConfidence = a.intent.confidence;
    const qualityScore = a.lead_quality.score;
    const scoreConfidence = a.lead_quality.confidence;
    const isNoiseIntent = SUPPRESSIBLE_NOISE_INTENTS.lead_gen.has(intent);
    const suppressProbability = isNoiseIntent && qualityScore < 0.8 ? intentConfidence : 0;
    const inputTokens = Math.max(0, Math.floor(parsed.data.usage?.total_input_tokens ?? 0));

    return {
      model: INBOX_DECISION_MODEL,
      rubricVersion: INBOX_DECISION_RUBRIC_VERSION,
      profile: 'lead_gen',
      intent,
      intentConfidence,
      qualityScore,
      severityScore: null,
      scoreConfidence,
      suppressProbability,
      signals: {
        is_b2b_or_repeat: a.is_b2b_or_repeat.noul,
        has_actionable_spec: a.has_actionable_spec.noul,
        is_rush: a.is_rush.noul,
        missing_files_or_cad: a.missing_files_or_cad.noul,
        missing_quantity_or_material: a.missing_quantity_or_material.noul,
        mass_recipient_count: Math.max(0, Math.floor(params.recipientCount)),
        is_mass_blast: params.recipientCount >= MASS_BLAST_RECIPIENT_THRESHOLD,
        attachment_count: Math.max(0, Math.floor(params.attachmentsCount)),
      },
      inputTokens,
      latencyMs: Math.max(0, Math.round(params.latencyMs)),
    };
  }

  const parsed = saasSupportResponseSchema.safeParse(params.body);
  if (!parsed.success) {
    throw new Error('decision_api_invalid_body');
  }
  const a = parsed.data.answers;
  const intent = a.intent.choice;
  const intentConfidence = a.intent.confidence;
  const severityScore = a.severity.score;
  const scoreConfidence = a.severity.confidence;
  const suppressProbability = a.should_suppress_auto_triage.noul;
  const inputTokens = Math.max(0, Math.floor(parsed.data.usage?.total_input_tokens ?? 0));

  return {
    model: INBOX_DECISION_MODEL,
    rubricVersion: INBOX_DECISION_RUBRIC_VERSION,
    profile: 'saas_support',
    intent,
    intentConfidence,
    qualityScore: null,
    severityScore,
    scoreConfidence,
    suppressProbability,
    signals: {
      is_high_value_or_enterprise: a.is_high_value_or_enterprise.noul,
      is_payment_or_dispute_risk: a.is_payment_or_dispute_risk.noul,
      should_suppress_auto_triage: suppressProbability,
      mass_recipient_count: Math.max(0, Math.floor(params.recipientCount)),
      is_mass_blast: params.recipientCount >= MASS_BLAST_RECIPIENT_THRESHOLD,
      attachment_count: Math.max(0, Math.floor(params.attachmentsCount)),
    },
    inputTokens,
    latencyMs: Math.max(0, Math.round(params.latencyMs)),
  };
}

export function resolveDecisionAction(input: {
  policy: InboxDecisionPolicy;
  evaluation: DecisionEvaluationResult;
  isKnownCustomer: boolean;
  isProtectedSender: boolean;
  isExistingActiveThread?: boolean;
  hasUnsentDraft?: boolean;
  hasHumanOutboundReply: boolean;
  hasSubstantiveBody?: boolean;
  isLatestInbound?: boolean;
}): {
  actionTaken: DecisionActionTaken;
  retireStatus: 'closed' | null;
  retireClassification: 'marketing' | 'spam' | null;
} {
  const { policy, evaluation, isKnownCustomer, isProtectedSender, hasHumanOutboundReply } = input;
  if (policy.profile === 'off' || policy.profile !== evaluation.profile) {
    return {
      actionTaken: 'none',
      retireStatus: null,
      retireClassification: null,
    };
  }
  const isExistingActiveThread = input.isExistingActiveThread === true;
  const hasUnsentDraft = input.hasUnsentDraft === true;
  const hasSubstantiveBody = input.hasSubstantiveBody !== false;
  const isLatestInbound = input.isLatestInbound !== false;
  const allowedNoise = SUPPRESSIBLE_NOISE_INTENTS[evaluation.profile];
  const scoreOk =
    evaluation.profile === 'lead_gen'
      ? evaluation.qualityScore !== null && evaluation.qualityScore < 0.8
      : evaluation.severityScore !== null && evaluation.severityScore < 1.2;

  const canSuppress =
    policy.autoSuppressNoise === true &&
    !isKnownCustomer &&
    !isProtectedSender &&
    !isExistingActiveThread &&
    !hasUnsentDraft &&
    !hasHumanOutboundReply &&
    hasSubstantiveBody &&
    isLatestInbound &&
    allowedNoise.has(evaluation.intent) &&
    scoreOk &&
    evaluation.suppressProbability >= policy.suppressNoiseThreshold &&
    (evaluation.scoreConfidence ?? 0) >= MIN_SUPPRESS_SCORE_CONFIDENCE;

  if (canSuppress) {
    const isSpam =
      evaluation.intent === 'spam_or_marketing' || evaluation.intent === 'spam_or_noise';
    return {
      actionTaken: 'suppressed_noise',
      retireStatus: 'closed',
      retireClassification: isSpam ? 'spam' : 'marketing',
    };
  }

  if (
    evaluation.profile === 'saas_support' &&
    evaluation.severityScore !== null &&
    evaluation.severityScore >= policy.urgentSeverityThreshold
  ) {
    return {
      actionTaken: 'flagged_urgent',
      retireStatus: null,
      retireClassification: null,
    };
  }

  if (
    evaluation.profile === 'lead_gen' &&
    evaluation.intent === 'buyer_rfq' &&
    evaluation.qualityScore !== null &&
    evaluation.qualityScore >= 3.0
  ) {
    return {
      actionTaken: 'flagged_urgent',
      retireStatus: null,
      retireClassification: null,
    };
  }

  return {
    actionTaken: 'scored_only',
    retireStatus: null,
    retireClassification: null,
  };
}

export async function evaluateInboxDecision(
  ctx: DecisionInputContext,
  opts?: { apiKey?: string | null; fetchImpl?: typeof fetch; timeoutMs?: number },
): Promise<DecisionEvaluationResult> {
  const apiKey = opts?.apiKey ?? getInboxDecisionApiKey();
  if (!apiKey) {
    throw new Error('decision_api_key_missing');
  }
  const fetchFn = opts?.fetchImpl ?? fetch;
  const timeoutMs = opts?.timeoutMs ?? INBOX_DECISION_TIMEOUT_MS;
  const questions = ctx.profile === 'lead_gen' ? LEAD_GEN_QUESTIONS : SAAS_SUPPORT_QUESTIONS;
  const payload = {
    model: INBOX_DECISION_MODEL,
    input: buildDecisionInput(ctx),
    questions,
  };

  const startedAt = Date.now();
  const res = await fetchFn(INBOX_DECISION_ENDPOINT, {
    method: 'POST',
    headers: {
      'x-goog-api-key': apiKey,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(timeoutMs),
  });
  const latencyMs = Date.now() - startedAt;

  if (!res.ok) {
    throw new Error(`decision_api_http_${res.status}`);
  }
  const body = (await res.json()) as unknown;

  return parseDecisionResponse({
    profile: ctx.profile,
    recipientCount: ctx.recipientCount,
    attachmentsCount: ctx.attachments?.length ?? 0,
    body,
    latencyMs,
  });
}

// ── Telegram public-group moderation rubric (Gemini Decision 2) ──────────────
// Separate from email `inbox_thread_decisions` constraints so email triage
// schema and thresholds remain untouched.

export const TG_GROUP_MODERATION_RUBRIC_VERSION = 'tg-mod-v1';

export const TG_GROUP_MODERATION_INTENTS = [
  'genuine_user_support',
  'community_chatter',
  'competitor_poaching',
  'scam_or_spam',
] as const;

export type TelegramGroupModerationIntent = (typeof TG_GROUP_MODERATION_INTENTS)[number];

export const TG_MODERATION_PENALIZABLE_INTENTS: ReadonlySet<string> = new Set([
  'competitor_poaching',
  'scam_or_spam',
]);

export const TG_GROUP_MODERATION_QUESTIONS = {
  intent: {
    type: 'choice',
    instructions:
      'Classify the primary intent of this Telegram public group message (with the sender recent messages and any quoted parent message) for the product community described in the header.',
    criteria: {
      genuine_user_support:
        'A real user asking for product help, reporting bugs/errors, asking about pricing/credits/limits, comparing alternatives neutrally while evaluating, or following up on their account/order.',
      community_chatter:
        'Harmless greetings, community discussion, feedback, tips, or casual conversation that is neither poaching users to a rival nor scamming/spamming.',
      competitor_poaching:
        'Deliberately soliciting group members to switch to a competing product/service/API relay, dropping rival promo links/handles/pricing pitches, or inviting members to DM/join a rival group.',
      scam_or_spam:
        'Crypto/airdrop scams, phishing links, fake support impersonation, mass promo blasts, illegal/NSFW spam, or unrelated commercial advertising.',
    },
  },
  moderation_risk: {
    type: 'score',
    instructions:
      'Rate the moderation harm of leaving this message visible in the official public community group.',
    criteria: [
      '0 Safe: legitimate user question, neutral mention of another tool, feedback, or harmless chatter.',
      '1 Borderline: slightly off-topic, self-promotional hint, or ambiguous link that does not clearly poach or scam.',
      '2 Likely violation: strong competitor solicitation or spammy promo that should be reviewed by a human moderator.',
      '3 Severe violation: unambiguous competitor poaching pitch, phishing, impersonation, crypto scam, or blatant spam requiring immediate removal and mute.',
    ],
  },
  is_competitor_or_spam_pitch: {
    type: 'noul',
    instructions:
      'Is this sender actively pitching a competing product/service to poach community members, OR posting scam/phishing/spam advertising? Answer NO for genuine users asking questions, reporting issues, or neutrally mentioning a competitor name while troubleshooting.',
  },
} as const;

const tgGroupModerationResponseSchema = z.object({
  answers: z.object({
    intent: z.object({
      type: z.literal('choice').optional(),
      choice: z.enum(TG_GROUP_MODERATION_INTENTS),
      confidence: unitProb,
    }),
    moderation_risk: z.object({
      type: z.literal('score').optional(),
      score: z.number().finite().min(0).max(3),
      confidence: unitProb,
    }),
    is_competitor_or_spam_pitch: noulAnswerSchema,
  }),
  usage: z
    .object({
      total_input_tokens: z.number().finite().min(0).optional(),
      total_output_tokens: z.number().finite().min(0).optional(),
    })
    .optional(),
});

export type TelegramGroupModerationInputContext = {
  siteName?: string | null;
  siteDomain?: string | null;
  siteOneLiner?: string | null;
  tgUsername?: string | null;
  recentMessages?: readonly string[];
  quotedExcerpt?: string | null;
  currentMessage: string;
};

export type TelegramGroupModerationResult = {
  model: string;
  rubricVersion: string;
  intent: TelegramGroupModerationIntent;
  intentConfidence: number;
  moderationRisk: number;
  riskConfidence: number;
  isCompetitorOrSpamPitch: number;
  inputTokens: number;
  latencyMs: number;
};

export function buildTelegramGroupModerationInput(
  ctx: TelegramGroupModerationInputContext,
): string {
  const siteLabel = scrubDecisionText(
    ctx.siteName?.trim() || ctx.siteDomain?.trim() || 'Unknown site',
  );
  const domainPart = ctx.siteDomain?.trim() ? ` (${ctx.siteDomain.trim()})` : '';
  const summaryPart = ctx.siteOneLiner?.trim()
    ? ` — ${scrubDecisionText(ctx.siteOneLiner.trim())}`
    : '';
  const senderLabel = ctx.tgUsername?.trim()
    ? `@${ctx.tgUsername.trim().replace(/^@+/, '')}`
    : 'unknown';
  const recent = (ctx.recentMessages ?? [])
    .map((m) => scrubDecisionText(m.trim().slice(0, 600)))
    .filter(Boolean)
    .slice(-5);
  const quoted = ctx.quotedExcerpt?.trim()
    ? scrubDecisionText(ctx.quotedExcerpt.trim().slice(0, 400))
    : null;
  const current = scrubDecisionText(ctx.currentMessage.trim().slice(0, MAX_BODY_CHARS));

  const lines = [
    `Site: ${siteLabel}${domainPart}${summaryPart}`,
    'Channel: telegram_public_group',
    `Sender: ${senderLabel}`,
  ];
  if (recent.length > 0) {
    lines.push('Recent messages from sender (last 30m):');
    recent.forEach((msg, idx) => lines.push(`  [${idx + 1}] ${msg}`));
  }
  if (quoted) {
    lines.push(`Quoted parent message: ${quoted}`);
  }
  lines.push(`Current message:\n${current}`);
  return lines.join('\n');
}

export function parseTelegramGroupModerationResponse(params: {
  body: unknown;
  latencyMs: number;
}): TelegramGroupModerationResult {
  const parsed = tgGroupModerationResponseSchema.safeParse(params.body);
  if (!parsed.success) {
    throw new Error('decision_api_invalid_body');
  }
  const a = parsed.data.answers;
  return {
    model: INBOX_DECISION_MODEL,
    rubricVersion: TG_GROUP_MODERATION_RUBRIC_VERSION,
    intent: a.intent.choice,
    intentConfidence: a.intent.confidence,
    moderationRisk: a.moderation_risk.score,
    riskConfidence: a.moderation_risk.confidence,
    isCompetitorOrSpamPitch: a.is_competitor_or_spam_pitch.noul,
    inputTokens: Math.max(0, Math.floor(parsed.data.usage?.total_input_tokens ?? 0)),
    latencyMs: Math.max(0, Math.round(params.latencyMs)),
  };
}

export async function evaluateTelegramGroupModeration(
  ctx: TelegramGroupModerationInputContext,
  opts?: { apiKey?: string | null; fetchImpl?: typeof fetch; timeoutMs?: number },
): Promise<TelegramGroupModerationResult> {
  const apiKey = opts?.apiKey ?? getInboxDecisionApiKey();
  if (!apiKey) {
    throw new Error('decision_api_key_missing');
  }
  const fetchFn = opts?.fetchImpl ?? fetch;
  const timeoutMs = opts?.timeoutMs ?? INBOX_DECISION_TIMEOUT_MS;
  const payload = {
    model: INBOX_DECISION_MODEL,
    input: buildTelegramGroupModerationInput(ctx),
    questions: TG_GROUP_MODERATION_QUESTIONS,
  };

  const startedAt = Date.now();
  const res = await fetchFn(INBOX_DECISION_ENDPOINT, {
    method: 'POST',
    headers: {
      'x-goog-api-key': apiKey,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(timeoutMs),
  });
  const latencyMs = Date.now() - startedAt;

  if (!res.ok) {
    throw new Error(`decision_api_http_${res.status}`);
  }
  const body = (await res.json()) as unknown;

  return parseTelegramGroupModerationResponse({ body, latencyMs });
}

// ── Shared community-group moderation evaluator (Telegram & Discord) ─────────
// Reuses the exact `TG_GROUP_MODERATION_QUESTIONS` rubric schema so both
// Telegram public groups and Discord public/guard-only channels share one
// calibrated closed-set scoring contract.

export type CommunityGroupModerationInputContext = {
  channel?: 'telegram_public_group' | 'discord_public_channel';
  siteName?: string | null;
  siteDomain?: string | null;
  siteOneLiner?: string | null;
  channelName?: string | null;
  threadTitle?: string | null;
  senderHandle?: string | null;
  tgUsername?: string | null;
  recentMessages?: readonly string[];
  quotedExcerpt?: string | null;
  currentMessage: string;
};

export function buildCommunityGroupModerationInput(
  ctx: CommunityGroupModerationInputContext,
): string {
  const siteLabel = scrubDecisionText(
    ctx.siteName?.trim() || ctx.siteDomain?.trim() || 'Unknown site',
  );
  const domainPart = ctx.siteDomain?.trim() ? ` (${ctx.siteDomain.trim()})` : '';
  const summaryPart = ctx.siteOneLiner?.trim()
    ? ` — ${scrubDecisionText(ctx.siteOneLiner.trim())}`
    : '';
  const rawSender = ctx.senderHandle?.trim() || ctx.tgUsername?.trim() || '';
  const senderLabel = rawSender ? `@${rawSender.replace(/^@+/, '')}` : 'unknown';
  const channelLabel = ctx.channel ?? 'telegram_public_group';
  const channelName = ctx.channelName?.trim()
    ? scrubDecisionText(ctx.channelName.trim().slice(0, 120))
    : null;
  const threadTitle = ctx.threadTitle?.trim()
    ? scrubDecisionText(ctx.threadTitle.trim().slice(0, 200))
    : null;
  const recent = (ctx.recentMessages ?? [])
    .map((m) => scrubDecisionText(m.trim().slice(0, 600)))
    .filter(Boolean)
    .slice(-5);
  const quoted = ctx.quotedExcerpt?.trim()
    ? scrubDecisionText(ctx.quotedExcerpt.trim().slice(0, 400))
    : null;
  const current = scrubDecisionText(ctx.currentMessage.trim().slice(0, MAX_BODY_CHARS));

  const lines = [`Site: ${siteLabel}${domainPart}${summaryPart}`, `Channel: ${channelLabel}`];
  if (channelName) {
    lines.push(`Channel name: #${channelName.replace(/^#+/, '')}`);
  }
  if (threadTitle) {
    lines.push(`Thread title: ${threadTitle}`);
  }
  lines.push(`Sender: ${senderLabel}`);
  if (recent.length > 0) {
    lines.push('Recent messages from sender (last 30m):');
    recent.forEach((msg, idx) => lines.push(`  [${idx + 1}] ${msg}`));
  }
  if (quoted) {
    lines.push(`Quoted parent message: ${quoted}`);
  }
  lines.push(`Current message:\n${current}`);
  return lines.join('\n');
}

export async function evaluateCommunityGroupModeration(
  ctx: CommunityGroupModerationInputContext,
  opts?: { apiKey?: string | null; fetchImpl?: typeof fetch; timeoutMs?: number },
): Promise<TelegramGroupModerationResult> {
  const apiKey = opts?.apiKey ?? getInboxDecisionApiKey();
  if (!apiKey) {
    throw new Error('decision_api_key_missing');
  }
  const fetchFn = opts?.fetchImpl ?? fetch;
  const timeoutMs = opts?.timeoutMs ?? INBOX_DECISION_TIMEOUT_MS;
  const payload = {
    model: INBOX_DECISION_MODEL,
    input: buildCommunityGroupModerationInput(ctx),
    questions: TG_GROUP_MODERATION_QUESTIONS,
  };

  const startedAt = Date.now();
  const res = await fetchFn(INBOX_DECISION_ENDPOINT, {
    method: 'POST',
    headers: {
      'x-goog-api-key': apiKey,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(timeoutMs),
  });
  const latencyMs = Date.now() - startedAt;

  if (!res.ok) {
    throw new Error(`decision_api_http_${res.status}`);
  }
  const body = (await res.json()) as unknown;

  return parseTelegramGroupModerationResponse({ body, latencyMs });
}
