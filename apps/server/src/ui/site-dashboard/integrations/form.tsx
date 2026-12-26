import type { ReactNode } from 'react';
import { Button } from '@cloudflare/kumo/components/button';
import { Input } from '@cloudflare/kumo/components/input';

export type IntegrationField = {
  id: string;
  label: string;
  value: string;
  initialValue?: string;
  setValue: (value: string) => void;
  placeholder: string;
  secret?: boolean;
};

export function IntegrationForm({
  status,
  fields,
  saving,
  error,
  onSave,
  action,
}: {
  status: string;
  fields: IntegrationField[];
  saving: boolean;
  error: Error | null;
  onSave: () => void;
  action?: ReactNode;
}) {
  const hasChanges = fields.some((field) => field.value.trim() !== (field.initialValue ?? ''));
  return (
    <form
      className="arcops-integration-form"
      onSubmit={(event) => {
        event.preventDefault();
        onSave();
      }}
    >
      <p className="arcops-integration-status">{status}</p>
      <div className="arcops-integration-fields">
        {fields.map((field) => (
          <Input
            key={field.id}
            id={field.id}
            label={field.label}
            value={field.value}
            type={field.secret ? 'password' : 'text'}
            autoComplete="off"
            passwordManagerIgnore={field.secret}
            placeholder={field.placeholder}
            onChange={(event) => field.setValue(event.target.value)}
          />
        ))}
      </div>
      <div className="arcops-integration-actions">
        {action}
        {error && (
          <span className="arcops-integration-error" role="alert">
            {error.message}
          </span>
        )}
        <Button variant="primary" type="submit" loading={saving} disabled={saving || !hasChanges}>
          Save integration
        </Button>
      </div>
    </form>
  );
}

export function FormInput({
  id,
  label,
  value,
  setValue,
  placeholder,
  type = 'text',
}: {
  id: string;
  label: string;
  value: string;
  setValue: (value: string) => void;
  placeholder?: string;
  type?: string;
}) {
  return (
    <Input
      id={id}
      label={label}
      type={type}
      value={value}
      onChange={(event) => setValue(event.target.value)}
      placeholder={placeholder}
    />
  );
}

export function SaveRow({
  mutation,
  label,
  disabled = false,
}: {
  mutation: { isPending: boolean; isError: boolean; error: Error | null; mutate: () => void };
  label: string;
  disabled?: boolean;
}) {
  return (
    <div className="settings-save">
      {mutation.isError && <span className="form-error">{mutation.error?.message}</span>}
      <Button
        variant="primary"
        type="submit"
        loading={mutation.isPending}
        disabled={disabled || mutation.isPending}
      >
        {label}
      </Button>
    </div>
  );
}
