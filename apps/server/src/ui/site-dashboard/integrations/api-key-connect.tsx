import { useState } from 'react';
import { Button } from '@cloudflare/kumo/components/button';
import { Input } from '@cloudflare/kumo/components/input';
import { ArrowSquareOutIcon } from '@phosphor-icons/react';

// Inline API-key grant creation on the product surface (S4): pasting the key
// once creates the workspace grant, after which the provider's existing
// binding flow continues without a workspace-settings detour.
export function ApiKeyConnect({
  id,
  heading,
  hint,
  helpHref,
  helpLabel,
  fieldLabel,
  placeholder,
  submitLabel = 'Save and continue',
  pending,
  error,
  onSubmit,
}: {
  id: string;
  heading: string;
  hint: string;
  helpHref: string;
  helpLabel: string;
  fieldLabel: string;
  placeholder: string;
  submitLabel?: string;
  pending: boolean;
  error: Error | null;
  onSubmit: (token: string) => void;
}) {
  const [token, setToken] = useState('');
  return (
    <section className="arcops-api-key-connect" aria-label={heading}>
      <div className="arcops-api-key-connect-heading">
        <strong>{heading}</strong>
        <span>
          {hint}{' '}
          <a className="arcops-gsc-ext-link" href={helpHref} target="_blank" rel="noreferrer">
            {helpLabel} <ArrowSquareOutIcon size={12} aria-hidden="true" />
          </a>
        </span>
      </div>
      <form
        onSubmit={(event) => {
          event.preventDefault();
          onSubmit(token.trim());
        }}
      >
        <Input
          id={id}
          label={fieldLabel}
          type="password"
          value={token}
          autoComplete="off"
          passwordManagerIgnore
          placeholder={placeholder}
          onChange={(event) => setToken(event.target.value)}
        />
        <div className="arcops-api-key-connect-actions">
          {error && (
            <span className="arcops-integration-error" role="alert">
              {error.message}
            </span>
          )}
          <Button variant="primary" type="submit" loading={pending} disabled={!token.trim()}>
            {submitLabel}
          </Button>
        </div>
      </form>
    </section>
  );
}
