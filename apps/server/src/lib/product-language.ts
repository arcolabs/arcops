export function presentCurrentProductLanguage(value: string | null): string | null {
  if (value == null) return null;
  return value
    .replace(/\bwork card\b/gi, 'Work')
    .replace(/\bemployee thread\b/gi, 'Conversation')
    .replace(/\bOrganic Growth\b/g, 'organic search');
}
