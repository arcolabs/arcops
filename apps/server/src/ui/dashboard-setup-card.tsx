import { useQuery } from '@tanstack/react-query';
import { Button, LinkButton } from '@cloudflare/kumo/components/button';
import { GithubLogoIcon } from '@phosphor-icons/react';
import { SiGooglesearchconsole } from 'react-icons/si';
import type { CSSProperties } from 'react';
import { useEffect, useState } from 'react';

import { ArcopsMark } from '@/ui/logo';
import { ConnectorConsentDialog, githubConsentContent } from '@/ui/connector-consent-dialog';
import { openGithubInstallPopup } from '@/ui/github-install';
import { apiFetch } from '@/ui/query-request';
import {
  siteGscDoctorQueryOptions,
  siteIntegrationReadbackQueryOptions,
  sitesQueryOptions,
} from '@/ui/query-options';
import { useWorkspaceRoute } from '@/ui/workspace-route';

type SetupProvider = 'github' | 'google-search-console' | 'arcops-tracker';

type SetupStep = {
  id: SetupProvider;
  title: string;
  description: string;
  complete: boolean;
};

function SetupProviderMark({ provider }: { provider: SetupProvider | 'arcops' }) {
  if (provider === 'github') {
    return <GithubLogoIcon aria-hidden="true" />;
  }
  if (provider === 'google-search-console') {
    return <SiGooglesearchconsole className="arcops-brand-mark-google" aria-hidden="true" />;
  }
  return <ArcopsMark title={provider === 'arcops-tracker' ? 'Arcops Tracker' : 'Arcops'} />;
}

export function DashboardSetupCard({
  workspaceId,
  siteId,
}: {
  workspaceId: string;
  siteId: number;
}) {
  const route = useWorkspaceRoute();
  const [repairing, setRepairing] = useState(false);
  const integrationReadback = useQuery({
    ...siteIntegrationReadbackQueryOptions(workspaceId, siteId),
    enabled: Boolean(workspaceId && siteId),
    refetchInterval: repairing ? 3_000 : false,
  });
  const gscDoctor = useQuery({
    ...siteGscDoctorQueryOptions(workspaceId, siteId),
    enabled: Boolean(workspaceId && siteId),
  });
  const siteInventory = useQuery({
    ...sitesQueryOptions(workspaceId, false),
    enabled: Boolean(workspaceId),
  });

  const site = siteInventory.data?.sites.find((candidate) => candidate.id === siteId);
  const github = integrationReadback.data?.items.find((item) => item.provider === 'github');
  // L4 repair: the connection was set up before but is now broken. Surface it
  // ahead of every other setup step and repair in place.
  const githubBroken = Boolean(
    github &&
    github.binding_status !== 'unconfigured' &&
    (github.grant_status === 'reconnect_required' ||
      github.grant_status === 'disconnected' ||
      github.grant_status === 'error' ||
      github.binding_status === 'error' ||
      github.binding_status === 'disabled' ||
      github.health.status === 'fail' ||
      github.coverage.permission_lost),
  );
  const [repairConsentOpen, setRepairConsentOpen] = useState(false);

  const repairGithub = async () => {
    if (repairing) return;
    setRepairing(true);
    try {
      const { url } = await apiFetch<{ url: string }>('/api/github/connections/connect', {
        method: 'POST',
        body: JSON.stringify({
          site_id: siteId,
          // Pre-selects the same GitHub account as the broken connection.
          ...(github?.grant_uid ? { resume_connection_uid: github.grant_uid } : {}),
        }),
      });
      openGithubInstallPopup(url);
    } catch {
      setRepairing(false);
    }
  };
  useEffect(() => {
    if (!repairing) return;
    if (
      github &&
      github.binding_status === 'active' &&
      !github.coverage.permission_lost &&
      github.health.status !== 'fail'
    ) {
      setRepairing(false);
      setRepairConsentOpen(false);
    }
  }, [repairing, github]);
  const steps: SetupStep[] = [
    {
      id: 'github',
      title: 'Connect GitHub',
      description:
        'Ship your first page change — prepared by your Employee, approved by you, verified live.',
      complete: Boolean(github && github.binding_status !== 'unconfigured'),
    },
    {
      id: 'google-search-console',
      title: 'Connect Search Console',
      description: 'See which queries and pages Google actually shows.',
      complete: Boolean(gscDoctor.data && gscDoctor.data.effective_route.source !== 'none'),
    },
    {
      id: 'arcops-tracker',
      title: 'Install Arcops Tracker',
      description: 'Know which search visitors become signups and revenue.',
      complete: Boolean(site?.last_event_at),
    },
  ];
  const completed = steps.filter((step) => step.complete).length;
  const current = steps.find((step) => !step.complete) ?? null;
  const pending = integrationReadback.isPending || gscDoctor.isPending || siteInventory.isPending;
  const failed = integrationReadback.isError || gscDoctor.isError || siteInventory.isError;

  if (!pending && !failed && !current && !githubBroken) return null;

  if (githubBroken && !pending && !failed) {
    return (
      <aside className="arcops-dashboard-setup" aria-labelledby="arcops-dashboard-setup-title">
        <div className="arcops-dashboard-setup-banner">
          <div className="arcops-dashboard-setup-mark" aria-hidden="true">
            <SetupProviderMark provider="github" />
          </div>
        </div>
        <div className="arcops-dashboard-setup-copy">
          <div className="arcops-dashboard-setup-heading">
            <strong id="arcops-dashboard-setup-title">Reconnect GitHub</strong>
            <div className="arcops-dashboard-setup-action">
              <Button
                variant="primary"
                size="sm"
                type="button"
                disabled={repairing}
                onClick={() => setRepairConsentOpen(true)}
              >
                {repairing ? 'Reconnecting…' : 'Reconnect'}
              </Button>
            </div>
          </div>
          <p>
            The repository connection needs attention — reconnect to keep shipping verified page
            changes. Everything you configured is still here.
          </p>
        </div>
        <ConnectorConsentDialog
          icon={<GithubLogoIcon size={14} weight="fill" />}
          open={repairConsentOpen}
          pending={repairing}
          content={githubConsentContent(
            'The repository connection was interrupted. Reconnect to keep shipping verified page changes — your binding and page mappings are still here.',
          )}
          onOpenChange={setRepairConsentOpen}
          onContinue={() => {
            void repairGithub();
          }}
        />
      </aside>
    );
  }

  const retry = () => {
    void Promise.all([integrationReadback.refetch(), gscDoctor.refetch(), siteInventory.refetch()]);
  };

  return (
    <aside className="arcops-dashboard-setup" aria-labelledby="arcops-dashboard-setup-title">
      <div className="arcops-dashboard-setup-banner">
        <div
          className="arcops-dashboard-setup-mark"
          aria-hidden={pending || failed ? undefined : true}
        >
          <SetupProviderMark provider={pending || failed ? 'arcops' : (current?.id ?? 'arcops')} />
        </div>
      </div>

      <div className="arcops-dashboard-setup-copy">
        <div className="arcops-dashboard-setup-heading">
          <strong id="arcops-dashboard-setup-title">
            {failed ? 'Finish setup' : pending ? 'Checking setup' : current?.title}
          </strong>
          <div className="arcops-dashboard-setup-action">
            {failed ? (
              <Button variant="primary" size="sm" type="button" onClick={retry}>
                Retry
              </Button>
            ) : !pending && current ? (
              <Button
                variant="primary"
                size="sm"
                type="button"
                onClick={() => route.onOpenConnectAppsModal?.()}
              >
                Connect
              </Button>
            ) : null}
          </div>
        </div>
        <p>
          {failed
            ? 'Connection status is temporarily unavailable.'
            : pending
              ? 'Checking GitHub, Search Console, and Tracker.'
              : current?.description}
        </p>
        {!pending && !failed && (
          <div className="arcops-dashboard-setup-progress">
            <span
              className="arcops-dashboard-setup-ring"
              style={{ '--setup-progress': completed } as CSSProperties}
              aria-hidden="true"
            />
            <span>{completed} of 3 capabilities live</span>
          </div>
        )}
      </div>
    </aside>
  );
}
