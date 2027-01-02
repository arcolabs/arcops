import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'bun:test';

import {
  buildEmailFrameSrcdoc,
  resolveEmailFrameMetrics,
  type EmailFrameMetrics,
} from '@/ui/email-html-frame';

const SERVER_ROOT = resolve(import.meta.dir, '../..');
const inboxCss = readFileSync(resolve(SERVER_ROOT, 'src/ui/site-dashboard/inbox-view.css'), 'utf8');

function runEmailFrameScript({
  initialViewportHeight,
  viewportWidth,
  contentHeight,
  contentWidth,
  bodyPadTop = 0,
  bodyPadBottom = 0,
  bodyMarginTop = 0,
  bodyMarginBottom = 0,
  bodyBorderBottom = 0,
  scrollbarPx,
}: {
  initialViewportHeight: number;
  viewportWidth: number;
  contentHeight: number;
  contentWidth: number;
  bodyPadTop?: number;
  bodyPadBottom?: number;
  bodyMarginTop?: number;
  bodyMarginBottom?: number;
  bodyBorderBottom?: number;
  scrollbarPx: number;
}): {
  metrics: EmailFrameMetrics;
  postCount: number;
  heightHistory: number[];
} {
  const srcdoc = buildEmailFrameSrcdoc({
    sanitized: '<p>Hello</p>',
    headStyles: '',
    bodyClass: '',
    bodyStyle: '',
    appOrigin: 'https://arcops.cc',
    allowRemoteImages: true,
  });
  const match = srcdoc.match(/<script(?:\s+nonce="[^"]+")?>([\s\S]*?)<\/script>/);
  if (!match) throw new Error('Expected inline measurement script in srcdoc');
  const script = match[1];

  let viewportHeight = initialViewportHeight;
  let scrollingAuto = false;
  let postCount = 0;
  const heightHistory: number[] = [];
  let metrics: EmailFrameMetrics = {
    height: initialViewportHeight,
    isOverflowing: false,
    hasHorizontalOverflow: false,
  };
  const windowListeners = new Map<string, Array<() => void>>();

  const horizontalOverflowActive = () => contentWidth > viewportWidth + 1;

  const root = {
    get scrollHeight() {
      // Real browser behavior: root.scrollHeight is at least the viewport height.
      return Math.max(
        viewportHeight,
        bodyMarginTop +
          bodyPadTop +
          contentHeight +
          bodyPadBottom +
          bodyBorderBottom +
          bodyMarginBottom,
      );
    },
    get scrollWidth() {
      return Math.max(viewportWidth, contentWidth);
    },
    get clientWidth() {
      return viewportWidth;
    },
    get clientHeight() {
      return viewportHeight - (scrollingAuto && horizontalOverflowActive() ? scrollbarPx : 0);
    },
  };
  const body = {
    get scrollWidth() {
      return Math.max(viewportWidth, contentWidth);
    },
  };
  const content = {
    get scrollHeight() {
      return contentHeight;
    },
    get scrollWidth() {
      return contentWidth;
    },
    getBoundingClientRect() {
      return { top: bodyMarginTop + bodyPadTop, height: contentHeight };
    },
  };

  const mockDocument = {
    documentElement: root,
    body,
    fonts: null,
    getElementById(id: string) {
      return id === 'arcops-email-root' ? content : null;
    },
    querySelectorAll() {
      return [];
    },
  };

  const triggerEvent = (name: string) => {
    for (const cb of windowListeners.get(name) ?? []) cb();
  };

  const mockWindow = {
    get innerWidth() {
      return viewportWidth;
    },
    get innerHeight() {
      return viewportHeight;
    },
    scrollY: 0,
    getComputedStyle() {
      return {
        paddingTop: `${bodyPadTop}px`,
        paddingBottom: `${bodyPadBottom}px`,
        marginTop: `${bodyMarginTop}px`,
        marginBottom: `${bodyMarginBottom}px`,
        borderBottomWidth: `${bodyBorderBottom}px`,
      };
    },
    addEventListener(name: string, cb: () => void) {
      const list = windowListeners.get(name) ?? [];
      list.push(cb);
      windowListeners.set(name, list);
    },
  };

  const mockParent = {
    postMessage(data: { height: number; horizontalOverflow?: boolean }) {
      postCount++;
      if (postCount > 20) {
        throw new Error(`Runaway postMessage feedback loop detected: ${heightHistory.join(', ')}`);
      }
      metrics = resolveEmailFrameMetrics(data);
      heightHistory.push(metrics.height);
      const prevHeight = viewportHeight;
      const prevScrollingAuto = scrollingAuto;
      viewportHeight = metrics.height;
      scrollingAuto = metrics.isOverflowing || metrics.hasHorizontalOverflow;
      if (viewportHeight !== prevHeight || scrollingAuto !== prevScrollingAuto) {
        triggerEvent('resize');
      }
    },
  };

  class MockResizeObserver {
    observe() {}
  }
  class MockMutationObserver {
    observe() {}
  }

  const run = new Function(
    'window',
    'document',
    'parent',
    'ResizeObserver',
    'MutationObserver',
    'requestAnimationFrame',
    'cancelAnimationFrame',
    'setTimeout',
    script,
  );
  run(
    mockWindow,
    mockDocument,
    mockParent,
    MockResizeObserver,
    MockMutationObserver,
    (cb: () => void) => {
      cb();
      return 1;
    },
    () => {},
    () => 0,
  );

  // Force extra resize cycles to prove height remains stable.
  for (let i = 0; i < 10; i++) triggerEvent('resize');

  return { metrics, postCount, heightHistory };
}

describe('EmailHtmlFrame wrapping and srcdoc contract', () => {
  it('wraps preformatted email content instead of clipping lines', () => {
    const srcdoc = buildEmailFrameSrcdoc({
      sanitized: '<pre><code>long line</code></pre>',
      headStyles: '',
      bodyClass: '',
      bodyStyle: '',
      appOrigin: 'https://arcops.cc',
      allowRemoteImages: true,
    });
    expect(srcdoc).toContain('white-space: pre-wrap;');
    expect(srcdoc).toContain('overflow-wrap: anywhere;');
    expect(srcdoc).toContain('box-sizing: border-box;');
    expect(srcdoc).toContain('pre code');
    expect(srcdoc).toContain('white-space: inherit;');
    expect(srcdoc).toContain('<div id="arcops-email-root"><pre><code>long line</code></pre></div>');
  });

  it('converges without feedback loop for wide tables with overlay scrollbars', () => {
    const result = runEmailFrameScript({
      initialViewportHeight: 160,
      viewportWidth: 600,
      contentHeight: 120,
      contentWidth: 900,
      scrollbarPx: 0,
    });
    expect(result.metrics).toEqual({
      height: 120,
      isOverflowing: false,
      hasHorizontalOverflow: true,
    });
    expect(result.postCount).toBe(1);
    expect(result.heightHistory).toEqual([120]);
  });

  it('converges once to include classic scrollbar height without climbing', () => {
    const result = runEmailFrameScript({
      initialViewportHeight: 160,
      viewportWidth: 600,
      contentHeight: 120,
      contentWidth: 900,
      scrollbarPx: 15,
    });
    expect(result.metrics).toEqual({
      height: 135,
      isOverflowing: false,
      hasHorizontalOverflow: true,
    });
    expect(result.postCount).toBe(2);
    expect(result.heightHistory).toEqual([120, 135]);
  });

  it('measures natural height plus body vertical padding when content fits horizontally', () => {
    const result = runEmailFrameScript({
      initialViewportHeight: 160,
      viewportWidth: 600,
      contentHeight: 180,
      contentWidth: 600,
      bodyPadTop: 20,
      bodyPadBottom: 20,
      scrollbarPx: 15,
    });
    expect(result.metrics).toEqual({
      height: 220,
      isOverflowing: false,
      hasHorizontalOverflow: false,
    });
    expect(result.postCount).toBe(1);
  });

  it('includes body top and bottom margins without clipping the bottom of the email', () => {
    const result = runEmailFrameScript({
      initialViewportHeight: 160,
      viewportWidth: 600,
      contentHeight: 200,
      contentWidth: 600,
      bodyMarginTop: 32,
      bodyMarginBottom: 32,
      scrollbarPx: 0,
    });
    expect(result.metrics).toEqual({
      height: 264,
      isOverflowing: false,
      hasHorizontalOverflow: false,
    });
    expect(result.postCount).toBe(1);
  });
});

describe('inbox message body layout contract', () => {
  it('aligns message body full-width with header instead of a narrow centered box', () => {
    const match = inboxCss.match(/\.mika-mail-msg-content\s*\{([^}]*)\}/);
    expect(match).not.toBeNull();
    const block = match![1];
    expect(block).toContain('width: 100%;');
    expect(block).toContain('padding: 0 0 0 50px;');
    expect(block).not.toContain('width: min(42rem, 100%)');
  });
});
