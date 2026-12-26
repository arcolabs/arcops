import { ClipboardText } from '@cloudflare/kumo/components/clipboard-text';

import { IntegrationStatus } from '@/ui/integration-status';
import { type EmailProvisionPlan } from '@/ui/query-options';

export function EmailDnsRecords({
  provider,
  records,
  applied = false,
}: {
  provider: EmailProvisionPlan['provider'];
  records: EmailProvisionPlan['dns_records'];
  applied?: boolean;
}) {
  const required = records.some((record) => record.status !== 'present');
  return (
    <div className="arcops-email-plan-section">
      <h5>
        {required && provider === 'resend'
          ? 'DNS records to add'
          : provider === 'cloudflare_email'
            ? 'Cloudflare DNS records'
            : 'DNS records'}
      </h5>
      {records.length === 0 ? (
        <p>
          {provider === 'resend'
            ? 'Resend will provide the required DNS records after Arcops creates the domain.'
            : 'No DNS changes are required for this setup.'}
        </p>
      ) : (
        <>
          <p>
            {required
              ? provider === 'resend'
                ? 'Add these records where this domain’s DNS is managed. Arcops will not change DNS for a Resend connection; return here afterward and check DNS.'
                : applied
                  ? 'Cloudflare has not confirmed Email Routing as ready yet. Check DNS again shortly; if it remains pending, finish domain onboarding in Cloudflare Email Routing.'
                  : 'Arcops will request the required Cloudflare Email Routing records when you apply this setup.'
              : 'All required records are present.'}
          </p>
          <div className="arcops-email-dns-table" role="table" aria-label="Email DNS records">
            <div className="arcops-email-dns-header" role="row">
              <span role="columnheader">Status</span>
              <span role="columnheader">Type</span>
              <span role="columnheader">Name</span>
              <span role="columnheader">Value</span>
              <span role="columnheader">Priority</span>
            </div>
            {records.map((record, index) => (
              <div
                className="arcops-email-dns-row"
                role="row"
                key={`${record.type}-${record.name}-${index}`}
              >
                <span role="cell">
                  <IntegrationStatus
                    variant={
                      record.status === 'present'
                        ? 'success'
                        : record.status === 'conflict'
                          ? 'error'
                          : 'warning'
                    }
                    label={
                      record.status === 'present'
                        ? 'Present'
                        : record.status === 'conflict'
                          ? 'Conflict'
                          : 'Required'
                    }
                  />
                </span>
                <code role="cell">{record.type}</code>
                <div className="arcops-email-dns-copy" role="cell">
                  <span className="arcops-email-dns-mobile-label">Name</span>
                  <ClipboardText
                    text={record.name}
                    size="base"
                    tooltip={{ text: 'Copy DNS name', copiedText: 'DNS name copied' }}
                  />
                </div>
                <div className="arcops-email-dns-copy" role="cell">
                  <span className="arcops-email-dns-mobile-label">Value</span>
                  <ClipboardText
                    text={record.value}
                    size="base"
                    tooltip={{ text: 'Copy DNS value', copiedText: 'DNS value copied' }}
                  />
                </div>
                <span className="arcops-email-dns-priority" role="cell">
                  <span className="arcops-email-dns-mobile-label">Priority</span>
                  {record.priority != null ? record.priority : '—'}
                </span>
              </div>
            ))}
          </div>
        </>
      )}
    </div>
  );
}
