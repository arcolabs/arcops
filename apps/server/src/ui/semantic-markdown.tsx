import { useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';

import './semantic-markdown.css';

type MdastNode = {
  type: string;
  value?: string;
  children?: MdastNode[];
};

const CJK_UNPARSED_BOLD_RE = /\*\*([^*\n]+?)\*\*/g;

function transformCjkBoldInNode(node: MdastNode): void {
  if (!Array.isArray(node.children) || node.type === 'code' || node.type === 'inlineCode') {
    return;
  }
  const nextChildren: MdastNode[] = [];
  for (const child of node.children) {
    if (child.type === 'text' && typeof child.value === 'string' && child.value.includes('**')) {
      let lastIndex = 0;
      let matched = false;
      CJK_UNPARSED_BOLD_RE.lastIndex = 0;
      for (const m of child.value.matchAll(CJK_UNPARSED_BOLD_RE)) {
        const idx = m.index ?? 0;
        const inner = m[1] ?? '';
        if (!inner.trim()) continue;
        matched = true;
        if (idx > lastIndex) {
          nextChildren.push({ type: 'text', value: child.value.slice(lastIndex, idx) });
        }
        nextChildren.push({
          type: 'strong',
          children: [{ type: 'text', value: inner }],
        });
        lastIndex = idx + m[0].length;
      }
      if (matched) {
        if (lastIndex < child.value.length) {
          nextChildren.push({ type: 'text', value: child.value.slice(lastIndex) });
        }
        continue;
      }
    }
    transformCjkBoldInNode(child);
    nextChildren.push(child);
  }
  node.children = nextChildren;
}

function remarkCjkBold() {
  return (tree: MdastNode) => {
    transformCjkBoldInNode(tree);
  };
}

function normalizeSafeImageSrc(src: string | undefined): string | null {
  if (!src) return null;
  const trimmed = src.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith('/') && !trimmed.startsWith('//')) {
    return trimmed;
  }
  if (/^data:image\/(?:png|jpeg|jpg|webp|gif);base64,[A-Za-z0-9+/=]+$/i.test(trimmed)) {
    return trimmed;
  }
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === 'https:') {
      return parsed.toString();
    }
  } catch {
    return null;
  }
  return null;
}

export function PreviewableImage({
  src,
  alt,
  buttonClassName,
  imgClassName,
}: {
  src?: string | undefined;
  alt?: string | undefined;
  buttonClassName?: string | undefined;
  imgClassName?: string | undefined;
}) {
  const [failed, setFailed] = useState(false);
  const [lightboxOpen, setLightboxOpen] = useState(false);
  const safeSrc = normalizeSafeImageSrc(src);

  useEffect(() => {
    if (!lightboxOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setLightboxOpen(false);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [lightboxOpen]);

  if (!safeSrc || failed) {
    return (
      <span className="arcops-semantic-image-omitted">
        {alt ? `[Image: ${alt}]` : '[Image omitted]'}
      </span>
    );
  }

  return (
    <>
      <button
        type="button"
        onClick={() => setLightboxOpen(true)}
        aria-label={alt ? `Preview image: ${alt}` : 'Preview image'}
        className={buttonClassName ?? 'arcops-semantic-image-link'}
      >
        <img
          src={safeSrc}
          alt={alt ?? ''}
          loading="lazy"
          referrerPolicy="no-referrer"
          className={imgClassName ?? 'arcops-semantic-image'}
          onError={() => setFailed(true)}
        />
      </button>

      {lightboxOpen &&
        typeof document !== 'undefined' &&
        createPortal(
          <div
            className="arcops-image-lightbox-backdrop"
            role="dialog"
            aria-modal="true"
            aria-label={alt || 'Image preview'}
            onClick={() => setLightboxOpen(false)}
          >
            <div className="arcops-image-lightbox-topbar" onClick={(e) => e.stopPropagation()}>
              <a
                href={safeSrc}
                target="_blank"
                rel="noreferrer noopener"
                className="arcops-image-lightbox-action"
              >
                Open original
              </a>
              <button
                type="button"
                className="arcops-image-lightbox-close"
                aria-label="Close image preview"
                onClick={() => setLightboxOpen(false)}
              >
                ×
              </button>
            </div>
            <div className="arcops-image-lightbox-stage" onClick={(e) => e.stopPropagation()}>
              <img
                src={safeSrc}
                alt={alt ?? ''}
                referrerPolicy="no-referrer"
                className="arcops-image-lightbox-img"
              />
              {alt && <p className="arcops-image-lightbox-caption">{alt}</p>}
            </div>
          </div>,
          document.body,
        )}
    </>
  );
}

// The single renderer for Employee-authored meaningful updates (Work activity,
// Overview "Latest update", Agent thread entries). One projection rule: these
// surfaces must never show raw markdown source again.
export function SemanticMarkdown({ content }: { content: string }) {
  return (
    <div className="arcops-semantic-markdown">
      <ReactMarkdown
        remarkPlugins={[remarkGfm, remarkCjkBold]}
        components={{
          a: ({ href, children }) => (
            <a href={href} target="_blank" rel="noreferrer">
              {children}
            </a>
          ),
          table: ({ children }) => (
            <div className="arcops-semantic-table-card">
              <table>{children}</table>
            </div>
          ),
          img: ({ src, alt }) => <PreviewableImage src={src} alt={alt} />,
        }}
      >
        {content}
      </ReactMarkdown>
    </div>
  );
}
