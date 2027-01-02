import DOMPurify from 'dompurify';
import { useEffect, useRef, useState } from 'react';

const HEIGHT_EVENT = 'arcops-email-height';
const MAX_EMAIL_FRAME_HEIGHT = 12_000;

export const EMAIL_HTML_FRAME_SANDBOX = 'allow-scripts allow-popups allow-popups-to-escape-sandbox';

function sanitizeCssBlock(css: string): string {
  // Drop any HTML-breakout attempt (`</style`, `<script`, `<!--`) outright so
  // foreign-content `<style>` payloads cannot inject tags or trailing markup.
  const withoutBreakout = css.replace(/<\/?\s*(?:style|script)\b[\s\S]*$/gi, '');
  return withoutBreakout
    .replace(/<!--|-->/g, '')
    .replace(/[<>]/g, '')
    .replace(/@import\b[^;]*;?/gi, '')
    .replace(/expression\s*\([^)]*\)/gi, '')
    .replace(/url\s*\(\s*['"]?\s*javascript:[^)]*\)/gi, '');
}

function sanitizeBodyStyle(style: string): string {
  return sanitizeCssBlock(style).replace(/["']/g, '').trim();
}

function sanitizeBodyClass(cls: string): string {
  return cls
    .split(/\s+/)
    .filter((token) => /^[a-zA-Z0-9_-]+$/.test(token))
    .join(' ');
}

function generateFrameScriptNonce(): string {
  const bytes = new Uint8Array(16);
  if (typeof globalThis.crypto?.getRandomValues === 'function') {
    globalThis.crypto.getRandomValues(bytes);
  } else {
    for (let i = 0; i < bytes.length; i += 1) {
      bytes[i] = Math.floor(Math.random() * 256);
    }
  }
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

const HTML_NAMESPACE = 'http://www.w3.org/1999/xhtml';

function prepareEmailHtml(
  html: string,
  { allowRemoteImages }: { allowRemoteImages: boolean },
): {
  headStyles: string;
  bodyStyle: string;
  bodyClass: string;
  html: string;
  blockedImages: number;
} {
  const parser = new DOMParser();
  const doc = parser.parseFromString(html, 'text/html');

  const styleBlocks: string[] = [];
  doc.querySelectorAll('style').forEach((styleEl) => {
    // Only extract native HTML <style> elements; ignore foreign-content
    // <svg>/<math> <style> nodes where character references decode to literal tags.
    if (styleEl.namespaceURI === HTML_NAMESPACE) {
      const css = sanitizeCssBlock(styleEl.textContent || '');
      if (css.trim()) styleBlocks.push(css);
    }
    styleEl.remove();
  });

  const bodyStyle = sanitizeBodyStyle(doc.body?.getAttribute('style') || '');
  const bodyClass = sanitizeBodyClass(doc.body?.getAttribute('class') || '');

  let blockedImages = 0;
  doc.querySelectorAll('img').forEach((image) => {
    const src = image.getAttribute('src')?.trim() ?? '';
    if (src.startsWith('data:') || src.startsWith('/api/')) return;
    if (allowRemoteImages && (src.startsWith('https:') || src.startsWith('http:'))) return;
    blockedImages++;
    image.removeAttribute('src');
    image.setAttribute('data-remote-image-blocked', 'true');
    image.setAttribute('alt', image.getAttribute('alt') || 'Remote image blocked');
  });

  doc.querySelectorAll('a[href]').forEach((link) => {
    const href = link.getAttribute('href')?.trim() ?? '';
    if (!href.startsWith('https:') && !href.startsWith('http:') && !href.startsWith('mailto:')) {
      link.removeAttribute('href');
      return;
    }
    link.setAttribute('target', '_blank');
    link.setAttribute('rel', 'noopener noreferrer');
    if (!link.getAttribute('title')) link.setAttribute('title', href);
  });

  return {
    headStyles: styleBlocks.join('\n'),
    bodyStyle,
    bodyClass,
    html: doc.body ? doc.body.innerHTML : html,
    blockedImages,
  };
}

export type EmailFrameMetrics = {
  height: number;
  isOverflowing: boolean;
  hasHorizontalOverflow: boolean;
};

export function resolveEmailFrameMetrics(data: {
  height: number;
  horizontalOverflow?: boolean;
}): EmailFrameMetrics {
  const measuredHeight = Math.max(Math.ceil(data.height), 48);
  return {
    height: Math.min(measuredHeight, MAX_EMAIL_FRAME_HEIGHT),
    isOverflowing: measuredHeight > MAX_EMAIL_FRAME_HEIGHT,
    hasHorizontalOverflow: data.horizontalOverflow === true,
  };
}

export function buildEmailFrameSrcdoc({
  sanitized,
  headStyles,
  bodyClass,
  bodyStyle,
  appOrigin,
  allowRemoteImages,
}: {
  sanitized: string;
  headStyles: string;
  bodyClass: string;
  bodyStyle: string;
  appOrigin: string;
  allowRemoteImages: boolean;
}): string {
  const safeHeadStyles = sanitizeCssBlock(headStyles);
  const safeBodyStyle = sanitizeBodyStyle(bodyStyle);
  const safeBodyClass = sanitizeBodyClass(bodyClass);
  const scriptNonce = generateFrameScriptNonce();
  return `<!doctype html>
<html>
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data: ${appOrigin}${allowRemoteImages ? ' https: http:' : ''}; style-src 'unsafe-inline'; font-src https: data:; script-src 'nonce-${scriptNonce}';">
  <style>
    html, body { margin: 0; padding: 0; background: transparent; color: #1f2328; }
    body {
      font: 14px/1.62 Inter, ui-sans-serif, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
      overflow-wrap: anywhere;
      -webkit-font-smoothing: antialiased;
    }
    #arcops-email-root { display: flow-root; width: 100%; }
    img { max-width: 100%; height: auto; }
    img[data-remote-image-blocked] {
      display: inline-block;
      min-width: 132px;
      min-height: 28px;
      padding: 5px 8px;
      border: 1px solid #e6e5e2;
      color: #77736e;
      background: #f7f6f4;
      font-size: 11px;
    }
    blockquote { margin-left: 0; padding-left: 14px; border-left: 2px solid #deddd9; color: #696d6b; }
    pre {
      max-width: 100%;
      box-sizing: border-box;
      white-space: pre-wrap;
      overflow-wrap: anywhere;
      overflow-x: auto;
      padding: 12px;
      border-radius: 8px;
      background: #f5f4f2;
    }
    pre code {
      white-space: inherit;
    }
  </style>
  ${safeHeadStyles ? `<style>${safeHeadStyles}</style>` : ''}
</head>
<body${safeBodyClass ? ` class="${safeBodyClass}"` : ''}${safeBodyStyle ? ` style="${safeBodyStyle}"` : ''}>
  <div id="arcops-email-root">${sanitized}</div>
  <script nonce="${scriptNonce}">
    let reportFrame = 0;
    let lastHeight = -1;
    let lastHorizontalOverflow = null;
    const content = document.getElementById('arcops-email-root') || document.body;
    const report = () => {
      cancelAnimationFrame(reportFrame);
      reportFrame = requestAnimationFrame(() => {
        const root = document.documentElement;
        const body = document.body;
        const bodyStyle = window.getComputedStyle(body);
        const contentRect = content.getBoundingClientRect();
        const contentTop = Math.max(0, contentRect.top + (window.scrollY || 0));
        const contentHeight = Math.max(content.scrollHeight, contentRect.height);
        const bottomChrome =
          (parseFloat(bodyStyle.paddingBottom) || 0) +
          (parseFloat(bodyStyle.borderBottomWidth) || 0) +
          (parseFloat(bodyStyle.marginBottom) || 0);
        const scrollWidth = Math.ceil(
          Math.max(root.scrollWidth, body.scrollWidth, content.scrollWidth)
        );
        const clientWidth = Math.ceil(root.clientWidth || window.innerWidth || 0);
        const horizontalOverflow = clientWidth > 0 && scrollWidth > clientWidth + 1;
        const scrollbarHeight = horizontalOverflow
          ? Math.max(0, window.innerHeight - root.clientHeight)
          : 0;
        const height = Math.ceil(contentTop + contentHeight + bottomChrome + scrollbarHeight);
        if (height === lastHeight && horizontalOverflow === lastHorizontalOverflow) return;
        lastHeight = height;
        lastHorizontalOverflow = horizontalOverflow;
        parent.postMessage({ type: '${HEIGHT_EVENT}', height, horizontalOverflow }, '*');
      });
    };
    const resizeObserver = new ResizeObserver(report);
    resizeObserver.observe(content);
    resizeObserver.observe(document.body);
    new MutationObserver(report).observe(content, {
      childList: true,
      subtree: true,
      attributes: true
    });
    document.querySelectorAll('img').forEach((image) => {
      image.addEventListener('load', report);
      image.addEventListener('error', report);
    });
    window.addEventListener('load', report);
    window.addEventListener('resize', report);
    document.fonts?.ready.then(report);
    report();
    setTimeout(report, 80);
    setTimeout(report, 320);
  <\/script>
</body>
</html>`;
}

export function EmailHtmlFrame({ html }: { html: string }) {
  const iframeRef = useRef<HTMLIFrameElement>(null);
  const [height, setHeight] = useState(160);
  const [allowRemoteImages, setAllowRemoteImages] = useState(true);
  const [blockedImages, setBlockedImages] = useState(0);
  const [isOverflowing, setIsOverflowing] = useState(false);
  const [hasHorizontalOverflow, setHasHorizontalOverflow] = useState(false);

  useEffect(() => {
    setAllowRemoteImages(true);
    setHeight(160);
    setIsOverflowing(false);
    setHasHorizontalOverflow(false);
  }, [html]);

  useEffect(() => {
    const receiveHeight = (event: MessageEvent) => {
      if (event.source !== iframeRef.current?.contentWindow) return;
      if (event.data?.type !== HEIGHT_EVENT || typeof event.data.height !== 'number') return;
      const metrics = resolveEmailFrameMetrics(event.data);
      setHasHorizontalOverflow(metrics.hasHorizontalOverflow);
      setHeight(metrics.height);
      setIsOverflowing(metrics.isOverflowing);
    };
    window.addEventListener('message', receiveHeight);
    return () => window.removeEventListener('message', receiveHeight);
  }, []);

  useEffect(() => {
    const iframe = iframeRef.current;
    if (!iframe) return;
    const appOrigin = window.location.origin;
    const prepared = prepareEmailHtml(html, { allowRemoteImages });
    setBlockedImages(prepared.blockedImages);
    const sanitized = DOMPurify.sanitize(prepared.html, {
      USE_PROFILES: { html: true },
      ADD_ATTR: [
        'target',
        'rel',
        'align',
        'valign',
        'bgcolor',
        'cellpadding',
        'cellspacing',
        'width',
        'height',
        'style',
      ],
      FORBID_TAGS: ['script', 'form', 'input', 'button', 'textarea', 'select'],
    });
    iframe.srcdoc = buildEmailFrameSrcdoc({
      sanitized,
      headStyles: prepared.headStyles,
      bodyClass: prepared.bodyClass,
      bodyStyle: prepared.bodyStyle,
      appOrigin,
      allowRemoteImages,
    });
  }, [allowRemoteImages, html]);

  return (
    <>
      {blockedImages > 0 && !allowRemoteImages && (
        <button
          className="email-remote-images"
          type="button"
          onClick={() => setAllowRemoteImages(true)}
        >
          Load {blockedImages} remote {blockedImages === 1 ? 'image' : 'images'}
        </button>
      )}
      <iframe
        ref={iframeRef}
        className="email-html-frame"
        style={{ height }}
        scrolling={isOverflowing || hasHorizontalOverflow ? 'auto' : 'no'}
        sandbox={EMAIL_HTML_FRAME_SANDBOX}
        title="Email content"
      />
    </>
  );
}
