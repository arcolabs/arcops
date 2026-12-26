// Pure parser for the Mika draft envelope. Kept out of inbox.ts so callers
// and tests can use it without loading the database client.
export function formatMikaDraftEnvelope(investigationSummary: string, bodyText: string): string {
  const safeSummary = investigationSummary
    .replace(/-->/g, '—>')
    .replace(/[\r\n]+/g, ' ')
    .trim();
  return `<!-- mika-investigation: ${safeSummary} -->\n${bodyText.trim()}`;
}

export function parseMikaDraftBody(rawText: string): {
  investigationSummary: string | null;
  bodyText: string;
} {
  const match = rawText.match(/^<!--\s*mika-investigation:\s*([\s\S]*?)\s*-->\s*\n?/i);
  if (match) {
    return {
      investigationSummary: match[1]!.trim() || null,
      bodyText: rawText.slice(match[0].length).trim(),
    };
  }
  return {
    investigationSummary: null,
    bodyText: rawText,
  };
}
