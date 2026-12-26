import { useEffect, useRef } from 'react';
import * as echarts from 'echarts/core';
import {
  BarChart,
  FunnelChart,
  HeatmapChart,
  LineChart,
  MapChart,
  PictorialBarChart,
  PieChart,
  SankeyChart,
} from 'echarts/charts';
import {
  DataZoomComponent,
  GridComponent,
  LegendComponent,
  TooltipComponent,
  VisualMapComponent,
} from 'echarts/components';
import { CanvasRenderer } from 'echarts/renderers';
import type { EChartsCoreOption } from 'echarts/core';

echarts.use([
  BarChart,
  FunnelChart,
  HeatmapChart,
  LineChart,
  MapChart,
  PictorialBarChart,
  PieChart,
  SankeyChart,
  DataZoomComponent,
  GridComponent,
  LegendComponent,
  TooltipComponent,
  VisualMapComponent,
  CanvasRenderer,
]);

export type ArcopsEChartOption = EChartsCoreOption;
export type ArcopsEChartEventHandler = (params: Record<string, unknown>) => void;

export { echarts };

/**
 * Fallbacks mirror the tokens in app.css; they are used during SSR and before
 * the first client-side style resolution. ECharts renders to canvas and cannot
 * resolve `var(--token)` itself, so the wrapper rewrites those strings with
 * computed values just before `setOption`.
 *
 * This is a copy, so it drifts. Measured on 2026-09-15 by reading each token's
 * pixel back through a canvas: eight of these twenty entries no longer matched
 * the token they mirror — three still carried the warm greys the palette had
 * already converged away (`--text-2` at #55524e, `--border-soft` at #ebe8e3,
 * `--border-strong` at #c9c5bf), two drew Kumo's orange #f6821f where the brand
 * is #ff4c00 (`--chart-cat-1`, and `--chart-series-primary`, which is a mix of
 * the brand), and `--muted` outlived its own retirement. A stale entry is not
 * loud: it draws a slightly wrong color during SSR and on the first frame, then
 * the runtime rewrite replaces it. To re-derive a value, resolve the token in a
 * browser and read the pixel (`canvas.getContext('2d').getImageData`), because
 * computed style keeps the oklch/oklab serialization rather than converting it.
 * A test fails if a key here stops existing in the stylesheet; nothing can fail
 * on a stale value, so re-measure when a mirrored token changes.
 */
export const TOKEN_FALLBACKS: Record<string, string> = {
  '--text': '#171717',
  '--text-2': '#737373',
  '--surface': '#ffffff',
  '--border-soft': '#eceef1',
  '--border-strong': '#c6c8cb',
  '--err': '#c43636',
  '--chart-series-primary': '#e45f38',
  '--chart-series-secondary': '#deafa1',
  '--chart-hover-line': 'rgba(23, 23, 23, 0.22)',
  '--chart-cat-1': '#ff4c00',
  '--chart-cat-2': '#fbad41',
  '--chart-cat-3': '#9c4a08',
  '--chart-cat-4': '#3d7a72',
  '--chart-cat-5': '#8a6a8a',
  '--chart-cat-6': '#6e6a63',
  '--chart-cat-7': '#c25e4a',
  '--chart-cat-8': '#7a8450',
  '--chart-cat-9': '#4a6fa5',
  '--chart-cat-10': '#b58a3c',
};

const CSS_VAR_PATTERN = /^var\((--[\w-]+)\)$/;

/**
 * Tokens are authored in whichever CSS color form reads best — `color-mix()`
 * derives a series color from the brand, `oklch()` describes a surface — but
 * ECharts hands colors to canvas and computes derived states from them itself.
 * zrender's parser only understands hex/rgb/hsl: `parse('color-mix(…)')` and
 * `parse('oklab(…)')` both return undefined. A `color-mix()` token therefore
 * renders correctly at rest (canvas resolves it natively) and then loses the
 * series the moment a derived state needs a real color: zrender's `lift` for the
 * hover/emphasis state returned undefined, so hovering a trend bar erased it
 * (measured 2026-09-12 on the Monitor audience trend). Rasterize once here —
 * canvas is the only parser that shares CSS's own color support — so ECharts
 * always receives sRGB.
 */
function concreteColor(value: string, fallback: string): string {
  if (!value || typeof document === 'undefined') return fallback;
  try {
    const canvas = document.createElement('canvas');
    canvas.width = 1;
    canvas.height = 1;
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    if (!ctx) return fallback;
    // An invalid color leaves fillStyle untouched, so a sentinel that survives
    // the assignment means the token itself is unusable.
    ctx.fillStyle = '#010203';
    ctx.fillStyle = value;
    ctx.fillRect(0, 0, 1, 1);
    const [r, g, b, a] = ctx.getImageData(0, 0, 1, 1).data;
    if (r === 1 && g === 2 && b === 3) return fallback;
    if (a === 255) return `#${[r, g, b].map((c) => c.toString(16).padStart(2, '0')).join('')}`;
    return `rgba(${r}, ${g}, ${b}, ${Number((a / 255).toFixed(3))})`;
  } catch {
    return fallback;
  }
}

let resolvedTokens: Record<string, string> | null = null;

function chartTokens(): Record<string, string> {
  if (resolvedTokens) return resolvedTokens;
  const styles = getComputedStyle(document.documentElement);
  resolvedTokens = Object.fromEntries(
    Object.entries(TOKEN_FALLBACKS).map(([token, fallback]) => {
      const value = styles.getPropertyValue(token).trim();
      return [token, concreteColor(value, fallback)];
    }),
  );
  return resolvedTokens;
}

function resolveCssVars<T>(input: T): T {
  if (typeof input === 'string') {
    const match = CSS_VAR_PATTERN.exec(input);
    return (match ? (chartTokens()[match[1]] ?? input) : input) as T;
  }
  if (Array.isArray(input)) {
    return input.map((item) => resolveCssVars(item)) as T;
  }
  if (input && typeof input === 'object') {
    return Object.fromEntries(
      Object.entries(input).map(([key, value]) => [key, resolveCssVars(value)]),
    ) as T;
  }
  return input;
}

const BASE_TEXT_STYLE = {
  fontFamily: 'Geist, "PingFang SC", "Microsoft YaHei", ui-sans-serif, sans-serif',
  fontSize: 11,
};

/** Show the navigator slider only when daily points outgrow the plot width. */
export const TREND_ZOOM_THRESHOLD = 45;

/**
 * The one hover indicator every trend chart uses.
 *
 * ECharts defaults a bar chart's axis trigger to `type: 'shadow'`, which paints a
 * grey band across the whole category. With one point per day that band is a slab
 * the size of the plot, and it is drawn *over* the series: measured on the Monitor
 * trend (2026-09-12), a hovered pageview bar read srgb(228,95,56) unhovered and the
 * band's own grey while hovered, so hovering hid the data it was pointing at. A
 * hairline on the hovered bucket says the same thing and leaves the bars alone.
 */
export function trendAxisPointer(): Record<string, unknown> {
  return {
    type: 'line',
    snap: true,
    lineStyle: { color: 'var(--chart-hover-line)', width: 1 },
  };
}

export function trendDataZoom(pointCount: number): Record<string, unknown>[] | undefined {
  if (pointCount <= TREND_ZOOM_THRESHOLD) return undefined;
  return [
    { type: 'inside', filterMode: 'none' },
    {
      type: 'slider',
      filterMode: 'none',
      height: 18,
      bottom: 2,
      borderColor: 'transparent',
      backgroundColor: 'transparent',
      fillerColor: 'rgba(17, 17, 17, 0.06)',
      handleStyle: { color: 'var(--border-strong)' },
      moveHandleSize: 0,
      emphasis: { handleStyle: { color: 'var(--text-2)' } },
      dataBackground: {
        lineStyle: { color: 'var(--border-soft)' },
        areaStyle: { color: 'var(--border-soft)', opacity: 0.4 },
      },
      selectedDataBackground: {
        lineStyle: { color: 'var(--text-2)' },
        areaStyle: { color: 'var(--border-strong)', opacity: 0.25 },
      },
      textStyle: { color: 'var(--text-2)', fontSize: 10 },
    },
  ];
}

export function ArcopsEChart({
  option,
  ariaLabel,
  className,
  onClick,
}: {
  option: ArcopsEChartOption;
  ariaLabel: string;
  className?: string;
  onClick?: ArcopsEChartEventHandler;
}) {
  const containerRef = useRef<HTMLDivElement>(null);
  const chartRef = useRef<echarts.ECharts | null>(null);

  // Stabilize the option by content signature (same trick as the ag-charts
  // wrapper): views rebuild option objects every render, but setOption with
  // notMerge is only needed when the actual spec changes.
  const signature = JSON.stringify(option, (_key, value) =>
    typeof value === 'function' ? '[function]' : value,
  );
  const stableOption = useRef<{ signature: string; value: ArcopsEChartOption }>({
    signature,
    value: option,
  });
  if (stableOption.current.signature !== signature) {
    stableOption.current = { signature, value: option };
  }

  const onClickRef = useRef(onClick);
  onClickRef.current = onClick;

  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;
    const chart = echarts.init(container, undefined, { renderer: 'canvas' });
    chartRef.current = chart;
    chart.on('click', (params) => onClickRef.current?.(params as Record<string, unknown>));
    const observer = new ResizeObserver(() => chart.resize());
    observer.observe(container);
    return () => {
      observer.disconnect();
      chart.dispose();
      chartRef.current = null;
    };
  }, []);

  useEffect(() => {
    const chart = chartRef.current;
    if (!chart) return;
    const resolved = resolveCssVars(stableOption.current.value);
    // A malformed chart spec must never take down the whole route: log the
    // error and leave the previous (or empty) chart in place.
    try {
      chart.setOption(
        {
          textStyle: BASE_TEXT_STYLE,
          animation: false,
          ...resolved,
          tooltip: {
            // Lets CSS pin the tooltip back to content size; the app-level
            // `.arcops-chart > div` sizing rule must never stretch it.
            className: 'arcops-echart-tooltip',
            ...(resolved.tooltip as Record<string, unknown> | undefined),
          },
        },
        { notMerge: true },
      );
    } catch (error) {
      console.error('[ArcopsEChart] setOption failed', error);
    }
  }, [signature]);

  return (
    <div
      className={`arcops-chart${className ? ` ${className}` : ''}`}
      role="img"
      aria-label={ariaLabel}
    >
      {/* Inner mount node: keeps `.arcops-chart > div` sizing scoped to this
          div so the ECharts tooltip (a child of the mount node) is not
          stretched to full chart size by that CSS rule. */}
      <div ref={containerRef} style={{ width: '100%', height: '100%' }} />
    </div>
  );
}
