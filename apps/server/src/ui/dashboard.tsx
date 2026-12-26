import { Badge } from '@cloudflare/kumo/components/badge';
import { Banner } from '@cloudflare/kumo/components/banner';
import { Button } from '@cloudflare/kumo/components/button';
import { LayerCard } from '@cloudflare/kumo/components/layer-card';
import { InfoIcon } from '@phosphor-icons/react';

import { metricDefinition, type MetricId } from '@/lib/metrics/definitions';

type DashboardMetricProps = {
  label: string;
  value: string;
  detail?: string;
  tone?: 'neutral' | 'positive' | 'warning';
  onClick?: () => void;
  /** Registry id; when set the label carries the rule behind the number. */
  definitionId?: MetricId;
};

export function DashboardPageHeader({
  title,
  description,
  action,
}: {
  title: string;
  description?: string;
  action?: React.ReactNode;
}) {
  return (
    <header className="arcops-dashboard-page-header">
      <div>
        <h1>{title}</h1>
        {description && <p>{description}</p>}
      </div>
      {action}
    </header>
  );
}

export function DashboardMetric({
  label,
  value,
  detail,
  tone = 'neutral',
  onClick,
  definitionId,
}: DashboardMetricProps) {
  const definition = definitionId ? metricDefinition(definitionId) : null;
  const definitionTitle = definition
    ? [definition.rule, definition.window, `Source: ${definition.source}`, definition.conflict]
        .filter(Boolean)
        .join('\n\n')
    : undefined;
  const content = (
    <>
      <div className="dashboard-metric-label">
        {label}
        {definition && (
          <span
            className="dashboard-metric-definition"
            title={definitionTitle}
            aria-label={`${definition.label} definition`}
            role="img"
          >
            <InfoIcon aria-hidden="true" />
          </span>
        )}
      </div>
      <div className="dashboard-metric-value">{value}</div>
      {detail && <div className={`dashboard-metric-detail dashboard-tone-${tone}`}>{detail}</div>}
    </>
  );
  if (onClick) {
    return (
      <button
        type="button"
        className="dashboard-metric dashboard-metric-button arcops-dashboard-metric"
        onClick={onClick}
      >
        {content}
      </button>
    );
  }
  return <section className="dashboard-metric arcops-dashboard-metric">{content}</section>;
}

export function DashboardPanel({
  title,
  description,
  action,
  headingLevel = 2,
  className,
  children,
}: {
  title?: string;
  description?: string;
  action?: React.ReactNode;
  headingLevel?: 1 | 2;
  className?: string;
  children: React.ReactNode;
}) {
  const hasHeader = Boolean(title || description || action);
  const Heading = headingLevel === 1 ? 'h1' : 'h2';
  return (
    <LayerCard
      className={`dashboard-panel arcops-dashboard-panel${className ? ` ${className}` : ''}`}
      render={<section />}
    >
      {hasHeader && (
        <header className="dashboard-panel-head">
          <div>
            {title && <Heading>{title}</Heading>}
            {description && <p>{description}</p>}
          </div>
          {action}
        </header>
      )}
      <div className="dashboard-panel-body">{children}</div>
    </LayerCard>
  );
}

export function DashboardLoading({
  title,
  description,
  metrics = 4,
  panels = 1,
  showHeader = true,
  toolbar = false,
}: {
  title: string;
  description?: string;
  metrics?: number;
  panels?: number;
  showHeader?: boolean;
  toolbar?: boolean;
}) {
  return (
    <div className="site-dashboard" aria-label={`Loading ${title}`} aria-busy="true">
      {showHeader && <DashboardPageHeader title={title} description={description} />}
      {toolbar && (
        <div className="arcops-dashboard-local-toolbar" aria-hidden="true">
          <div className="skeleton arcops-dashboard-loading-action" />
        </div>
      )}
      {metrics > 0 && (
        <div className={`dashboard-metrics${metrics === 6 ? ' dashboard-metrics-six' : ''}`}>
          {Array.from({ length: metrics }, (_, index) => (
            <section className="dashboard-metric arcops-dashboard-metric" key={index}>
              <div className="skeleton skeleton-label" />
              <div className="skeleton skeleton-value" />
              <div className="skeleton skeleton-detail" />
            </section>
          ))}
        </div>
      )}
      {Array.from({ length: panels }, (_, index) => (
        <LayerCard
          className="dashboard-panel arcops-dashboard-panel arcops-dashboard-loading-panel"
          render={<section />}
          key={index}
        >
          <div className="skeleton skeleton-title" />
          <div className="skeleton skeleton-chart" />
        </LayerCard>
      ))}
    </div>
  );
}

export function PeriodBadge({ children }: { children: React.ReactNode }) {
  return <Badge variant="neutral">{children}</Badge>;
}

export function DashboardError({
  title,
  error,
  onRetry,
}: {
  title: string;
  error?: unknown;
  onRetry?: () => void;
}) {
  return (
    <Banner
      className="dashboard-inline-state arcops-dashboard-error"
      variant="error"
      size="sm"
      title={title}
      description={
        error != null ? (error instanceof Error ? error.message : String(error)) : undefined
      }
      action={
        onRetry ? (
          <Button variant="secondary" size="sm" type="button" onClick={onRetry}>
            Try again
          </Button>
        ) : undefined
      }
    />
  );
}

/**
 * What a panel shows when it has nothing to measure.
 *
 * A window with no data is not a measurement of zero: rendering "0 sessions"
 * next to "no tracker activity yet" tells the reader that we measured and found
 * nothing, when the truth is that nothing arrived to measure. So a panel in this
 * state replaces its metrics with the state itself plus the way out of it, and
 * the copy has to distinguish "the source is silent" from "the source is fine,
 * this range is quiet".
 */
export function DashboardStateNotice({
  title,
  body,
  detail,
  action,
}: {
  title: string;
  body: string;
  detail?: string;
  action?: React.ReactNode;
}) {
  return (
    <section className="dashboard-state-notice">
      <div>
        <strong>{title}</strong>
        <p>{body}</p>
        {detail && <small>{detail}</small>}
      </div>
      {action}
    </section>
  );
}
