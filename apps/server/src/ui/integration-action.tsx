import { LinkButton } from '@cloudflare/kumo/components/button';

export type IntegrationActionState = 'unconfigured' | 'active' | 'attention';

export function integrationActionLabel(state: IntegrationActionState): string {
  if (state === 'attention') return 'Review issue';
  if (state === 'active') return 'Review';
  return 'Configure';
}

export function IntegrationActionLink({
  href,
  label,
  state,
}: {
  href: string;
  label?: string;
  state?: IntegrationActionState;
}) {
  return (
    <LinkButton
      className="arcops-integration-action-link"
      href={href}
      size="sm"
      variant="secondary"
    >
      {label ?? integrationActionLabel(state ?? 'unconfigured')}
    </LinkButton>
  );
}
