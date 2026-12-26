import type { BadgeVariant } from '@cloudflare/kumo/components/badge';

type IntegrationStatusTone = 'neutral' | 'success' | 'warning' | 'error';

function statusTone(variant: BadgeVariant): IntegrationStatusTone {
  if (variant === 'success') return 'success';
  if (variant === 'warning') return 'warning';
  if (variant === 'error') return 'error';
  return 'neutral';
}

function isPendingStatus(label: string): boolean {
  return /^(checking|loading|connecting|verifying|syncing)/i.test(label);
}

export function IntegrationStatus({
  className,
  label,
  variant = 'neutral',
}: {
  className?: string;
  label: string;
  variant?: BadgeVariant;
}) {
  const pending = isPendingStatus(label);

  return (
    <span
      className={['arcops-integration-status-indicator', className].filter(Boolean).join(' ')}
      data-pending={pending || undefined}
      data-tone={statusTone(variant)}
    >
      <span className="arcops-integration-status-mark" aria-hidden="true" />
      <span>{label}</span>
    </span>
  );
}
