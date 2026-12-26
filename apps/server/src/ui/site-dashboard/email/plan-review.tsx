import { Collapsible } from '@cloudflare/kumo/components/collapsible';

import { type EmailProvisionPlan } from '@/ui/query-options';

import { EmailDnsRecords } from './dns-records';

export type EmailProvisionPlanResult = {
  plan: EmailProvisionPlan;
  plan_hash: string;
  provisioning_writes_enabled: boolean;
};

export function EmailPlanReview({
  result,
  showRouteReplacements = true,
}: {
  result: EmailProvisionPlanResult;
  showRouteReplacements?: boolean;
}) {
  const plan = result.plan;
  const copy = emailPlanReviewCopy(plan);
  const routeReplacements = cloudflareRouteReplacements(plan);
  const blockingConflicts = emailPlanBlockingConflicts(plan);
  return (
    <div className="arcops-email-plan" aria-label="Provisioning plan">
      <div className="arcops-email-plan-head">
        <div>
          <h4>{copy.title}</h4>
          <p>{copy.description}</p>
        </div>
      </div>
      {!result.provisioning_writes_enabled && (
        <div className="arcops-email-plan-paused" role="status">
          <strong>Provider changes are paused</strong>
          <p>
            This deployment can review the setup, but it cannot apply Worker, DNS, routing, domain,
            or webhook changes.
          </p>
        </div>
      )}
      {showRouteReplacements && routeReplacements.length > 0 && (
        <div className="arcops-email-decision" role="status">
          <strong>
            {routeReplacements.length > 1
              ? 'These addresses already route to another destination'
              : 'This address already routes to another destination'}
          </strong>
          <p>
            Arcops can update the existing Cloudflare rules in place after its managed Worker is
            ready.
          </p>
          {routeReplacements.map((replacement) => (
            <dl key={replacement.address}>
              <div>
                <dt>Address</dt>
                <dd>
                  <code>{replacement.address}</code>
                </dd>
              </div>
              <div>
                <dt>Current</dt>
                <dd>{replacement.currentDestination}</dd>
              </div>
              <div>
                <dt>After replacement</dt>
                <dd>{replacement.targetDestination}</dd>
              </div>
            </dl>
          ))}
        </div>
      )}
      {blockingConflicts.length > 0 && (
        <div className="arcops-email-conflicts" role="alert">
          {blockingConflicts.map((conflict) => {
            const presentation = emailConflictPresentation(conflict);
            return (
              <div key={conflict.code}>
                <strong>{presentation.title}</strong>
                <p>{presentation.description}</p>
              </div>
            );
          })}
        </div>
      )}
      <div className="arcops-email-plan-section">
        <h5>
          {plan.proposed_writes.length === 0 ? 'Provider configuration' : 'Arcops will configure'}
        </h5>
        {plan.proposed_writes.length === 0 ? (
          <p>
            No provider changes are needed. The current configuration will be saved and checked.
          </p>
        ) : (
          <ul>
            {plan.proposed_writes.map((write, index) => (
              <li key={`${write.operation}-${index}`}>
                <strong>{emailPlanOperationLabel(write.operation)}</strong>
                <span>{emailPlanOperationDescription(plan, write.operation, write.target)}</span>
              </li>
            ))}
          </ul>
        )}
      </div>
      <EmailDnsRecords provider={plan.provider} records={plan.dns_records} />
      <div className="arcops-email-plan-technical">
        <Collapsible.Root>
          <Collapsible.DefaultTrigger>Technical details</Collapsible.DefaultTrigger>
          <Collapsible.DefaultPanel>
            <dl>
              <div>
                <dt>Plan</dt>
                <dd>
                  <code>{result.plan_hash.slice(0, 12)}</code>
                </dd>
              </div>
              <div>
                <dt>Expires</dt>
                <dd>{new Date(plan.expires_at).toLocaleTimeString()}</dd>
              </div>
              {plan.proposed_writes.map((write, index) => (
                <div key={`${write.operation}-technical-${index}`}>
                  <dt>
                    <code>{write.operation}</code>
                  </dt>
                  <dd>{write.target}</dd>
                </div>
              ))}
            </dl>
          </Collapsible.DefaultPanel>
        </Collapsible.Root>
      </div>
    </div>
  );
}

type EmailPlanConflict = EmailProvisionPlan['conflicts'][number];

type CloudflareRouteReplacement = {
  address: string;
  currentDestination: string;
  targetDestination: string;
};

export function cloudflareRouteReplacements(
  plan: EmailProvisionPlan,
): CloudflareRouteReplacement[] {
  return plan.conflicts
    .filter(
      (conflict) =>
        conflict.code === 'cloudflare_address_rule_conflict' &&
        conflict.details?.resolution === 'replace_existing_route',
    )
    .map((conflict) => {
      const currentAction =
        typeof conflict.details?.current_action_type === 'string'
          ? conflict.details.current_action_type
          : null;
      const currentTarget =
        typeof conflict.details?.current_destination === 'string'
          ? conflict.details.current_destination
          : 'Existing Cloudflare destination';
      const currentState = conflict.details?.current_enabled === false ? ' (disabled)' : '';
      return {
        address:
          typeof conflict.details?.address === 'string' ? conflict.details.address : plan.address,
        currentDestination: `${currentAction ? `${currentAction} → ` : ''}${currentTarget}${currentState}`,
        targetDestination:
          typeof conflict.details?.target_destination === 'string'
            ? conflict.details.target_destination
            : 'Arcops-managed Worker',
      };
    });
}

export function emailPlanBlockingConflicts(plan: EmailProvisionPlan): EmailPlanConflict[] {
  return plan.conflicts.filter(
    (conflict) =>
      !(
        conflict.code === 'cloudflare_address_rule_conflict' &&
        conflict.details?.resolution === 'replace_existing_route'
      ),
  );
}

function emailConflictPresentation(conflict: EmailPlanConflict): {
  title: string;
  description: string;
} {
  if (conflict.code === 'resend_existing_mx_conflict') {
    return {
      title: 'This domain already receives mail elsewhere',
      description:
        'Receiving with Resend would replace the domain’s current mail destination. Keep the current provider or use a dedicated receiving subdomain.',
    };
  }
  if (conflict.code === 'resend_webhook_secret_unavailable') {
    return {
      title: 'The existing Resend webhook cannot be reused',
      description:
        'Remove the webhook with this Arcops endpoint in Resend, then review the setup again so Arcops can create a managed webhook.',
    };
  }
  if (conflict.code === 'cloudflare_duplicate_address_rules') {
    return {
      title: 'More than one Cloudflare rule uses this address',
      description: 'Keep one rule for this address in Cloudflare, then review the setup again.',
    };
  }
  if (conflict.code === 'cloudflare_address_rule_complex_conflict') {
    return {
      title: 'This Cloudflare route has additional behavior',
      description:
        'Arcops will not replace a rule with multiple matchers, actions, or destinations. Simplify that address rule in Cloudflare, then review setup again.',
    };
  }
  if (conflict.code === 'cloudflare_existing_mx_conflict') {
    return {
      title: 'This domain has mail records outside Cloudflare',
      description:
        'Arcops will not replace non-Cloudflare MX records automatically. Remove the conflicting records or use another receiving domain.',
    };
  }
  return { title: 'Provider setup needs attention', description: conflict.message };
}

function emailPlanReviewCopy(plan: EmailProvisionPlan): { title: string; description: string } {
  if (emailPlanBlockingConflicts(plan).length > 0) {
    return {
      title: 'Resolve these items before setup',
      description: 'Arcops has not changed the provider or DNS configuration.',
    };
  }
  if (cloudflareRouteReplacements(plan).length > 0) {
    return {
      title: 'Replace the existing email route',
      description: 'Review the destination change before Arcops updates the Cloudflare rule.',
    };
  }
  if (plan.provider === 'resend') {
    const createsDomain = plan.proposed_writes.some(
      (write) => write.operation === 'resend.domain.create',
    );
    if (createsDomain) {
      return {
        title: 'Create the Resend setup',
        description:
          'Arcops will create the domain and managed webhook. Required DNS records will appear after setup.',
      };
    }
    if (plan.dns_records.some((record) => record.status !== 'present')) {
      return {
        title: 'Complete Resend DNS setup',
        description:
          'The provider resources are ready. Add the required DNS records before checking the connection again.',
      };
    }
    return {
      title: 'Finish the Resend connection',
      description: 'Review the remaining provider changes before Arcops applies them.',
    };
  }
  return {
    title: 'Finish the Cloudflare connection',
    description: 'Review the Worker and routing changes before Arcops applies them.',
  };
}

export function emailPlanApplyLabel(plan: EmailProvisionPlan): string {
  if (cloudflareRouteReplacements(plan).length > 0) return 'Replace existing route';
  if (
    plan.provider === 'resend' &&
    plan.proposed_writes.some((write) => write.operation === 'resend.domain.create')
  ) {
    return 'Create Resend setup';
  }
  if (plan.proposed_writes.length === 0) return 'Save configuration';
  return 'Apply changes';
}

function emailPlanOperationLabel(operation: string): string {
  if (operation === 'cloudflare.worker.upsert') return 'Deploy managed Worker';
  if (operation === 'cloudflare.worker.secret.upsert') return 'Secure Worker delivery';
  if (operation === 'cloudflare.email_routing.rule.create') return 'Create email route';
  if (operation === 'cloudflare.email_routing.rule.update') return 'Replace email route';
  if (operation === 'cloudflare.email_routing.rule.disable') return 'Stop delivering this address';
  if (operation === 'cloudflare.email_routing.enable') return 'Enable Email Routing';
  if (operation === 'cloudflare.email_routing.subaddress.enable') return 'Enable plus addressing';
  const normalized = operation.toLowerCase();
  if (normalized.includes('webhook') && normalized.includes('create'))
    return 'Create provider webhook';
  if (
    normalized.includes('webhook') &&
    (normalized.includes('update') || normalized.includes('rotate'))
  )
    return 'Update provider webhook';
  if (normalized.includes('domain') && normalized.includes('create'))
    return 'Create provider domain';
  if (normalized.includes('domain')) return 'Update provider domain';
  if (normalized.includes('worker') && normalized.includes('create')) return 'Create email worker';
  if (normalized.includes('worker')) return 'Update email worker';
  if (normalized.includes('route') && normalized.includes('create')) return 'Create email route';
  if (normalized.includes('route')) return 'Update email route';
  if (normalized.includes('dns')) return 'Update DNS configuration';
  return 'Update provider configuration';
}

function emailPlanOperationDescription(
  plan: EmailProvisionPlan,
  operation: string,
  target?: string,
): string {
  if (operation === 'cloudflare.worker.upsert')
    return 'Create the managed Worker that delivers inbound messages to Arcops.';
  if (operation === 'cloudflare.worker.secret.upsert')
    return 'Secure delivery between the managed Worker and Arcops.';
  if (operation === 'cloudflare.email_routing.rule.create')
    return `Route ${target ?? plan.address} to the managed Worker.`;
  if (operation === 'cloudflare.email_routing.rule.update')
    return `Update the existing ${target ?? plan.address} route to use the managed Worker.`;
  if (operation === 'cloudflare.email_routing.rule.disable')
    return `Stop delivering ${target ?? plan.address} to the Site Inbox. The rule stays in Cloudflare so it can be re-enabled later.`;
  if (operation === 'cloudflare.email_routing.enable')
    return `Enable Cloudflare Email Routing for ${plan.domain}.`;
  if (operation === 'cloudflare.email_routing.subaddress.enable')
    return `Let addresses such as support+tag@${plan.domain} match their configured base address while preserving the original recipient.`;
  if (operation === 'resend.domain.create')
    return `Add ${plan.domain} to Resend for ${plan.direction === 'send' ? 'sending' : 'receiving'}.`;
  if (operation === 'resend.domain.update')
    return `Enable ${plan.direction === 'send' ? 'sending' : 'receiving'} on the existing Resend domain.`;
  if (operation === 'resend.domain.verify') return 'Ask Resend to verify the domain configuration.';
  if (operation === 'resend.webhook.create')
    return 'Create the managed webhook that reports email activity to Arcops.';
  if (operation === 'resend.webhook.update')
    return 'Update the managed webhook events and enable delivery.';
  if (operation === 'arcops.webhook_secret.store')
    return 'Store the webhook signing secret for verified event delivery.';
  return 'Apply the required provider configuration.';
}
