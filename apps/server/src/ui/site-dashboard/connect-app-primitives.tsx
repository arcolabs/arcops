import {
  useEffect,
  useId,
  useRef,
  useState,
  type ButtonHTMLAttributes,
  type ReactNode,
} from 'react';
import {
  CheckIcon,
  CopyIcon,
  InfoIcon,
  WarningCircleIcon,
  XCircleIcon,
} from '@phosphor-icons/react';

function cx(...parts: Array<string | false | null | undefined>): string {
  return parts.filter(Boolean).join(' ');
}

export interface AppSectionProps {
  title?: ReactNode;
  description?: ReactNode;
  action?: ReactNode;
  children: ReactNode;
  ariaLabel?: string;
  className?: string;
}

export function AppSection({
  title,
  description,
  action,
  children,
  ariaLabel,
  className,
}: AppSectionProps) {
  const hasHeader = title != null || description != null || action != null;
  const resolvedAriaLabel = ariaLabel ?? (typeof title === 'string' ? title : undefined);

  return (
    <section className={cx('omb-app-section', className)} aria-label={resolvedAriaLabel}>
      {hasHeader ? (
        <div className="omb-app-section-head">
          <div className="omb-app-section-copy">
            {title != null ? <h3 className="omb-app-section-title">{title}</h3> : null}
            {description != null ? <p className="omb-app-section-desc">{description}</p> : null}
          </div>
          {action != null ? <div className="omb-app-section-action">{action}</div> : null}
        </div>
      ) : null}
      {children}
    </section>
  );
}

export interface AppEmptyStateProps {
  icon?: ReactNode;
  title: ReactNode;
  description: ReactNode;
  action: ReactNode;
  className?: string;
}

export function AppEmptyState({ icon, title, description, action, className }: AppEmptyStateProps) {
  return (
    <div className={cx('omb-app-empty', className)}>
      {icon != null ? (
        <div className="omb-app-empty-icon" aria-hidden="true">
          {icon}
        </div>
      ) : null}
      <h3 className="omb-app-empty-title">{title}</h3>
      <p className="omb-app-empty-desc">{description}</p>
      <div className="omb-app-empty-action">{action}</div>
    </div>
  );
}

export interface AppSwitchRowProps {
  label: ReactNode;
  description?: ReactNode;
  checked: boolean;
  onChange: (checked: boolean) => void;
  disabled?: boolean;
  id?: string;
  className?: string;
}

export function AppSwitchRow({
  label,
  description,
  checked,
  onChange,
  disabled = false,
  id,
  className,
}: AppSwitchRowProps) {
  const autoId = useId();
  const controlId = id ?? autoId;
  const labelId = `${controlId}-label`;
  const descId = description != null ? `${controlId}-desc` : undefined;

  return (
    <div className={cx('ww-switch-bar', className)}>
      <div className="omb-app-switch-copy">
        <label id={labelId} htmlFor={controlId} className="omb-app-switch-label">
          {label}
        </label>
        {description != null ? (
          <p id={descId} className="omb-app-switch-desc">
            {description}
          </p>
        ) : null}
      </div>
      <button
        id={controlId}
        type="button"
        role="switch"
        aria-checked={checked}
        aria-labelledby={labelId}
        aria-describedby={descId}
        disabled={disabled}
        onClick={() => onChange(!checked)}
        className={cx('ww-switch-btn', checked && 'is-on')}
      >
        <span className="ww-switch-thumb" aria-hidden="true" />
      </button>
    </div>
  );
}

export type AppActionButtonVariant = 'primary' | 'secondary' | 'danger' | 'ghost';
export type AppActionButtonSize = 'sm' | 'md';

export interface AppActionButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: AppActionButtonVariant;
  size?: AppActionButtonSize;
}

export function AppActionButton({
  variant = 'secondary',
  size = 'md',
  type = 'button',
  className,
  children,
  ...rest
}: AppActionButtonProps) {
  return (
    <button
      type={type}
      className={cx('omb-app-btn', `is-${variant}`, `is-${size}`, className)}
      {...rest}
    >
      {children}
    </button>
  );
}

export interface AppCopyButtonProps {
  text: string;
  label?: string;
  copiedLabel?: string;
  size?: AppActionButtonSize;
  disabled?: boolean;
  ariaLabel?: string;
  className?: string;
  onCopySuccess?: () => void;
  onCopyError?: (error: unknown) => void;
}

export function AppCopyButton({
  text,
  label = 'Copy',
  copiedLabel = 'Copied',
  size = 'sm',
  disabled = false,
  ariaLabel,
  className,
  onCopySuccess,
  onCopyError,
}: AppCopyButtonProps) {
  const [state, setState] = useState<'idle' | 'copied' | 'failed'>('idle');
  const timerRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (timerRef.current != null) {
        window.clearTimeout(timerRef.current);
      }
    };
  }, []);

  const scheduleReset = () => {
    if (timerRef.current != null) {
      window.clearTimeout(timerRef.current);
    }
    timerRef.current = window.setTimeout(() => {
      setState('idle');
      timerRef.current = null;
    }, 1600);
  };

  const handleCopy = async () => {
    if (disabled) return;
    try {
      if (typeof navigator === 'undefined' || !navigator.clipboard?.writeText) {
        throw new Error('Clipboard API unavailable');
      }
      await navigator.clipboard.writeText(text);
      setState('copied');
      onCopySuccess?.();
      scheduleReset();
    } catch (error) {
      setState('failed');
      onCopyError?.(error);
      scheduleReset();
    }
  };

  const displayLabel =
    state === 'copied' ? copiedLabel : state === 'failed' ? 'Copy failed' : label;

  return (
    <button
      type="button"
      disabled={disabled}
      onClick={() => void handleCopy()}
      aria-label={ariaLabel ?? displayLabel}
      aria-live="polite"
      className={cx(
        'omb-app-copy-btn',
        `is-${size}`,
        state === 'copied' && 'is-copied',
        state === 'failed' && 'is-failed',
        className,
      )}
    >
      {state === 'copied' ? (
        <CheckIcon size={size === 'sm' ? 12 : 14} weight="bold" aria-hidden="true" />
      ) : (
        <CopyIcon size={size === 'sm' ? 12 : 14} aria-hidden="true" />
      )}
      <span>{displayLabel}</span>
    </button>
  );
}

export type AppBannerTone = 'info' | 'success' | 'warning' | 'error';

export interface AppBannerProps {
  tone?: AppBannerTone;
  role?: 'status' | 'alert' | 'note';
  children: ReactNode;
  className?: string;
}

export function AppBanner({ tone = 'info', role, children, className }: AppBannerProps) {
  const resolvedRole = role ?? (tone === 'error' ? 'alert' : 'status');
  const Icon =
    tone === 'error'
      ? XCircleIcon
      : tone === 'warning'
        ? WarningCircleIcon
        : tone === 'success'
          ? CheckIcon
          : InfoIcon;

  return (
    <div role={resolvedRole} className={cx('omb-app-banner', `is-${tone}`, className)}>
      <Icon
        size={15}
        weight={tone === 'success' ? 'bold' : 'regular'}
        className="omb-app-banner-icon"
        aria-hidden="true"
      />
      <div className="omb-app-banner-body">{children}</div>
    </div>
  );
}

export interface AppFieldProps {
  label: ReactNode;
  htmlFor?: string;
  hint?: ReactNode;
  error?: ReactNode;
  children: ReactNode;
  className?: string;
}

export function AppField({ label, htmlFor, hint, error, children, className }: AppFieldProps) {
  return (
    <div className={cx('omb-app-field', className)}>
      {htmlFor ? (
        <label htmlFor={htmlFor} className="omb-app-field-label">
          {label}
        </label>
      ) : (
        <span className="omb-app-field-label">{label}</span>
      )}
      {children}
      {error != null ? (
        <p className="omb-app-field-error" role="alert">
          {error}
        </p>
      ) : hint != null ? (
        <p className="omb-app-field-hint">{hint}</p>
      ) : null}
    </div>
  );
}
