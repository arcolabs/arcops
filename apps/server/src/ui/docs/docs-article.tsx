import {
  ArrowLeftIcon,
  ArrowRightIcon,
  CheckIcon,
  CodeIcon,
  CopyIcon,
} from '@phosphor-icons/react';
import { Link } from '@tanstack/react-router';
import { isValidElement, type ReactNode, useState } from 'react';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';

import { getDocNeighbors, slugifyHeading, type DocsPageEntry } from '@/lib/docs';

import { DocsToc } from './docs-toc';

function extractText(node: ReactNode): string {
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(extractText).join('');
  if (isValidElement<{ children?: ReactNode }>(node)) {
    return extractText(node.props.children);
  }
  return '';
}

function CopyableCodeBlock({ code, language }: { code: string; language?: string }) {
  const [copied, setCopied] = useState(false);

  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(code);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1800);
    } catch {
      // Ignore clipboard failures in restricted contexts.
    }
  };

  return (
    <div className="docs-code-block">
      <div className="docs-code-head">
        <span className="docs-code-lang">{language || 'text'}</span>
        <button type="button" onClick={handleCopy} className="docs-code-copy">
          {copied ? (
            <>
              <CheckIcon size={12} aria-hidden="true" />
              <span>Copied</span>
            </>
          ) : (
            <>
              <CopyIcon size={12} aria-hidden="true" />
              <span>Copy</span>
            </>
          )}
        </button>
      </div>
      <pre className="docs-code-pre">
        <code>{code}</code>
      </pre>
    </div>
  );
}

export function DocsArticleShell({ page, children }: { page: DocsPageEntry; children: ReactNode }) {
  const [copiedPage, setCopiedPage] = useState(false);
  const { prev, next } = getDocNeighbors(page.slug);

  const handleCopyPage = async () => {
    try {
      await navigator.clipboard.writeText(page.markdown.trim());
      setCopiedPage(true);
      window.setTimeout(() => setCopiedPage(false), 1800);
    } catch {
      // Ignore clipboard failures in restricted contexts.
    }
  };

  return (
    <main className="docs-main">
      <div className="docs-article-column">
        <header className="docs-article-header">
          <div className="docs-article-meta-row">
            <h1 className="docs-article-title">{page.title}</h1>
            <div className="docs-article-actions">
              <button type="button" onClick={handleCopyPage} className="docs-action-btn">
                {copiedPage ? (
                  <>
                    <CheckIcon size={13} aria-hidden="true" />
                    <span>Copied</span>
                  </>
                ) : (
                  <>
                    <CopyIcon size={13} aria-hidden="true" />
                    <span>Copy page</span>
                  </>
                )}
              </button>
              <a href={page.mdPath} className="docs-action-btn">
                <CodeIcon size={13} aria-hidden="true" />
                <span>View .md</span>
              </a>
            </div>
          </div>

          <p className="docs-article-lead">{page.description}</p>
        </header>

        <article className="docs-prose">{children}</article>

        {(prev || next) && (
          <nav className="docs-pager" aria-label="Documentation pagination">
            {prev ? (
              <Link to={prev.path as '/docs'} className="docs-pager-card">
                <span className="docs-pager-label">
                  <ArrowLeftIcon size={12} aria-hidden="true" />
                  <span>Previous</span>
                </span>
                <span className="docs-pager-title">{prev.navLabel}</span>
              </Link>
            ) : (
              <div className="docs-pager-spacer" aria-hidden="true" />
            )}

            {next && (
              <Link to={next.path as '/docs'} className="docs-pager-card docs-pager-card-next">
                <span className="docs-pager-label">
                  <span>Next</span>
                  <ArrowRightIcon size={12} aria-hidden="true" />
                </span>
                <span className="docs-pager-title">{next.navLabel}</span>
              </Link>
            )}
          </nav>
        )}
      </div>

      <DocsToc headings={page.headings} />
    </main>
  );
}

export function DocsArticle({ page }: { page: DocsPageEntry }) {
  const seenIds = new Map<string, number>();

  const nextHeadingId = (text: string) => {
    const base = slugifyHeading(text);
    const count = seenIds.get(base) ?? 0;
    seenIds.set(base, count + 1);
    return count === 0 ? base : `${base}-${count + 1}`;
  };

  return (
    <DocsArticleShell page={page}>
      <ReactMarkdown
        remarkPlugins={[remarkGfm]}
        components={{
          h2: ({ children }) => {
            const text = extractText(children);
            const id = nextHeadingId(text);
            return (
              <h2 id={id}>
                {children}
                <a href={`#${id}`} className="docs-heading-anchor" aria-label={`Link to ${text}`}>
                  #
                </a>
              </h2>
            );
          },
          h3: ({ children }) => {
            const text = extractText(children);
            const id = nextHeadingId(text);
            return (
              <h3 id={id}>
                {children}
                <a href={`#${id}`} className="docs-heading-anchor" aria-label={`Link to ${text}`}>
                  #
                </a>
              </h3>
            );
          },
          pre: ({ children }) => {
            const codeChild = isValidElement<{ className?: string; children?: ReactNode }>(children)
              ? children
              : null;
            const className = codeChild?.props.className ?? '';
            const match = /language-([\w-]+)/.exec(className);
            const language = match?.[1];
            const rawCode = extractText(codeChild ? codeChild.props.children : children).replace(
              /\n$/,
              '',
            );
            return <CopyableCodeBlock code={rawCode} language={language} />;
          },
          table: ({ children }) => (
            <div className="docs-table-wrap">
              <table>{children}</table>
            </div>
          ),
          a: ({ href, children }) => {
            if (!href) return <>{children}</>;
            const isInternalRoute =
              href.startsWith('/') &&
              !href.endsWith('.md') &&
              !href.endsWith('.txt') &&
              !href.startsWith('/api/');
            if (isInternalRoute) {
              const [pathPart, hashPart] = href.split('#');
              return (
                <Link to={(pathPart || '/') as '/docs'} {...(hashPart ? { hash: hashPart } : {})}>
                  {children}
                </Link>
              );
            }
            const isExternal = href.startsWith('http://') || href.startsWith('https://');
            return (
              <a href={href} {...(isExternal ? { target: '_blank', rel: 'noreferrer' } : {})}>
                {children}
              </a>
            );
          },
        }}
      >
        {page.markdown}
      </ReactMarkdown>
    </DocsArticleShell>
  );
}
