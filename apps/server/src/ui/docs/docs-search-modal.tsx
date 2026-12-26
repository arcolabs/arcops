import {
  FileTextIcon,
  HashIcon,
  MagnifyingGlassIcon,
  TerminalWindowIcon,
  WrenchIcon,
  XIcon,
} from '@phosphor-icons/react';
import { useNavigate } from '@tanstack/react-router';
import { useEffect, useMemo, useRef, useState } from 'react';

import { DOCS_SEARCH_INDEX, type DocsSearchEntry } from '@/lib/docs';

function scoreEntry(query: string, entry: DocsSearchEntry): number {
  const q = query.trim().toLowerCase();
  if (!q) {
    return entry.kind === 'page' ? 10 : 0;
  }
  const terms = q.split(/\s+/).filter(Boolean);
  const title = entry.title.toLowerCase();
  const haystack = `${title} ${entry.subtitle.toLowerCase()} ${entry.keywords.toLowerCase()}`;
  if (!terms.every((term) => haystack.includes(term))) {
    return 0;
  }

  let score = 1;
  if (title === q) score += 60;
  else if (title.startsWith(q)) score += 35;
  else if (title.includes(q)) score += 20;

  if (entry.kind === 'page') score += 8;
  else if (entry.kind === 'tool' || entry.kind === 'command') score += 6;
  return score;
}

const GROUP_META: ReadonlyArray<{
  kind: DocsSearchEntry['kind'];
  label: string;
}> = [
  { kind: 'page', label: 'Pages' },
  { kind: 'tool', label: 'MCP & Managed Tools' },
  { kind: 'command', label: 'CLI Commands' },
  { kind: 'section', label: 'Sections' },
];

export function DocsSearchModal({ open, onClose }: { open: boolean; onClose: () => void }) {
  const navigate = useNavigate();
  const [query, setQuery] = useState('');
  const [selectedIndex, setSelectedIndex] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);

  const results = useMemo(() => {
    const q = query.trim();
    const scored = DOCS_SEARCH_INDEX.map((entry) => ({
      entry,
      score: scoreEntry(q, entry),
    }))
      .filter((item) => item.score > 0)
      .sort((a, b) => b.score - a.score);

    const limit = q ? 20 : 8;
    return scored.slice(0, limit).map((item) => item.entry);
  }, [query]);

  useEffect(() => {
    if (!open) return;
    setQuery('');
    setSelectedIndex(0);
    const timer = window.setTimeout(() => inputRef.current?.focus(), 10);
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    return () => {
      window.clearTimeout(timer);
      document.body.style.overflow = prevOverflow;
    };
  }, [open]);

  useEffect(() => {
    setSelectedIndex(0);
  }, [query]);

  if (!open) return null;

  const selectEntry = (entry: DocsSearchEntry | undefined) => {
    if (!entry) return;
    onClose();
    void navigate({
      to: entry.to as '/docs',
      ...(entry.hash ? { hash: entry.hash } : {}),
    });
  };

  const handleKeyDown = (event: React.KeyboardEvent) => {
    if (event.key === 'Escape') {
      event.preventDefault();
      onClose();
    } else if (event.key === 'ArrowDown') {
      event.preventDefault();
      setSelectedIndex((prev) => (results.length === 0 ? 0 : (prev + 1) % results.length));
    } else if (event.key === 'ArrowUp') {
      event.preventDefault();
      setSelectedIndex((prev) =>
        results.length === 0 ? 0 : (prev - 1 + results.length) % results.length,
      );
    } else if (event.key === 'Enter') {
      event.preventDefault();
      selectEntry(results[selectedIndex]);
    }
  };

  const renderIcon = (kind: DocsSearchEntry['kind']) => {
    switch (kind) {
      case 'tool':
        return <WrenchIcon size={15} className="docs-search-item-icon" aria-hidden="true" />;
      case 'command':
        return (
          <TerminalWindowIcon size={15} className="docs-search-item-icon" aria-hidden="true" />
        );
      case 'section':
        return <HashIcon size={15} className="docs-search-item-icon" aria-hidden="true" />;
      default:
        return <FileTextIcon size={15} className="docs-search-item-icon" aria-hidden="true" />;
    }
  };

  return (
    <div
      className="docs-search-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label="Search documentation"
      onKeyDown={handleKeyDown}
    >
      <button
        type="button"
        aria-label="Close search"
        className="docs-search-scrim"
        onClick={onClose}
      />

      <div className="docs-search-dialog">
        <div className="docs-search-input-row">
          <MagnifyingGlassIcon size={16} className="docs-search-input-icon" aria-hidden="true" />
          <input
            ref={inputRef}
            type="text"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder="Search guides, CLI commands, or MCP tools..."
            className="docs-search-input"
          />
          {query && (
            <button
              type="button"
              onClick={() => setQuery('')}
              aria-label="Clear search"
              className="docs-search-clear"
            >
              <XIcon size={14} aria-hidden="true" />
            </button>
          )}
          <kbd className="docs-kbd">ESC</kbd>
        </div>

        <div className="docs-search-results">
          {results.length === 0 ? (
            <div className="docs-search-empty">No docs matched &ldquo;{query}&rdquo;.</div>
          ) : (
            <div className="docs-search-groups">
              {GROUP_META.map((group) => {
                const groupItems = results.filter((item) => item.kind === group.kind);
                if (groupItems.length === 0) return null;
                return (
                  <div key={group.kind}>
                    <p className="docs-search-group-label">{group.label}</p>
                    <ul className="docs-search-list">
                      {groupItems.map((item) => {
                        const flatIndex = results.indexOf(item);
                        const isSelected = flatIndex === selectedIndex;
                        const isMono = item.kind === 'tool' || item.kind === 'command';
                        return (
                          <li key={item.id}>
                            <button
                              type="button"
                              onMouseEnter={() => setSelectedIndex(flatIndex)}
                              onClick={() => selectEntry(item)}
                              className={`docs-search-item${isSelected ? ' is-selected' : ''}`}
                            >
                              {renderIcon(item.kind)}
                              <div className="docs-search-item-copy">
                                <div
                                  className={`docs-search-item-title${isMono ? ' docs-search-item-title-mono' : ''}`}
                                >
                                  {item.title}
                                </div>
                                <div className="docs-search-item-sub">{item.subtitle}</div>
                              </div>
                            </button>
                          </li>
                        );
                      })}
                    </ul>
                  </div>
                );
              })}
            </div>
          )}
        </div>

        <div className="docs-search-footer">
          <div className="docs-search-hints">
            <span>↑↓ navigate</span>
            <span>↵ open</span>
            <span>esc close</span>
          </div>
          <span>{results.length} results</span>
        </div>
      </div>
    </div>
  );
}
