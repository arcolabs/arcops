// Ported from beautifului.dev (MIT, © 2026 Shane Levine) — restyled to this repo's tokens.

import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
  type ReactNode,
} from 'react';
import { createPortal } from 'react-dom';

/* ─────────────────────────────────────────────────────────
 * 1. GLIDE MENU — single hover highlight that glides across
 *    interactive rows (220ms cubic-bezier(0.23,1,0.32,1)).
 * ───────────────────────────────────────────────────────── */

export function BuiGlideMenu({
  children,
  className = '',
  rowSelector = '[data-menu-row]',
  activeIndex,
}: {
  children: ReactNode;
  className?: string;
  rowSelector?: string;
  activeIndex?: number;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const [box, setBox] = useState<{ top: number; height: number } | null>(null);
  const [visible, setVisible] = useState(false);

  useLayoutEffect(() => {
    const container = ref.current;
    if (activeIndex === undefined || activeIndex < 0 || !container) return;
    const rows = container.querySelectorAll<HTMLElement>(rowSelector);
    const target = rows[activeIndex];
    if (!target) return;
    setBox({ top: target.offsetTop, height: target.offsetHeight });
    setVisible(true);
  }, [activeIndex, children, rowSelector]);

  const moveTo = (target: EventTarget | null) => {
    const container = ref.current;
    if (!(target instanceof Element) || !container) return;
    const row = target.closest(rowSelector);
    if (!(row instanceof HTMLElement) || !container.contains(row)) return;
    if ((row as HTMLButtonElement).disabled) return;
    setBox({ top: row.offsetTop, height: row.offsetHeight });
    setVisible(true);
  };

  return (
    <div
      ref={ref}
      onMouseOver={(event) => moveTo(event.target)}
      onMouseLeave={() => {
        if (activeIndex !== undefined && activeIndex >= 0 && ref.current) {
          const rows = ref.current.querySelectorAll<HTMLElement>(rowSelector);
          const target = rows[activeIndex];
          if (target) {
            setBox({ top: target.offsetTop, height: target.offsetHeight });
            setVisible(true);
            return;
          }
        }
        setVisible(false);
      }}
      onFocusCapture={(event) => moveTo(event.target)}
      onBlurCapture={(event) => {
        if (!ref.current?.contains(event.relatedTarget as Node | null)) {
          if (activeIndex === undefined) setVisible(false);
        }
      }}
      className={className ? `arcops-bui-glide-menu ${className}` : 'arcops-bui-glide-menu'}
    >
      <span
        aria-hidden="true"
        className="arcops-bui-glide-highlight"
        style={{
          top: box?.top ?? 0,
          height: box?.height ?? 0,
          opacity: box && visible ? 1 : 0,
        }}
      />
      {children}
    </div>
  );
}

/* ─────────────────────────────────────────────────────────
 * 2. ROLLING DIGITS — odometer step/count counter
 * ───────────────────────────────────────────────────────── */

const ROLL_MS = 380;

export function BuiRollingDigits({ value }: { value: string }) {
  const prevRef = useRef(value);
  const [oldVal, setOldVal] = useState(value);
  const [newVal, setNewVal] = useState(value);
  const [rolling, setRolling] = useState(false);
  const [shifted, setShifted] = useState(false);
  const [dir, setDir] = useState<'up' | 'down'>('up');

  useEffect(() => {
    if (prevRef.current === value) return;
    const from = prevRef.current;
    prevRef.current = value;
    const fromN = Number.parseInt(from, 10);
    const toN = Number.parseInt(value, 10);
    setDir(Number.isFinite(fromN) && Number.isFinite(toN) && toN < fromN ? 'down' : 'up');
    setOldVal(from);
    setNewVal(value);
    setRolling(true);
    setShifted(false);

    let raf2 = 0;
    const raf1 = requestAnimationFrame(() => {
      raf2 = requestAnimationFrame(() => setShifted(true));
    });
    const done = setTimeout(() => {
      setRolling(false);
      setOldVal(value);
      setShifted(false);
    }, ROLL_MS);

    return () => {
      cancelAnimationFrame(raf1);
      cancelAnimationFrame(raf2);
      clearTimeout(done);
    };
  }, [value]);

  const chars = rolling ? newVal : oldVal;

  return (
    <>
      {Array.from({ length: chars.length }, (_, i) => {
        const o = oldVal[i] ?? '';
        const n = chars[i] ?? '';
        if (!rolling || o === n) {
          return <span key={`${i}-${n}`}>{n}</span>;
        }
        const top = dir === 'down' ? n : o;
        const bottom = dir === 'down' ? o : n;
        const restY = dir === 'down' ? '0' : '-1em';
        const startY = dir === 'down' ? '-1em' : '0';
        return (
          <span key={`${i}-${o}-${n}-${dir}`} className="arcops-bui-rolling-char">
            <span
              className="arcops-bui-rolling-track"
              style={{
                transform: `translateY(${shifted ? restY : startY})`,
              }}
            >
              <span>{top}</span>
              <span>{bottom}</span>
            </span>
          </span>
        );
      })}
    </>
  );
}

/* ─────────────────────────────────────────────────────────
 * 3. LOADING STATE — 3×3 pixel-grid wavefront + elapsed timer
 * ───────────────────────────────────────────────────────── */

const CHEVRON_DELAYS = Array.from({ length: 9 }, (_, i) => {
  const r = Math.floor(i / 3);
  const c = i % 3;
  return (c + Math.abs(r - 1)) * 90;
});

export function BuiLoaderGrid({ round = false }: { round?: boolean }) {
  return (
    <span aria-hidden="true" className="arcops-bui-loader-grid">
      {CHEVRON_DELAYS.map((delay, index) => (
        <span
          key={index}
          className="arcops-bui-loader-cell"
          style={{
            borderRadius: round ? '999px' : '1.5px',
            animationDelay: `${delay}ms`,
          }}
        />
      ))}
    </span>
  );
}

function useElapsedSeconds(active: boolean) {
  const [ds, setDs] = useState(0);
  useEffect(() => {
    if (!active) return;
    setDs(0);
    const t = setInterval(() => setDs((d) => d + 1), 100);
    return () => clearInterval(t);
  }, [active]);
  const total = ds / 10;
  if (total < 60) return `${total.toFixed(1)}s`;
  return `${Math.floor(total / 60)}m ${(total % 60).toFixed(1)}s`;
}

export function BuiLoadingState({
  label = 'Thinking it through',
  showElapsed = true,
  round = false,
}: {
  label?: string;
  showElapsed?: boolean;
  round?: boolean;
}) {
  const elapsed = useElapsedSeconds(true);
  return (
    <div role="status" className="arcops-bui-loading-state">
      <BuiLoaderGrid round={round} />
      <span className="arcops-bui-shimmer-label">{label}</span>
      {showElapsed && <span className="arcops-bui-elapsed-mono">{elapsed}</span>}
    </div>
  );
}

/* ─────────────────────────────────────────────────────────
 * 4. ENTITY CHIP & VALUE PILL — inline semantic tokens
 * ───────────────────────────────────────────────────────── */

export function BuiEntityChip({
  name,
  monogram,
  color = 'oklch(24% 0.01 260)',
}: {
  name: string;
  monogram?: ReactNode;
  color?: string;
}) {
  return (
    <span className="arcops-bui-entity-chip">
      <span className="arcops-bui-entity-monogram" style={{ background: color }}>
        {monogram ?? name.charAt(0).toUpperCase()}
      </span>
      <span className="arcops-bui-entity-name">{name}</span>
    </span>
  );
}

export function BuiValuePill({
  children,
  tone = 'neutral',
}: {
  children: ReactNode;
  tone?: 'neutral' | 'green' | 'orange' | 'red';
}) {
  return (
    <span className="arcops-bui-value-pill" data-tone={tone}>
      {children}
    </span>
  );
}

/* ─────────────────────────────────────────────────────────
 * 5. STREAM TEXT — fast character reveal with soft blur tail
 * ───────────────────────────────────────────────────────── */

export function BuiStreamText({
  text,
  animate = false,
  charsPerTick = 3,
  tickMs = 10,
  blurTail = 6,
  caret = true,
  onProgress,
  onDone,
}: {
  text: string;
  animate?: boolean;
  charsPerTick?: number;
  tickMs?: number;
  blurTail?: number;
  caret?: boolean;
  onProgress?: () => void;
  onDone?: () => void;
}) {
  const [count, setCount] = useState(animate ? 0 : text.length);
  const onProgressRef = useRef(onProgress);
  const onDoneRef = useRef(onDone);
  onProgressRef.current = onProgress;
  onDoneRef.current = onDone;

  useEffect(() => {
    if (!animate) {
      setCount(text.length);
      return;
    }
    setCount(0);
    let i = 0;
    const id = setInterval(() => {
      i = Math.min(i + charsPerTick, text.length);
      setCount(i);
      onProgressRef.current?.();
      if (i >= text.length) {
        clearInterval(id);
        onDoneRef.current?.();
      }
    }, tickMs);
    return () => clearInterval(id);
  }, [animate, charsPerTick, text, tickMs]);

  const streaming = count < text.length;
  const shown = text.slice(0, count);
  const split = streaming ? Math.max(0, shown.length - blurTail) : shown.length;

  return (
    <span className="arcops-bui-stream-text">
      {shown.slice(0, split)}
      {split < shown.length && <span className="arcops-bui-stream-tail">{shown.slice(split)}</span>}
      {caret && streaming && <span aria-hidden="true" className="arcops-bui-stream-caret" />}
    </span>
  );
}

/* ─────────────────────────────────────────────────────────
 * 6. THINKING TRACE + TOOL CHIPS — expandable agent trace
 *    Combines Beautiful UI's ThinkingState + ToolChips so
 *    Mika's progress steps stay inspectable during and after
 *    every turn.
 * ───────────────────────────────────────────────────────── */

export type BuiTraceStep = {
  uid: string;
  icon?: 'think' | 'search' | 'write' | 'run' | 'read' | 'mail' | 'social';
  label: string;
  chip?: string;
  mono?: boolean;
  detailLines?: Array<{ text: string; tone?: 'add' | 'del' | 'neutral' }>;
};

export type BuiDeliverableChip = {
  key: string;
  label: string;
  add?: number;
  del?: number;
  previewLines?: Array<{ text: string; tone: 'add' | 'del' | 'ctx' }>;
  onClick?: () => void;
};

const TRACE_ICONS: Record<NonNullable<BuiTraceStep['icon']>, ReactNode> = {
  think: <path d="M12 2l2.4 7.2L22 12l-7.6 2.8L12 22l-2.4-7.2L2 12l7.6-2.8z" />,
  search: (
    <g
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <circle cx="11" cy="11" r="7" />
      <path d="M21 21l-4.3-4.3" />
    </g>
  ),
  write: (
    <g
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <path d="M17 3a2.8 2.8 0 1 1 4 4L7.5 20.5 2 22l1.5-5.5z" />
    </g>
  ),
  run: (
    <g
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <path d="M4 17l6-5-6-5M12 19h8" />
    </g>
  ),
  read: (
    <g
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z" />
      <path d="M14 2v6h6" />
    </g>
  ),
  mail: (
    <g
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <rect x="2" y="4" width="20" height="16" rx="2" />
      <path d="m22 7-8.97 5.7a1.94 1.94 0 0 1-2.06 0L2 7" />
    </g>
  ),
  social: (
    <g
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <path d="M4 4l11.733 16h4.267l-11.733 -16z" />
      <path d="M4 20l6.768 -6.768m2.46 -2.46l6.772 -6.772" />
    </g>
  ),
};

export function BuiThinkingTrace({
  steps,
  working = false,
  activeLabel = 'Thinking it through',
  doneLabel,
  deliverables = [],
  defaultExpanded,
}: {
  steps: BuiTraceStep[];
  working?: boolean;
  activeLabel?: string;
  doneLabel?: string;
  deliverables?: BuiDeliverableChip[];
  defaultExpanded?: boolean;
}) {
  const [manualExpanded, setManualExpanded] = useState<boolean | null>(
    defaultExpanded !== undefined ? defaultExpanded : null,
  );
  const [openRows, setOpenRows] = useState<Set<string>>(new Set());
  const [preview, setPreview] = useState<{
    chip: BuiDeliverableChip;
    x: number;
    top?: number;
    bottom?: number;
  } | null>(null);
  const traceRef = useRef<HTMLDivElement>(null);
  const [lineHeight, setLineHeight] = useState(0);
  const elapsed = useElapsedSeconds(working);

  const expanded = manualExpanded ?? working;

  useLayoutEffect(() => {
    if (traceRef.current) {
      setLineHeight(traceRef.current.offsetHeight);
    }
  }, [steps.length, expanded, openRows.size, working]);

  const toggleRow = (uid: string) => {
    setOpenRows((prev) => {
      const next = new Set(prev);
      if (next.has(uid)) next.delete(uid);
      else next.add(uid);
      return next;
    });
  };

  const openPreview = (chip: BuiDeliverableChip) => (event: React.SyntheticEvent) => {
    if (!chip.previewLines?.length) return;
    const el = (event.currentTarget as Element).closest('[data-diffchip]');
    if (!el) return;
    const rect = el.getBoundingClientRect();
    const previewHeight = 38 + chip.previewLines.length * 19;
    const fitsBelow = rect.bottom + 6 + previewHeight <= window.innerHeight - 12;
    setPreview({
      chip,
      x: Math.max(12, Math.min(rect.left, window.innerWidth - 300)),
      ...(fitsBelow ? { top: rect.bottom + 6 } : { bottom: window.innerHeight - rect.top + 6 }),
    });
  };

  const closePreview = (key: string) => () => {
    setPreview((curr) => (curr?.chip.key === key ? null : curr));
  };

  const resolvedDoneLabel =
    doneLabel ??
    (steps.length === 1
      ? `Completed 1 step · ${steps[0].label}`
      : `Completed ${steps.length} steps`);

  return (
    <div className="arcops-bui-thinking-trace">
      <button
        type="button"
        aria-expanded={expanded}
        onClick={() => setManualExpanded((curr) => !(curr ?? working))}
        className="arcops-bui-thinking-header"
      >
        {working ? (
          <BuiLoaderGrid />
        ) : (
          <span className="arcops-bui-thinking-icon" aria-hidden="true">
            <svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor">
              {TRACE_ICONS.think}
            </svg>
          </span>
        )}
        <span role="status">
          {working ? (
            <span className="arcops-bui-shimmer-label">{activeLabel}</span>
          ) : (
            <span>{resolvedDoneLabel}</span>
          )}
        </span>
        {working && <span className="arcops-bui-elapsed-mono">{elapsed}</span>}
        {steps.length > 0 && (
          <svg
            width="13"
            height="13"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2.2"
            strokeLinecap="round"
            strokeLinejoin="round"
            className="arcops-bui-thinking-chevron"
            style={{ transform: expanded ? 'rotate(180deg)' : 'rotate(0deg)' }}
            aria-hidden="true"
          >
            <path d="M6 9l6 6 6-6" />
          </svg>
        )}
      </button>

      {steps.length > 0 && (
        <div
          className="arcops-bui-thinking-collapse"
          style={{
            gridTemplateRows: expanded ? '1fr' : '0fr',
            opacity: expanded ? 1 : 0,
          }}
        >
          <div className="arcops-bui-thinking-collapse-inner">
            <div className="arcops-bui-thinking-rail-wrap">
              <span
                aria-hidden="true"
                className="arcops-bui-thinking-rail-line"
                style={{ height: lineHeight ? Math.max(0, lineHeight - 4) : 0 }}
              />
              <div ref={traceRef} className="arcops-bui-thinking-rows">
                {steps.map((step, idx) => {
                  const isLastActive = working && idx === steps.length - 1;
                  const hasDetail = Boolean(step.detailLines && step.detailLines.length > 0);
                  const rowOpen = openRows.has(step.uid);
                  const iconKey = step.icon ?? 'run';

                  return (
                    <div
                      key={step.uid}
                      className="arcops-bui-tool-step"
                      style={{ animationDelay: `${Math.min(idx * 70, 280)}ms` }}
                    >
                      <button
                        type="button"
                        aria-expanded={hasDetail ? rowOpen : undefined}
                        onClick={() => {
                          if (hasDetail) toggleRow(step.uid);
                        }}
                        className="arcops-bui-tool-row"
                        data-expandable={hasDetail ? 'true' : undefined}
                      >
                        <span className="arcops-bui-tool-icon-slot" aria-hidden="true">
                          {isLastActive ? (
                            <span className="arcops-bui-tool-spinner" />
                          ) : (
                            <>
                              <svg
                                width="13"
                                height="13"
                                viewBox="0 0 24 24"
                                fill={iconKey === 'think' ? 'currentColor' : 'none'}
                                stroke="currentColor"
                                className="arcops-bui-tool-glyph"
                                data-hidden={rowOpen ? 'true' : undefined}
                              >
                                {TRACE_ICONS[iconKey]}
                              </svg>
                              {hasDetail && (
                                <svg
                                  width="12"
                                  height="12"
                                  viewBox="0 0 24 24"
                                  fill="none"
                                  stroke="currentColor"
                                  strokeWidth="2.2"
                                  strokeLinecap="round"
                                  strokeLinejoin="round"
                                  className="arcops-bui-tool-row-chevron"
                                  data-open={rowOpen ? 'true' : undefined}
                                  style={{
                                    transform: rowOpen ? 'rotate(0deg)' : 'rotate(-90deg)',
                                  }}
                                >
                                  <path d="M6 9l6 6 6-6" />
                                </svg>
                              )}
                            </>
                          )}
                        </span>
                        <span className="arcops-bui-tool-label">{step.label}</span>
                        {step.chip && (
                          <span
                            className="arcops-bui-tool-chip"
                            data-mono={step.mono ? 'true' : undefined}
                            title={step.chip}
                          >
                            {step.chip}
                          </span>
                        )}
                      </button>

                      {hasDetail && (
                        <div
                          className="arcops-bui-tool-detail-collapse"
                          style={{
                            gridTemplateRows: rowOpen ? '1fr' : '0fr',
                            opacity: rowOpen ? 1 : 0,
                          }}
                        >
                          <div className="arcops-bui-tool-detail-inner">
                            <div className="arcops-bui-tool-detail-list">
                              {step.detailLines?.map((line, lineIdx) => (
                                <span
                                  key={`${step.uid}-line-${lineIdx}`}
                                  className="arcops-bui-tool-detail-line"
                                  data-tone={line.tone}
                                >
                                  {line.text}
                                </span>
                              ))}
                            </div>
                          </div>
                        </div>
                      )}
                    </div>
                  );
                })}

                {deliverables.length > 0 && !working && (
                  <div className="arcops-bui-diff-bar">
                    {deliverables.map((d) => (
                      <span
                        key={d.key}
                        data-diffchip
                        onMouseEnter={openPreview(d)}
                        onMouseLeave={closePreview(d.key)}
                      >
                        <button
                          type="button"
                          onFocus={openPreview(d)}
                          onBlur={closePreview(d.key)}
                          onClick={d.onClick}
                          className="arcops-bui-diff-chip"
                        >
                          <span>{d.label}</span>
                          {d.add !== undefined && (
                            <span className="arcops-bui-diff-add">+{d.add}</span>
                          )}
                          {d.del !== undefined && d.del > 0 && (
                            <span className="arcops-bui-diff-del">−{d.del}</span>
                          )}
                        </button>
                      </span>
                    ))}
                  </div>
                )}
              </div>
            </div>
          </div>
        </div>
      )}

      {preview &&
        typeof document !== 'undefined' &&
        createPortal(
          <div
            className="arcops-bui-diff-popover"
            style={{
              left: preview.x,
              top: preview.top,
              bottom: preview.bottom,
              transformOrigin: preview.top === undefined ? 'bottom left' : 'top left',
            }}
          >
            <div className="arcops-bui-diff-popover-head">
              <span>{preview.chip.label}</span>
              <span>
                {preview.chip.add !== undefined && (
                  <span className="arcops-bui-diff-add">+{preview.chip.add}</span>
                )}
                {preview.chip.del !== undefined && preview.chip.del > 0 && (
                  <span className="arcops-bui-diff-del"> −{preview.chip.del}</span>
                )}
              </span>
            </div>
            <div className="arcops-bui-diff-popover-body">
              {(preview.chip.previewLines ?? []).map((line, index) => (
                <div key={index} className="arcops-bui-diff-popover-line" data-tone={line.tone}>
                  <span>{line.tone === 'add' ? '+' : line.tone === 'del' ? '−' : ' '}</span>
                  <span>{line.text}</span>
                </div>
              ))}
            </div>
          </div>,
          document.body,
        )}
    </div>
  );
}

/* ─────────────────────────────────────────────────────────
 * 7. RECOMMENDATION CARD — primary recommendation + signal
 *    meter + expandable alternatives drawer + 1-click accept
 * ───────────────────────────────────────────────────────── */

export type BuiRecommendationOption = {
  key: string;
  body: ReactNode;
  short: string;
  signal: 1 | 2 | 3;
  tone?: 'green' | 'orange' | 'neutral';
  confidenceLabel: string;
  ctaLabel: string;
  onAccept?: () => Promise<void> | void;
};

function BuiSignalMeter({
  signal,
  tone = 'green',
}: {
  signal: number;
  tone?: 'green' | 'orange' | 'neutral';
}) {
  return (
    <span className="arcops-bui-rec-meter" aria-hidden="true">
      {[0, 1, 2].map((bar) => (
        <span
          key={bar}
          className="arcops-bui-rec-meter-bar"
          data-active={bar < signal ? 'true' : undefined}
          data-tone={tone}
        />
      ))}
    </span>
  );
}

export function BuiRecommendationCard({
  title,
  options,
  acceptedLabel = 'Completed',
}: {
  title: string;
  options: BuiRecommendationOption[];
  acceptedLabel?: string;
}) {
  const [selected, setSelected] = useState(0);
  const [open, setOpen] = useState(false);
  const [accepted, setAccepted] = useState(false);
  const [busy, setBusy] = useState(false);

  const active = options[selected] ?? options[0];
  if (!active) return null;
  const others = options.map((o, i) => ({ o, i })).filter(({ i }) => i !== selected);

  const handleConfirm = async () => {
    if (accepted || busy) return;
    setBusy(true);
    try {
      await active.onAccept?.();
      setAccepted(true);
      setOpen(false);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="arcops-bui-rec-card">
      <div className="arcops-bui-rec-body">
        <div className="arcops-bui-rec-title">{title}</div>
        <div key={active.key} className="arcops-bui-rec-prose">
          {active.body}
        </div>
      </div>

      {others.length > 0 && (
        <div
          className="arcops-bui-rec-drawer"
          style={{
            gridTemplateRows: open ? '1fr' : '0fr',
            opacity: open ? 1 : 0,
          }}
        >
          <div className="arcops-bui-rec-drawer-inner">
            <div className="arcops-bui-rec-drawer-list">
              <div className="arcops-bui-rec-drawer-label">Other options</div>
              <BuiGlideMenu>
                {others.map(({ o, i }) => (
                  <button
                    key={o.key}
                    type="button"
                    data-menu-row
                    onClick={() => {
                      setSelected(i);
                      setAccepted(false);
                      setOpen(false);
                    }}
                    className="arcops-bui-rec-alt-row"
                  >
                    <BuiSignalMeter signal={o.signal} tone={o.tone} />
                    <span className="arcops-bui-rec-alt-short">{o.short}</span>
                    <span className="arcops-bui-rec-alt-tag">{o.confidenceLabel}</span>
                  </button>
                ))}
              </BuiGlideMenu>
            </div>
          </div>
        </div>
      )}

      <div className="arcops-bui-rec-footer">
        <span className="arcops-bui-rec-signal">
          <BuiSignalMeter signal={active.signal} tone={active.tone} />
          <span className="arcops-bui-rec-signal-label">{active.confidenceLabel}</span>
        </span>

        <span className="arcops-bui-rec-actions">
          {others.length > 0 && (
            <button
              type="button"
              aria-expanded={open}
              onClick={() => setOpen((curr) => !curr)}
              className="arcops-bui-rec-btn-secondary"
            >
              Alternatives
            </button>
          )}
          <button
            type="button"
            disabled={busy || accepted}
            onClick={() => void handleConfirm()}
            className="arcops-bui-rec-btn-primary"
            data-accepted={accepted ? 'true' : undefined}
          >
            {accepted ? `✓ ${acceptedLabel}` : busy ? 'Applying…' : active.ctaLabel}
          </button>
        </span>
      </div>
    </div>
  );
}

/* ─────────────────────────────────────────────────────────
 * 8. FOLLOW-UPS — contextual next-prompt suggestions
 * ───────────────────────────────────────────────────────── */

export function BuiFollowUps({
  items,
  onSelect,
  disabled = false,
}: {
  items: string[];
  onSelect: (prompt: string) => void;
  disabled?: boolean;
}) {
  if (items.length === 0) return null;
  return (
    <div className="arcops-bui-followups">
      <div className="arcops-bui-followups-label">Follow-ups</div>
      <BuiGlideMenu className="arcops-bui-followups-list">
        {items.map((text, idx) => (
          <button
            key={text}
            type="button"
            data-menu-row
            disabled={disabled}
            onClick={() => onSelect(text)}
            className="arcops-bui-followup-btn"
            style={{ animationDelay: `${idx * 75}ms` }}
          >
            <svg
              width="12"
              height="12"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="2"
              strokeLinecap="round"
              strokeLinejoin="round"
              aria-hidden="true"
            >
              <path d="M9 10l-5 5 5 5" />
              <path d="M20 4v7a4 4 0 0 1-4 4H4" />
            </svg>
            <span>{text}</span>
          </button>
        ))}
      </BuiGlideMenu>
    </div>
  );
}

/* ─────────────────────────────────────────────────────────
 * 9. SELECTION ACTIONS — contextual floating AI rewrite bar
 *    for Mail & Social draft textareas
 * ───────────────────────────────────────────────────────── */

const SELECTION_PRESET_INSTRUCTIONS: Record<string, string> = {
  Improve: 'Tighten and polish this passage while preserving its language and factual meaning.',
  Shorten: 'Make this passage more concise without losing key information.',
  'Warm tone': 'Make the tone warmer and more empathetic in the same language.',
  'Direct hook': 'Make this opening more direct and punchy in the same language.',
};

export function BuiSelectionActions({
  value,
  selectionRange,
  onApplySelection: _onApplySelection,
  onClearSelection,
  onDelegateToMika,
}: {
  value: string;
  selectionRange: { start: number; end: number } | null;
  onApplySelection: (nextFullValue: string) => void;
  onClearSelection: () => void;
  onDelegateToMika?: (instruction: string, selectedText: string) => Promise<void> | void;
}) {
  const [busy, setBusy] = useState(false);
  const [customPrompt, setCustomPrompt] = useState('');

  const selectedText =
    selectionRange && selectionRange.end - selectionRange.start >= 6
      ? value.slice(selectionRange.start, selectionRange.end)
      : '';

  useEffect(() => {
    setBusy(false);
    setCustomPrompt('');
  }, [selectionRange?.start, selectionRange?.end]);

  const triggerAction = useCallback(
    async (actionId: string) => {
      if (!selectedText || !onDelegateToMika || busy) return;
      const instruction = SELECTION_PRESET_INSTRUCTIONS[actionId] ?? actionId;
      setBusy(true);
      try {
        await onDelegateToMika(instruction, selectedText);
      } finally {
        setBusy(false);
        onClearSelection();
      }
    },
    [busy, onClearSelection, onDelegateToMika, selectedText],
  );

  if (!selectionRange || !selectedText.trim() || !onDelegateToMika) return null;

  const style: CSSProperties = {
    animation: 'arcops-bui-pop-in 200ms cubic-bezier(0.23,1,0.32,1) both',
  };

  return (
    <div className="arcops-bui-sel-bar-wrap" style={style}>
      <div className="arcops-bui-sel-bar" role="toolbar" aria-label="AI selection actions">
        <div className="arcops-bui-sel-bar-inner">
          {busy ? (
            <span className="arcops-bui-sel-busy">
              <span className="arcops-bui-tool-spinner" />
              <span className="arcops-bui-shimmer-label">Mika is rewriting selection…</span>
            </span>
          ) : (
            <>
              <form
                className="arcops-bui-sel-input-form"
                onSubmit={(e) => {
                  e.preventDefault();
                  const trimmed = customPrompt.trim();
                  if (!trimmed) return;
                  void triggerAction(trimmed);
                }}
              >
                <input
                  type="text"
                  value={customPrompt}
                  onChange={(e) => setCustomPrompt(e.target.value)}
                  placeholder="Ask Mika to edit selection…"
                  aria-label="Describe edits to selected text"
                  className="arcops-bui-sel-input"
                />
              </form>
              <span className="arcops-bui-sel-divider" />
              {[
                { id: 'Improve', label: 'Tighten' },
                { id: 'Shorten', label: 'Shorten' },
                { id: 'Warm tone', label: 'Warm tone' },
                { id: 'Direct hook', label: 'Direct' },
              ].map((item) => (
                <button
                  key={item.id}
                  type="button"
                  onClick={() => void triggerAction(item.id)}
                  className="arcops-bui-sel-btn"
                >
                  {item.label}
                </button>
              ))}
              <button
                type="button"
                aria-label="Dismiss selection toolbar"
                onClick={onClearSelection}
                className="arcops-bui-sel-icon-btn"
              >
                ✕
              </button>
            </>
          )}
        </div>
      </div>
    </div>
  );
}
