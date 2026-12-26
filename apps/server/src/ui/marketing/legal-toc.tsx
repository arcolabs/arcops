import { useEffect, useState } from 'react';

interface TocItem {
  id: string;
  label: string;
}

/**
 * Sticky "on this page" rail for legal pages. Section labels are derived from
 * the rendered h2 headings so the TOC can never drift from the document body.
 * Headings without an id get a stable `section-N` id for deep linking.
 */
export function LegalToc({ title = 'On this page' }: { title?: string }) {
  const [items, setItems] = useState<TocItem[]>([]);

  useEffect(() => {
    const article = document.querySelector<HTMLElement>('.mkt-legal');
    if (!article) return;
    const next = Array.from(article.querySelectorAll<HTMLElement>('h2')).map((h2, i) => {
      if (!h2.id) h2.id = `section-${i + 1}`;
      return { id: h2.id, label: h2.textContent?.trim() ?? '' };
    });
    setItems(next);
  }, []);

  return (
    <nav className="mkt-legal-nav" aria-label={title}>
      <p className="mkt-legal-nav-title">{title}</p>
      <ul>
        {items.map((it) => (
          <li key={it.id}>
            <a href={`#${it.id}`}>{it.label}</a>
          </li>
        ))}
      </ul>
    </nav>
  );
}
