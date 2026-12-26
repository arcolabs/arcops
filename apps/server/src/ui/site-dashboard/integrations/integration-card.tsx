import type { ReactNode } from 'react';
import type { BadgeVariant } from '@cloudflare/kumo/components/badge';
import { LayerCard } from '@cloudflare/kumo/components/layer-card';

import { ProviderDetailHeader } from '@/ui/provider-detail';

export function IntegrationCard({
  icon,
  title,
  description,
  status,
  action,
  className = '',
  children,
}: {
  icon: ReactNode;
  title: string;
  description: string;
  status: { variant: BadgeVariant; label: string };
  action?: ReactNode;
  className?: string;
  children: ReactNode;
}) {
  return (
    <LayerCard className={`arcops-integration-card ${className}`.trim()}>
      <ProviderDetailHeader
        className="arcops-integration-card-header"
        icon={icon}
        title={title}
        description={description}
        status={status}
        action={action}
      />
      <div className="arcops-integration-card-body">{children}</div>
    </LayerCard>
  );
}
