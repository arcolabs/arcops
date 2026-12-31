export function buildContentDisposition(
  disposition: 'inline' | 'attachment',
  rawFilename: string,
): string {
  // RFC 6266 / 5987: non-ASCII filenames must use filename*= with percent-encoded UTF-8.
  // Lone UTF-16 surrogates would make encodeURIComponent throw URIError, so replace
  // them with U+FFFD first. filename= fallback is strictly printable ASCII.
  const sanitized = rawFilename.replace(
    /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g,
    '\uFFFD',
  );
  const asciiFallback = sanitized.replace(/[^\x20-\x7E]/g, '_').replace(/["\\]/g, '_');
  const encoded = encodeURIComponent(sanitized).replace(
    /['()*]/g,
    (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`,
  );
  return `${disposition}; filename="${asciiFallback}"; filename*=UTF-8''${encoded}`;
}
