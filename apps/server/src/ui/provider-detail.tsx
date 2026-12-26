import type { ReactNode } from 'react';
import type { BadgeVariant } from '@cloudflare/kumo/components/badge';

import { IntegrationStatus } from '@/ui/integration-status';

export type ProviderDetailStatus = {
  variant: BadgeVariant;
  label: string;
};

export function ProviderDetailHeader({
  icon,
  title,
  description,
  status,
  action,
  headingLevel = 1,
  className,
}: {
  icon: ReactNode;
  title: string;
  description: string;
  status: ProviderDetailStatus;
  action?: ReactNode;
  headingLevel?: 1 | 2;
  className?: string;
}) {
  return (
    <header className={['arcops-provider-detail-hero', className].filter(Boolean).join(' ')}>
      <span className="arcops-provider-detail-logo">{icon}</span>
      <div className="arcops-provider-detail-heading">
        <div className="arcops-provider-detail-title">
          {headingLevel === 1 ? <h1>{title}</h1> : <h2>{title}</h2>}
          <IntegrationStatus variant={status.variant} label={status.label} />
        </div>
        <p>{description}</p>
      </div>
      {action && <div className="arcops-provider-detail-actions">{action}</div>}
    </header>
  );
}
