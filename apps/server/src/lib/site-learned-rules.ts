import { pageUrlBelongsToDomain } from '@/lib/source-mapping';

const AUTHORITY_WORDS =
  /\b(?:permissions?|budgets?|publish(?:ing|ed)?|deploy(?:ment)?|approvals?|credentials?|secrets?|passwords?|tokens?|api[ -]?keys?|授权|权限|预算|发布|上线|审批|批准|凭证|密钥|密码)\b|授权|权限|预算|发布|上线|审批|批准|凭证|密钥|密码/i;
const URLS =
  /\b(?:https?:\/\/|www\.)[^\s<>"']+|\b[a-z0-9-]+(?:\.[a-z0-9-]+)*\.[a-z]{2,}(?:\/[^\s<>"']*)?/gi;

export function validateLearnedRule(text: string, domain: string): string | null {
  if (!text.trim() || text.length > 300) return 'rule_text_invalid';
  if (AUTHORITY_WORDS.test(text)) return 'rule_authority_forbidden';
  for (const match of text.matchAll(URLS)) {
    const url = match[0].replace(/[.,;:!?)}\]]+$/, '');
    if (!pageUrlBelongsToDomain(/^https?:\/\//i.test(url) ? url : `https://${url}`, domain)) {
      return 'rule_external_url_forbidden';
    }
  }
  return null;
}

export function appendSitePreferences(
  objective: string,
  rules: readonly { text: string }[],
): string {
  if (!rules.length) return objective;
  const heading = '\n\nSite preferences (follow unless they conflict with the task)';
  const available = 4_000 - objective.length - heading.length;
  const lines: string[] = [];
  for (const rule of rules) {
    const line = `\n- ${rule.text}`;
    if (lines.join('').length + line.length > available) break;
    lines.push(line);
  }
  return lines.length ? `${objective}${heading}${lines.join('')}` : objective;
}
