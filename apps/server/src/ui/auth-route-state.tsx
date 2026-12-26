import type { ReactNode } from 'react';

import { AppShellLoading } from '@/ui/loading-states';
import { ArcopsWordmark } from '@/ui/logo';

export function AuthRouteFrame({
  title,
  description,
  busy = false,
  children,
}: {
  title: string;
  description?: string;
  busy?: boolean;
  children?: ReactNode;
}) {
  return (
    <main className="ob-account-page">
      <section
        className="ob-account-card"
        aria-busy={busy || undefined}
        aria-live={busy ? 'polite' : undefined}
      >
        <ArcopsWordmark className="lg-brand" />
        <h1>{title}</h1>
        {description && <p>{description}</p>}
        {children}
      </section>
    </main>
  );
}

export function AuthRouteLoading({
  title,
  description,
  workspaceRows = 0,
}: {
  title: string;
  description?: string;
  workspaceRows?: number;
}) {
  if (workspaceRows === 0) {
    return <AppShellLoading />;
  }
  return (
    <AuthRouteFrame title={title} description={description} busy>
      <div className="ob-workspaces" aria-hidden="true">
        {Array.from({ length: workspaceRows }, (_, index) => (
          <div className="skeleton auth-workspace-skeleton" key={index} />
        ))}
      </div>
    </AuthRouteFrame>
  );
}

export function AuthRouteError({
  title,
  message,
  retrying,
  onRetry,
}: {
  title: string;
  message: string;
  retrying: boolean;
  onRetry: () => void;
}) {
  return (
    <AuthRouteFrame title={title} description={message}>
      <button
        className="btn btn-primary btn-block"
        type="button"
        disabled={retrying}
        onClick={onRetry}
      >
        {retrying ? 'Trying again…' : 'Try again'}
      </button>
    </AuthRouteFrame>
  );
}
