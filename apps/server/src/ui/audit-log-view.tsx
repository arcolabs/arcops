import { useEffect, useMemo, useRef, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Button } from '@cloudflare/kumo/components/button';
import { Input } from '@cloudflare/kumo/components/input';
import { Select } from '@cloudflare/kumo/components/select';

import { DashboardError, DashboardLoading, DashboardPanel } from '@/ui/dashboard';
import {
  workspaceAuditEventsQueryOptions,
  type AuditEvent,
  type AuditEventsFilters,
} from '@/ui/query-options';
import {
  auditActionLabel,
  auditActionOptions,
  auditActorLabel,
  auditFilterError,
  auditReadErrorMessage,
  auditSubjectLabel,
  mergeAuditEventPages,
} from './audit-log';

export function AuditLogView({
  workspaceId,
  sites,
  filters,
  onFiltersChange,
}: {
  workspaceId: string;
  sites: Array<{ id: number; name: string }>;
  filters: Omit<AuditEventsFilters, 'beforeId'>;
  onFiltersChange: (filters: Omit<AuditEventsFilters, 'beforeId'>) => void;
}) {
  const [cursor, setCursor] = useState<number | undefined>(undefined);
  const [pages, setPages] = useState<AuditEvent[][]>([]);
  const appliedPage = useRef<string | undefined>(undefined);
  const filterKey = JSON.stringify(filters);
  const query = useQuery({
    ...workspaceAuditEventsQueryOptions(workspaceId, { ...filters, beforeId: cursor }),
    enabled: Boolean(workspaceId),
  });
  useEffect(() => {
    setCursor(undefined);
    setPages([]);
    appliedPage.current = undefined;
  }, [filterKey]);
  useEffect(() => {
    if (!query.data) return;
    const pageKey = `${filterKey}:${cursor ?? 'first'}`;
    if (appliedPage.current === pageKey) return;
    appliedPage.current = pageKey;
    setPages((current) => [...current, query.data.events]);
  }, [cursor, filterKey, query.data]);

  const events = useMemo(() => mergeAuditEventPages(pages), [pages]);
  // The options travel with the read: the server returns the actions present in
  // this scope, so the filter cannot fall behind the vocabulary.
  const actionOptions = useMemo(
    () => auditActionOptions(query.data?.actions ?? [], filters.action),
    [query.data?.actions, filters.action],
  );
  const filterError = auditFilterError(query.error);
  const readError = auditReadErrorMessage(query.error, filters.siteId !== undefined);
  const update = (patch: Partial<Omit<AuditEventsFilters, 'beforeId'>>) =>
    onFiltersChange({ ...filters, ...patch });

  if (query.isPending && pages.length === 0) {
    return (
      <DashboardLoading
        title="Activity"
        description="Every recorded action in this workspace: what happened, who did it, and when."
        metrics={0}
        showHeader={false}
      />
    );
  }
  if (query.isError && pages.length === 0) {
    return (
      <DashboardError
        title="Activity is unavailable"
        error={readError ?? query.error}
        onRetry={() => void query.refetch()}
      />
    );
  }
  const nextCursor = query.data?.next_cursor;
  return (
    <div className="settings-dashboard arcops-settings-dashboard">
      {/* The route layout owns the page-level header; this panel is content
          only, so the title is never rendered twice. */}
      <DashboardPanel>
        <div className="arcops-filter-bar">
          <div className="arcops-filter-field arcops-filter-field-grow">
            <Input
              id="audit-filter-actor"
              label="Actor"
              value={filters.actor ?? ''}
              placeholder="user: or employee:"
              onChange={(event) => update({ actor: event.target.value || undefined })}
            />
          </div>
          <div className="arcops-filter-field">
            <Select<string>
              label="Action"
              value={filters.action ?? ''}
              items={actionOptions}
              onValueChange={(value) => update({ action: value || undefined })}
            />
          </div>
          <div className="arcops-filter-field">
            <Input
              id="audit-filter-from"
              label="From"
              type="date"
              value={filters.from ?? ''}
              onChange={(event) => update({ from: event.target.value || undefined })}
            />
          </div>
          <div className="arcops-filter-field">
            <Input
              id="audit-filter-to"
              label="To"
              type="date"
              value={filters.to ?? ''}
              onChange={(event) => update({ to: event.target.value || undefined })}
            />
          </div>
          <div className="arcops-filter-field">
            <Select<string>
              label="Product"
              value={filters.siteId ? String(filters.siteId) : ''}
              items={[
                { value: '', label: 'All products' },
                ...sites.map((site) => ({ value: String(site.id), label: site.name })),
              ]}
              onValueChange={(value) => update({ siteId: value ? Number(value) : undefined })}
            />
          </div>
        </div>
        {filterError && (
          <div className="form-error" role="alert">
            Date range: {filterError}
          </div>
        )}
        {events.length === 0 ? (
          <p className="state">No events match the filters.</p>
        ) : (
          <div className="arcops-data-table">
            <table>
              <thead>
                <tr>
                  <th>When</th>
                  <th>Actor</th>
                  <th>Action</th>
                  <th>Subject</th>
                </tr>
              </thead>
              <tbody>
                {events.map((event) => (
                  <tr key={event.eventUid}>
                    <td>{new Date(event.occurredAt).toLocaleString()}</td>
                    <td>{auditActorLabel(event.actor)}</td>
                    <td>{auditActionLabel(event.action)}</td>
                    <td>{auditSubjectLabel(event, sites)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        {nextCursor !== null && nextCursor !== undefined && (
          <Button
            type="button"
            variant="secondary"
            loading={query.isFetching}
            disabled={query.isFetching}
            onClick={() => setCursor(nextCursor)}
          >
            Load more
          </Button>
        )}
        {query.isError && pages.length > 0 && (
          <div className="form-error" role="alert">
            {query.error.message}
          </div>
        )}
      </DashboardPanel>
    </div>
  );
}
