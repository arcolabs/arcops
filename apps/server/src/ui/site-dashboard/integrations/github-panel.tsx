import { useQuery } from '@tanstack/react-query';
import type { BadgeVariant } from '@cloudflare/kumo/components/badge';
import { GithubLogoIcon } from '@phosphor-icons/react';

import { GithubIntegrationPanel } from '@/ui/site-dashboard/github-integration';
import { siteGitSourceQueryOptions, githubSiteBindingQueryOptions } from '@/ui/query-options';
import { siteSourceReadiness } from '@/ui/site-source-readiness';

import { IntegrationCard } from './integration-card';

export function GithubProviderPanel({
  workspaceId,
  siteId,
  embedded = false,
}: {
  workspaceId: string;
  siteId: number;
  embedded?: boolean;
}) {
  const gitSource = useQuery({
    ...siteGitSourceQueryOptions(workspaceId, siteId),
    enabled: Boolean(workspaceId),
  });
  const githubBinding = useQuery({
    ...githubSiteBindingQueryOptions(workspaceId, siteId),
    enabled: Boolean(workspaceId),
  });
  const binding = githubBinding.data?.binding ?? null;
  const expectedRepositoryUrl = binding ? `${binding.repository.html_url}.git` : null;
  const sourceReady = siteSourceReadiness(
    gitSource.data?.source ?? null,
    expectedRepositoryUrl,
  ).ready;
  const bindingHealthy = Boolean(
    binding &&
    githubBinding.data?.app_available &&
    binding.installation_status === 'active' &&
    binding.binding_status === 'active',
  );
  const gitStatus: { variant: BadgeVariant; label: string } =
    gitSource.isPending || githubBinding.isPending
      ? { variant: 'neutral', label: 'Checking…' }
      : gitSource.isError || githubBinding.isError
        ? { variant: 'error', label: 'Unavailable' }
        : !binding
          ? { variant: 'neutral', label: 'Not connected' }
          : !bindingHealthy || (gitSource.data?.source && !binding.source_matches_binding)
            ? { variant: 'warning', label: 'Attention required' }
            : sourceReady
              ? { variant: 'success', label: 'Ready' }
              : { variant: 'neutral', label: 'In progress' };
  return (
    <div
      className={`arcops-kumo-content arcops-integration-provider-page${embedded ? ' is-embedded' : ''}`}
    >
      <div className="arcops-integration-detail">
        <IntegrationCard
          className="arcops-integration-card-wide"
          icon={<GithubLogoIcon aria-hidden="true" />}
          title="GitHub"
          description={
            binding
              ? 'The repository that owns this product’s pages, and the execution boundary derived from it.'
              : 'Install once for the Workspace, then bind this product to its repository and verification boundary.'
          }
          status={gitStatus}
        >
          <GithubIntegrationPanel
            workspaceId={workspaceId}
            siteId={siteId}
            source={gitSource.data?.source ?? null}
            sourcePending={gitSource.isPending}
            sourceError={gitSource.error}
            onRetrySource={() => void gitSource.refetch()}
            showWorkspaceLink
          />
        </IntegrationCard>
      </div>
    </div>
  );
}
