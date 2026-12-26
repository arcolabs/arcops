import { CaretDownIcon, CheckIcon, MagnifyingGlassIcon, XIcon } from '@phosphor-icons/react';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';

const useIsoLayoutEffect = typeof window !== 'undefined' ? useLayoutEffect : useEffect;

export type GrokSelectOption<T extends string | number = string> = {
  value: T;
  label: string;
  meta?: string;
  tone?: 'default' | 'danger';
};

export function GrokSelect<T extends string | number = string>({
  value,
  options,
  onChange,
  ariaLabel,
  align = 'left',
  className = '',
}: {
  value: T;
  options: ReadonlyArray<GrokSelectOption<T>>;
  onChange: (value: T) => void;
  ariaLabel?: string;
  align?: 'left' | 'right';
  className?: string;
}) {
  const [open, setOpen] = useState(false);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);
  const [coords, setCoords] = useState<{ top: number; left: number; minWidth: number } | null>(
    null,
  );

  const selected = options.find((opt) => opt.value === value) ?? options[0];

  const updatePosition = useCallback(() => {
    const el = triggerRef.current;
    if (!el || typeof window === 'undefined') return;
    const rect = el.getBoundingClientRect();
    const measuredWidth = menuRef.current?.offsetWidth ?? 0;
    const menuWidth = Math.max(rect.width, 180, measuredWidth);
    const left =
      align === 'right'
        ? Math.max(12, rect.right - menuWidth)
        : Math.min(window.innerWidth - menuWidth - 12, rect.left);
    setCoords({
      top: rect.bottom + 6,
      left,
      minWidth: rect.width,
    });
  }, [align]);

  useIsoLayoutEffect(() => {
    if (!open) return;
    updatePosition();
  }, [open, options.length, updatePosition]);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (e: MouseEvent) => {
      const target = e.target as Node | null;
      if (
        (triggerRef.current && target && triggerRef.current.contains(target)) ||
        (menuRef.current && target && menuRef.current.contains(target))
      ) {
        return;
      }
      setOpen(false);
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        setOpen(false);
      }
    };
    window.addEventListener('mousedown', onPointerDown);
    window.addEventListener('keydown', onKeyDown, true);
    window.addEventListener('resize', updatePosition);
    window.addEventListener('scroll', updatePosition, true);
    return () => {
      window.removeEventListener('mousedown', onPointerDown);
      window.removeEventListener('keydown', onKeyDown, true);
      window.removeEventListener('resize', updatePosition);
      window.removeEventListener('scroll', updatePosition, true);
    };
  }, [open, updatePosition]);

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        aria-label={ariaLabel}
        aria-haspopup="listbox"
        aria-expanded={open}
        className={`arcops-grok-select-trigger ${className}`.trim()}
        onClick={() => {
          if (!open) {
            updatePosition();
          }
          setOpen((prev) => !prev);
        }}
      >
        <span>{selected?.label ?? String(value)}</span>
        <CaretDownIcon size={13} weight="bold" aria-hidden="true" />
      </button>

      {open &&
        coords !== null &&
        typeof document !== 'undefined' &&
        createPortal(
          <div
            ref={menuRef}
            role="listbox"
            aria-label={ariaLabel}
            className="arcops-grok-select-popover"
            style={{
              position: 'fixed',
              top: `${coords.top}px`,
              left: `${coords.left}px`,
              minWidth: `${Math.max(coords.minWidth, 180)}px`,
              zIndex: 10020,
            }}
            onMouseDown={(e) => e.stopPropagation()}
          >
            {options.map((opt) => {
              const isSelected = opt.value === value;
              return (
                <button
                  key={String(opt.value)}
                  type="button"
                  role="option"
                  aria-selected={isSelected}
                  className="arcops-grok-select-option"
                  data-selected={isSelected ? 'true' : undefined}
                  data-tone={opt.tone}
                  onClick={() => {
                    onChange(opt.value);
                    setOpen(false);
                  }}
                >
                  <span className="arcops-grok-select-option-label">{opt.label}</span>
                  <span className="arcops-grok-select-option-right">
                    {opt.meta && <span className="arcops-grok-select-option-meta">{opt.meta}</span>}
                    {isSelected && <CheckIcon size={13} weight="bold" aria-hidden="true" />}
                  </span>
                </button>
              );
            })}
          </div>,
          document.body,
        )}
    </>
  );
}

const FALLBACK_TIMEZONES = [
  'America/Los_Angeles',
  'America/Denver',
  'America/Chicago',
  'America/New_York',
  'America/Toronto',
  'America/Sao_Paulo',
  'UTC',
  'Europe/London',
  'Europe/Paris',
  'Europe/Berlin',
  'Europe/Amsterdam',
  'Asia/Dubai',
  'Asia/Singapore',
  'Asia/Shanghai',
  'Asia/Hong_Kong',
  'Asia/Taipei',
  'Asia/Tokyo',
  'Asia/Seoul',
  'Australia/Sydney',
  'Pacific/Auckland',
];

function getSupportedTimezones(): string[] {
  if (typeof Intl !== 'undefined' && 'supportedValuesOf' in Intl) {
    try {
      const list = (
        Intl as unknown as { supportedValuesOf: (k: string) => string[] }
      ).supportedValuesOf('timeZone');
      if (Array.isArray(list) && list.length > 0) return list;
    } catch {
      // Fallback below
    }
  }
  return FALLBACK_TIMEZONES;
}

function formatTimezoneDisplay(tz: string): string {
  return tz.replace(/_/g, ' ');
}

function formatLiveTimeInZone(tz: string, now: Date): string {
  try {
    return new Intl.DateTimeFormat('en-US', {
      timeZone: tz,
      hour: 'numeric',
      minute: '2-digit',
    }).format(now);
  } catch {
    return '';
  }
}

export function GrokTimezoneSelect({
  value,
  onChange,
}: {
  value: string;
  onChange: (timezone: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const [search, setSearch] = useState('');
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);
  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const [coords, setCoords] = useState<{ top: number; left: number } | null>(null);

  const detectedTz = useMemo(() => {
    if (typeof Intl !== 'undefined') {
      return Intl.DateTimeFormat().resolvedOptions().timeZone || 'America/Los_Angeles';
    }
    return 'America/Los_Angeles';
  }, []);

  const allZones = useMemo(() => getSupportedTimezones(), []);
  const now = useMemo(() => new Date(), [open]);

  const autoLabel = `Auto-detect (${formatTimezoneDisplay(detectedTz)})`;
  const triggerLabel = value === 'Auto-detect' || !value ? autoLabel : formatTimezoneDisplay(value);

  const filteredZones = useMemo(() => {
    const q = search.trim().toLowerCase();
    if (!q) return allZones;
    return allZones.filter(
      (tz) => tz.toLowerCase().includes(q) || formatTimezoneDisplay(tz).toLowerCase().includes(q),
    );
  }, [allZones, search]);

  const updatePosition = useCallback(() => {
    const el = triggerRef.current;
    if (!el || typeof window === 'undefined') return;
    const rect = el.getBoundingClientRect();
    const popoverWidth = 344;
    const popoverHeight = 420;
    const left = Math.max(
      12,
      Math.min(window.innerWidth - popoverWidth - 12, rect.right - popoverWidth),
    );
    const fitsBelow = rect.bottom + 6 + popoverHeight <= window.innerHeight - 12;
    const top = fitsBelow ? rect.bottom + 6 : Math.max(12, rect.top - popoverHeight - 6);
    setCoords({ top, left });
  }, []);

  useIsoLayoutEffect(() => {
    if (!open) return;
    updatePosition();
  }, [open, updatePosition]);

  useEffect(() => {
    if (!open) {
      setSearch('');
      return;
    }
    requestAnimationFrame(() => {
      searchInputRef.current?.focus();
    });
    const onPointerDown = (e: MouseEvent) => {
      const target = e.target as Node | null;
      if (
        (triggerRef.current && target && triggerRef.current.contains(target)) ||
        (menuRef.current && target && menuRef.current.contains(target))
      ) {
        return;
      }
      setOpen(false);
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        setOpen(false);
      }
    };
    window.addEventListener('mousedown', onPointerDown);
    window.addEventListener('keydown', onKeyDown, true);
    window.addEventListener('resize', updatePosition);
    window.addEventListener('scroll', updatePosition, true);
    return () => {
      window.removeEventListener('mousedown', onPointerDown);
      window.removeEventListener('keydown', onKeyDown, true);
      window.removeEventListener('resize', updatePosition);
      window.removeEventListener('scroll', updatePosition, true);
    };
  }, [open, updatePosition]);

  const showAutoOption =
    !search.trim() || autoLabel.toLowerCase().includes(search.trim().toLowerCase());

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        aria-label="Timezone"
        aria-haspopup="listbox"
        aria-expanded={open}
        className="arcops-grok-select-trigger is-pill-tinted"
        onClick={() => {
          if (!open) {
            updatePosition();
          }
          setOpen((prev) => !prev);
        }}
      >
        <span>{triggerLabel}</span>
        <CaretDownIcon size={13} weight="bold" aria-hidden="true" />
      </button>

      {open &&
        coords !== null &&
        typeof document !== 'undefined' &&
        createPortal(
          <div
            ref={menuRef}
            role="dialog"
            aria-label="Select timezone"
            className="arcops-grok-tz-popover"
            style={{
              position: 'fixed',
              top: `${coords.top}px`,
              left: `${coords.left}px`,
              zIndex: 10020,
            }}
            onMouseDown={(e) => e.stopPropagation()}
          >
            <div className="arcops-grok-tz-search-bar">
              <MagnifyingGlassIcon size={14} aria-hidden="true" />
              <input
                ref={searchInputRef}
                type="text"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder="Search timezone"
                aria-label="Search timezone"
              />
              <button
                type="button"
                className="arcops-grok-tz-clear"
                aria-label={search ? 'Clear search' : 'Close timezone menu'}
                onClick={() => {
                  if (search) {
                    setSearch('');
                    searchInputRef.current?.focus();
                  } else {
                    setOpen(false);
                  }
                }}
              >
                <XIcon size={14} aria-hidden="true" />
              </button>
            </div>

            <div className="arcops-grok-tz-list" role="listbox" aria-label="Timezones">
              {showAutoOption && (
                <button
                  type="button"
                  role="option"
                  aria-selected={value === 'Auto-detect'}
                  className="arcops-grok-tz-item"
                  data-selected={value === 'Auto-detect' ? 'true' : undefined}
                  onClick={() => {
                    onChange('Auto-detect');
                    setOpen(false);
                  }}
                >
                  <span className="arcops-grok-tz-name">{autoLabel}</span>
                  <span className="arcops-grok-tz-right">
                    <span className="arcops-grok-tz-time">
                      {formatLiveTimeInZone(detectedTz, now)}
                    </span>
                    <span className="arcops-grok-tz-check">
                      {value === 'Auto-detect' && <CheckIcon size={13} weight="bold" />}
                    </span>
                  </span>
                </button>
              )}

              {filteredZones.map((tz) => {
                const isSelected = value === tz;
                return (
                  <button
                    key={tz}
                    type="button"
                    role="option"
                    aria-selected={isSelected}
                    className="arcops-grok-tz-item"
                    data-selected={isSelected ? 'true' : undefined}
                    onClick={() => {
                      onChange(tz);
                      setOpen(false);
                    }}
                  >
                    <span className="arcops-grok-tz-name">{formatTimezoneDisplay(tz)}</span>
                    <span className="arcops-grok-tz-right">
                      <span className="arcops-grok-tz-time">{formatLiveTimeInZone(tz, now)}</span>
                      <span className="arcops-grok-tz-check">
                        {isSelected && <CheckIcon size={13} weight="bold" />}
                      </span>
                    </span>
                  </button>
                );
              })}

              {!showAutoOption && filteredZones.length === 0 && (
                <div className="arcops-grok-tz-empty">No matching timezone</div>
              )}
            </div>
          </div>,
          document.body,
        )}
    </>
  );
}
