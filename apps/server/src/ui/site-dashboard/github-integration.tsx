import { useEffect, useMemo, useRef, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Button, buttonVariants } from '@cloudflare/kumo/components/button';
import { DropdownMenu } from '@cloudflare/kumo/components/dropdown';
import { Input } from '@cloudflare/kumo/components/input';
import { Select } from '@cloudflare/kumo/components/select';
import {
  ArrowSquareOutIcon,
  CheckCircleIcon,
  CheckIcon,
  CircleDashedIcon,
  ClockCountdownIcon,
  DotsThreeVerticalIcon,
  GithubLogoIcon,
} from '@phosphor-icons/react';

import { DashboardError } from '@/ui/dashboard';
import { formatRelative } from '@/ui/format';
import { suggestRepository } from '@/ui/site-dashboard/github-repo-suggest';
import { clearSetupIntent, readSetupIntent } from '@/ui/setup-intent';
import { ConnectorConsentDialog, githubConsentContent } from '@/ui/connector-consent-dialog';
import { siteSummaryQueryOptions } from '@/ui/query-options';
import { subscribeConnectorCompletion } from '@/ui/connector-popup';
import { openGithubInstallPopup } from '@/ui/github-install';
import { IntegrationStatus } from '@/ui/integration-status';
import { IntegrationActionLink } from '@/ui/integration-action';
import { useWorkspaceRoute } from '@/ui/workspace-route';
import { apiFetch } from '@/ui/query-request';
import {
  githubRepositoriesQueryOptions,
  githubSetupSuggestionQueryOptions,
  githubSiteBindingQueryOptions,
  githubWorkspaceConnectionsQueryOptions,
  identityGithubReposQueryOptions,
  siteGitSourceQueryOptions,
  type GithubSetupSuggestion,
  type GithubSiteBinding,
  type SiteGitSource,
} from '@/ui/query-options';
import { siteSourceReadiness } from '@/ui/site-source-readiness';
import { OrganicSourceMappingEditor } from '@/ui/site-dashboard/organic-source-mapping';

type GithubNotice = { connected: boolean; error: string | null };

function githubNoticeFromLocation(): GithubNotice {
  if (typeof window === 'undefined') return { connected: false, error: null };
  const params = new URLSearchParams(window.location.search);
  const notice = {
    connected: params.get('github_connected') === '1',
    error: params.get('github_error'),
  };
  if (notice.connected || notice.error) {
    params.delete('github_connected');
    params.delete('github_error');
    const search = params.toString();
    window.history.replaceState(
      window.history.state,
      '',
      `${window.location.pathname}${search ? `?${search}` : ''}${window.location.hash}`,
    );
  }
  // The callback landed inside the install popup: the original tab polls and
  // advances on its own, so this window can close itself. When the browser
  // refuses (not script-opened), the connected state below still reads fine.
  if (notice.connected && window.opener) window.close();
  return notice;
}

function managementUrl(binding: GithubSiteBinding): string {
  return binding.account.type === 'Organization'
    ? `https://github.com/organizations/${encodeURIComponent(binding.account.login)}/settings/installations`
    : 'https://github.com/settings/installations';
}

export function GithubIntegrationPanel({
  workspaceId,
  siteId,
  source,
  sourcePending,
  sourceError,
  onRetrySource,
  showWorkspaceLink = false,
}: {
  workspaceId: string;
  siteId: number;
  source: SiteGitSource | null;
  sourcePending: boolean;
  sourceError: Error | null;
  onRetrySource: () => void;
  // Settings/product surfaces expose the workspace-level account
  // back-office behind a Manage action; onboarding embeds stay focused on
  // the install journey and omit it.
  showWorkspaceLink?: boolean;
}) {
  const queryClient = useQueryClient();
  const route = useWorkspaceRoute();
  const [notice] = useState<GithubNotice>(githubNoticeFromLocation);
  const [selectedConnectionUid, setSelectedConnectionUid] = useState('');
  const [editingBinding, setEditingBinding] = useState(false);
  const [editingSource, setEditingSource] = useState(false);
  const [confirmDisconnect, setConfirmDisconnect] = useState(false);
  const [consentOpen, setConsentOpen] = useState(false);
  const [awaitingInstall, setAwaitingInstall] = useState(false);
  const connectionCountBeforeInstall = useRef(0);
  const probePollingDeadline = useRef(Date.now() + 22 * 60_000);
  const connections = useQuery({
    ...githubWorkspaceConnectionsQueryOptions(workspaceId),
    refetchInterval: awaitingInstall ? 3_000 : false,
  });
  const siteBinding = useQuery(githubSiteBindingQueryOptions(workspaceId, siteId));
  const activeConnections = useMemo(
    () =>
      connections.data?.connections.filter((connection) => connection.status === 'active') ?? [],
    [connections.data?.connections],
  );
  const repositories = useQuery({
    ...githubRepositoriesQueryOptions(workspaceId, selectedConnectionUid),
    enabled: Boolean(selectedConnectionUid),
  });
  const selectableRepositories = useMemo(
    () => repositories.data?.repositories.filter((repository) => !repository.archived) ?? [],
    [repositories.data?.repositories],
  );
  // Vercel-style ordering: most recently pushed first, name as tiebreak.
  const sortedRepositories = useMemo(
    () =>
      [...selectableRepositories].sort((a, b) => {
        const aTime = a.pushed_at ? Date.parse(a.pushed_at) : 0;
        const bTime = b.pushed_at ? Date.parse(b.pushed_at) : 0;
        if (aTime !== bTime) return bTime - aTime;
        return a.full_name.localeCompare(b.full_name);
      }),
    [selectableRepositories],
  );
  // Installations can expose hundreds of repositories; never render them
  // all. Filter as you type and cap the visible window.
  const REPO_WINDOW = 8;
  const [repoQuery, setRepoQuery] = useState('');
  const filteredRepositories = useMemo(() => {
    const query = repoQuery.trim().toLowerCase();
    if (!query) return sortedRepositories;
    return sortedRepositories.filter((repository) =>
      repository.full_name.toLowerCase().includes(query),
    );
  }, [sortedRepositories, repoQuery]);
  const visibleRepositories = filteredRepositories.slice(0, REPO_WINDOW);
  const hiddenRepositoryCount = filteredRepositories.length - visibleRepositories.length;

  useEffect(() => {
    if (
      selectedConnectionUid &&
      activeConnections.some((connection) => connection.connection_uid === selectedConnectionUid)
    )
      return;
    const current = activeConnections.find(
      (connection) => connection.connection_uid === siteBinding.data?.binding?.connection_uid,
    );
    setSelectedConnectionUid(current?.connection_uid ?? activeConnections[0]?.connection_uid ?? '');
  }, [activeConnections, selectedConnectionUid, siteBinding.data?.binding?.connection_uid]);

  const invalidateGithub = async () => {
    await Promise.all([
      queryClient.invalidateQueries({
        queryKey: githubWorkspaceConnectionsQueryOptions(workspaceId).queryKey,
      }),
      queryClient.invalidateQueries({
        queryKey: githubSiteBindingQueryOptions(workspaceId, siteId).queryKey,
      }),
      queryClient.invalidateQueries({
        queryKey: ['workspace', workspaceId, 'site', siteId, 'integration-readback'],
      }),
    ]);
  };
  const install = useMutation({
    mutationFn: () =>
      apiFetch<{ url: string }>('/api/github/connections/connect', {
        method: 'POST',
        body: JSON.stringify({ site_id: siteId }),
      }),
    onSuccess: ({ url }) => {
      setAwaitingInstall(true);
      openGithubInstallPopup(url, {
        onClosed: () => {
          void invalidateGithub();
        },
      });
    },
  });
  useEffect(() => {
    return subscribeConnectorCompletion((event) => {
      if (event.provider !== 'github') return;
      void invalidateGithub();
    });
  }, [workspaceId, siteId]);
  const startInstall = () => {
    connectionCountBeforeInstall.current = activeConnections.length;
    install.mutate();
  };
  useEffect(() => {
    // A new active connection landed from the popup flow: stop polling and
    // let the binding UI take over.
    if (awaitingInstall && activeConnections.length > connectionCountBeforeInstall.current) {
      setAwaitingInstall(false);
    }
  }, [awaitingInstall, activeConnections.length]);
  const bind = useMutation({
    mutationFn: (input: { connectionUid: string; repositoryId: string }) =>
      apiFetch<{ binding: GithubSiteBinding }>(`/api/sites/${siteId}/github`, {
        method: 'PUT',
        body: JSON.stringify({
          connection_uid: input.connectionUid,
          repository_id: input.repositoryId,
        }),
      }),
    onSuccess: async () => {
      setEditingBinding(false);
      setEditingSource(false);
      await invalidateGithub();
    },
  });
  const disconnect = useMutation({
    mutationFn: () =>
      apiFetch<{ binding: null }>(`/api/sites/${siteId}/github`, { method: 'DELETE' }),
    onSuccess: async () => {
      setConfirmDisconnect(false);
      setEditingBinding(false);
      setEditingSource(false);
      await invalidateGithub();
    },
  });

  const binding = siteBinding.data?.binding ?? null;
  const appAvailable = Boolean(connections.data?.app_available && siteBinding.data?.app_available);
  const showBindingSetup = !binding || editingBinding;
  const expectedRepositoryUrl = binding ? `${binding.repository.html_url}.git` : null;
  const sourceReadiness = siteSourceReadiness(source, expectedRepositoryUrl);
  const retryBuildProbe = useMutation({
    mutationFn: () => apiFetch(`/api/sites/${siteId}/source-mapping`, { method: 'POST' }),
    onSuccess: () => {
      probePollingDeadline.current = Date.now() + 22 * 60_000;
      void queryClient.invalidateQueries({
        queryKey: siteGitSourceQueryOptions(workspaceId, siteId).queryKey,
      });
    },
  });
  useEffect(() => {
    if (!source || source.build_probe || !binding || Date.now() > probePollingDeadline.current)
      return;
    const timer = window.setInterval(() => {
      if (Date.now() > probePollingDeadline.current) window.clearInterval(timer);
      else onRetrySource();
    }, 3_000);
    return () => window.clearInterval(timer);
  }, [source, binding, onRetrySource]);

  // Setup flow intent (arrived from a calendar card): keeps the origin job
  // visible through install -> bind -> map. The smart repo suggestion is not
  // intent-gated: the connector page always detects-then-confirms.
  const [intent] = useState(() => readSetupIntent(siteId));
  const siteSummary = useQuery({
    ...siteSummaryQueryOptions(workspaceId, siteId),
    enabled: Boolean(workspaceId && siteId),
  });
  const siteDomain = siteSummary.data?.site.domain ?? '';
  const [suggestionDismissed, setSuggestionDismissed] = useState(false);
  const suggestion = useMemo(() => {
    if (binding || suggestionDismissed || !siteDomain) return null;
    return suggestRepository(selectableRepositories, siteDomain);
  }, [binding, suggestionDismissed, selectableRepositories, siteDomain]);
  const setupComplete = Boolean(intent && binding && sourceReadiness.ready);
  // S6b: before any App installation exists, a linked GitHub login can already
  // answer which repository deploys this site — the install step then opens
  // with the match pre-framed instead of a bare install button.
  const identityRepos = useQuery({
    ...identityGithubReposQueryOptions,
    enabled: Boolean(appAvailable && !binding && activeConnections.length === 0),
  });
  const identitySuggestion = useMemo(() => {
    const identity = identityRepos.data;
    if (!identity?.linked || !identity.repositories || !siteDomain) return null;
    return suggestRepository(identity.repositories, siteDomain);
  }, [identityRepos.data, siteDomain]);
  const setupSteps = useMemo(() => {
    // Once a repository is bound, the Release readiness checklist below
    // carries the remaining progress; the rail only guides the pre-binding
    // install/choose phase.
    if (!intent || setupComplete || binding) return null;
    return [
      { label: 'Install app', done: activeConnections.length > 0 },
      { label: 'Choose repository', done: Boolean(binding) },
      { label: 'Map pages', done: sourceReadiness.ready },
    ];
  }, [intent, setupComplete, activeConnections.length, binding, sourceReadiness.ready]);

  useEffect(() => {
    // Setup completed: retire the stored intent so no stale "finish setup"
    // frame can reappear on a later visit.
    if (setupComplete && intent) clearSetupIntent(siteId);
  }, [setupComplete, intent, siteId]);

  // Merged confirmation: probe the suggested repository before any binding
  // exists, then confirm bind + full setup as one server action.
  const confirmTarget =
    suggestion && selectedConnectionUid
      ? { connectionUid: selectedConnectionUid, repositoryId: suggestion.repository.id }
      : undefined;
  const confirmDetect = useQuery({
    ...githubSetupSuggestionQueryOptions(workspaceId, siteId, confirmTarget),
    enabled: Boolean(confirmTarget),
    retry: false,
  });
  // Runtime approval is a deliberate per-Product admin decision (it lets
  // Arcops run approved Work in a sandbox against this repository). It had no
  // control anywhere in the UI, so a Product without it silently could not
  // execute: site 2 sat that way from 2026-09-13 to 2026-10-06 (#302).
  const approveRuntime = useMutation({
    mutationFn: () =>
      apiFetch<unknown>(`/api/sites/${siteId}/runtime-approval`, {
        method: 'POST',
        body: JSON.stringify({}),
      }),
    onSuccess: async () => {
      await queryClient.invalidateQueries({
        queryKey: siteGitSourceQueryOptions(workspaceId, siteId).queryKey,
      });
    },
  });
  const confirmSetup = useMutation({
    mutationFn: (input: { connectionUid: string; repositoryId: string }) =>
      apiFetch<{ binding: GithubSiteBinding }>(`/api/sites/${siteId}/github/confirm-setup`, {
        method: 'POST',
        body: JSON.stringify({
          connection_uid: input.connectionUid,
          repository_id: input.repositoryId,
        }),
      }),
    onSuccess: async () => {
      await Promise.all([
        invalidateGithub(),
        queryClient.invalidateQueries({
          queryKey: siteGitSourceQueryOptions(workspaceId, siteId).queryKey,
        }),
      ]);
    },
  });
  const confirmDetection = confirmDetect.data?.suggestion ?? null;
  const confirmReady = Boolean(
    confirmDetection && confirmDetection.verificationCommands.length > 0,
  );

  // L2a: read the freshly bound repository and offer the remaining setup as
  // one confirmation instead of a manual form.
  const setupSuggestionQuery = useQuery({
    ...githubSetupSuggestionQueryOptions(workspaceId, siteId),
    enabled: Boolean(workspaceId && siteId && binding && !sourceReadiness.ready),
    retry: false,
  });
  const applySetup = useMutation({
    mutationFn: (suggestion: GithubSetupSuggestion['suggestion']) => {
      const existing = source?.page_mappings ?? [];
      const homepage = suggestion.homepageMapping;
      const pageMappings = homepage
        ? [
            ...existing.filter((mapping) => mapping.page_url !== homepage.pageUrl),
            { page_url: homepage.pageUrl, source_paths: homepage.sourcePaths },
          ]
        : existing;
      return apiFetch<{ source: SiteGitSource }>(`/api/sites/${siteId}/source-mapping`, {
        method: 'PUT',
        body: JSON.stringify({
          repository_url: expectedRepositoryUrl,
          ref: binding?.repository.default_branch ?? 'main',
          ref_type: 'branch',
          verification_commands: suggestion.verificationCommands,
          page_mappings: pageMappings,
          release_contract: suggestion.commitHeader
            ? {
                schema_version: 1,
                mode: 'github_merge',
                production_url: suggestion.productionUrl,
                commit_header: suggestion.commitHeader,
              }
            : null,
        }),
      });
    },
    onSuccess: async () => {
      await Promise.all([
        queryClient.invalidateQueries({
          queryKey: siteGitSourceQueryOptions(workspaceId, siteId).queryKey,
        }),
        queryClient.invalidateQueries({
          queryKey: githubSiteBindingQueryOptions(workspaceId, siteId).queryKey,
        }),
        queryClient.invalidateQueries({
          queryKey: ['workspace', workspaceId, 'site', siteId, 'integration-readback'],
        }),
      ]);
    },
  });

  if (connections.isPending || siteBinding.isPending) {
    return (
      <div
        className="arcops-github-loading"
        aria-label="Reading GitHub connection"
        aria-busy="true"
      >
        <span className="skeleton" />
        <span className="skeleton" />
        <span className="skeleton" />
      </div>
    );
  }
  if (connections.isError || siteBinding.isError) {
    return (
      <DashboardError
        title="GitHub connection is unavailable"
        error={connections.error || siteBinding.error}
        onRetry={() => {
          void connections.refetch();
          void siteBinding.refetch();
        }}
      />
    );
  }

  return (
    <div className="arcops-github-setup">
      {notice.connected && (
        <div className="arcops-github-notice" role="status">
          <strong>GitHub App installed</strong>
          <span>Choose the repository that owns this product.</span>
        </div>
      )}
      {notice.error && (
        <div className="arcops-integration-error" role="alert">
          {notice.error}
        </div>
      )}
      {setupSteps && (
        <ol className="arcops-github-flow-steps" aria-label="Execution setup progress">
          {setupSteps.map((step, index) => {
            const current = !step.done && setupSteps.findIndex((entry) => !entry.done) === index;
            return (
              <li key={step.label} data-state={step.done ? 'done' : current ? 'current' : 'todo'}>
                <span className="arcops-github-flow-step-marker" aria-hidden="true">
                  {step.done ? <CheckIcon size={11} weight="bold" /> : index + 1}
                </span>
                {step.label}
              </li>
            );
          })}
        </ol>
      )}

      {binding && !editingBinding && (
        <section className="arcops-github-section" aria-label="Connected repository">
          <div className="arcops-github-card">
            <div className="arcops-github-next-step" role="status">
              <p>
                <strong>
                  Build probe:{' '}
                  {source?.build_probe?.status === 'ready'
                    ? 'Ready to start'
                    : source?.build_probe?.status === 'unsupported'
                      ? 'Not yet supported'
                      : source?.build_probe?.status === 'needs_action'
                        ? 'One action needed'
                        : 'Checking the build'}
                </strong>
                <br />
                {source?.build_probe?.reason ??
                  'Running the repository build without production secrets.'}
                {source?.build_probe?.failedCommand && (
                  <> Failed command: {source.build_probe.failedCommand}.</>
                )}
              </p>
              {source && (
                <Button
                  type="button"
                  variant="secondary"
                  size="sm"
                  onClick={() => retryBuildProbe.mutate()}
                  loading={retryBuildProbe.isPending}
                >
                  Re-run build probe
                </Button>
              )}
            </div>
            {retryBuildProbe.isError && (
              <p role="alert">Could not start the build probe. Please retry.</p>
            )}
            <div className="arcops-github-repo-line">
              <div>
                <strong>{binding.repository.full_name}</strong>
                <span>
                  Installed on {binding.account.login} · branch {binding.repository.default_branch}
                </span>
              </div>
              <div className="arcops-github-repo-actions">
                {showWorkspaceLink && (
                  <IntegrationActionLink
                    href={route.path('/settings/integrations/github')}
                    label="Manage"
                  />
                )}
                <a
                  className={buttonVariants({ variant: 'secondary', size: 'sm' })}
                  href={managementUrl(binding)}
                  target="_blank"
                  rel="noreferrer"
                >
                  Manage on GitHub <ArrowSquareOutIcon aria-hidden="true" />
                </a>
                <DropdownMenu>
                  <DropdownMenu.Trigger
                    render={
                      <Button
                        variant="secondary"
                        size="sm"
                        shape="square"
                        type="button"
                        icon={DotsThreeVerticalIcon}
                        title="More repository actions"
                      />
                    }
                    aria-label="More repository actions"
                  />
                  <DropdownMenu.Content align="end" sideOffset={6}>
                    <DropdownMenu.Item onClick={() => setEditingBinding(true)}>
                      Change repository
                    </DropdownMenu.Item>
                    <DropdownMenu.Item onClick={() => setEditingSource(true)}>
                      Operator setup
                    </DropdownMenu.Item>
                    <DropdownMenu.Item variant="danger" onClick={() => setConfirmDisconnect(true)}>
                      Remove from product
                    </DropdownMenu.Item>
                  </DropdownMenu.Content>
                </DropdownMenu>
              </div>
            </div>
            {(!appAvailable ||
              binding.installation_status !== 'active' ||
              binding.binding_status !== 'active') && (
              <div className="arcops-github-attention" role="status">
                Arcops can no longer verify this repository. Review the App installation on GitHub.
              </div>
            )}
            {confirmDisconnect && (
              <div
                className="arcops-github-disconnect-confirm"
                role="group"
                aria-label="Confirm GitHub removal"
              >
                <span>Keep the Workspace installation and remove this product binding?</span>
                <Button
                  variant="secondary"
                  size="sm"
                  type="button"
                  onClick={() => setConfirmDisconnect(false)}
                  disabled={disconnect.isPending}
                >
                  Cancel
                </Button>
                <Button
                  variant="destructive"
                  size="sm"
                  type="button"
                  onClick={() => disconnect.mutate()}
                  loading={disconnect.isPending}
                >
                  Remove binding
                </Button>
              </div>
            )}
            {disconnect.isError && (
              <p className="organic-source-error" role="alert">
                {disconnect.error.message}
              </p>
            )}
          </div>
          {editingSource && (
            <OrganicSourceMappingEditor
              workspaceId={workspaceId}
              siteId={siteId}
              source={source}
              repositoryBoundary={{
                repositoryUrl: expectedRepositoryUrl!,
                ref: binding.repository.default_branch,
              }}
              onClose={() => setEditingSource(false)}
            />
          )}
        </section>
      )}

      {showBindingSetup && (
        <section
          className="arcops-github-repository-setup"
          aria-labelledby="github-repository-setup-heading"
        >
          <header>
            <div className="arcops-github-provider-mark">
              <GithubLogoIcon aria-hidden="true" />
            </div>
            <div>
              <h3 id="github-repository-setup-heading">
                {binding ? 'Change the product repository' : 'Connect the product repository'}
              </h3>
              <p>
                Install Arcops once for the Workspace, then bind this product to one authorized
                repository.
              </p>
            </div>
          </header>

          {!appAvailable ? (
            <div className="arcops-github-attention" role="status">
              The Arcops GitHub App has not been configured for this environment.
            </div>
          ) : activeConnections.length === 0 ? (
            <div className="arcops-github-install-guide">
              <ol
                className="arcops-consent-steps arcops-github-install-steps"
                aria-label="What you do on GitHub"
              >
                <li>
                  <span className="arcops-consent-step-number" aria-hidden="true">
                    1
                  </span>
                  <span>Continue to open the GitHub App installation page.</span>
                </li>
                <li>
                  <span className="arcops-consent-step-number" aria-hidden="true">
                    2
                  </span>
                  <span>
                    {identitySuggestion ? (
                      <>
                        Grant Arcops access to{' '}
                        <strong>{identitySuggestion.repository.full_name}</strong>
                        {identitySuggestion.reason === 'homepage'
                          ? ` — its homepage is ${siteDomain}`
                          : ` — its name matches ${siteDomain}`}
                        {identityRepos.data?.account?.login
                          ? `. Signed in to GitHub as ${identityRepos.data.account.login}, this looks like the repository behind this website.`
                          : ', this looks like the repository behind this website.'}
                      </>
                    ) : (
                      'Choose which repositories Arcops can inspect.'
                    )}
                  </span>
                </li>
                <li>
                  <span className="arcops-consent-step-number" aria-hidden="true">
                    3
                  </span>
                  <span>Click Install. You return here and setup continues automatically.</span>
                </li>
              </ol>
              <div className="arcops-github-install-guide-actions">
                <Button
                  variant="primary"
                  type="button"
                  onClick={() => setConsentOpen(true)}
                  loading={install.isPending}
                >
                  <GithubLogoIcon size={16} aria-hidden="true" />
                  Install GitHub App
                </Button>
              </div>
            </div>
          ) : (
            <>
              {activeConnections.length > 1 && (
                <div className="arcops-github-repository-fields">
                  <Select<string>
                    label="GitHub installation"
                    value={selectedConnectionUid}
                    items={activeConnections.map((connection) => ({
                      value: connection.connection_uid,
                      label: `${connection.account.login} · ${connection.account.type}`,
                    }))}
                    onValueChange={(value) => {
                      if (!value) return;
                      setSelectedConnectionUid(value);
                    }}
                  />
                </div>
              )}
              {activeConnections.length === 1 && (
                <p className="arcops-github-scope-line">
                  From {activeConnections[0].account.login} · {activeConnections[0].account.type}
                </p>
              )}
              {repositories.isPending ? (
                <div className="arcops-github-repository-loading" aria-busy="true">
                  <span className="skeleton" />
                  <span className="skeleton" />
                </div>
              ) : repositories.isError ? (
                <DashboardError
                  title="Repositories are unavailable"
                  error={repositories.error}
                  onRetry={() => void repositories.refetch()}
                />
              ) : selectableRepositories.length === 0 ? (
                <div className="arcops-github-attention" role="status">
                  This installation has no available repositories. Add repository access on GitHub
                  and check again.
                </div>
              ) : suggestion ? (
                <div
                  className="arcops-github-confirm"
                  role="group"
                  aria-label="Confirm repository setup"
                >
                  <div className="arcops-github-confirm-repo">
                    <GithubLogoIcon aria-hidden="true" />
                    <div>
                      <strong>{suggestion.repository.full_name}</strong>
                      <span>
                        {suggestion.reason === 'homepage'
                          ? `Its homepage is set to ${siteDomain} — this looks like the repository behind this website.`
                          : `Its name matches ${siteDomain} — this looks like the repository behind this website.`}
                      </span>
                    </div>
                  </div>
                  {confirmDetect.isPending ? (
                    <div className="arcops-github-confirm-detect" aria-busy="true">
                      <span className="skeleton" />
                      <span className="skeleton" />
                    </div>
                  ) : confirmDetect.isError ? (
                    <p className="arcops-github-confirm-degraded" role="status">
                      Arcops could not read this repository's setup. You can bind it and finish the
                      setup manually.
                    </p>
                  ) : confirmDetection ? (
                    <ul className="arcops-github-confirm-detect">
                      <li>
                        Detected{' '}
                        {
                          {
                            next_app: 'Next.js (app router)',
                            next_pages: 'Next.js (pages router)',
                            astro: 'Astro',
                            hugo: 'Hugo',
                            generic: 'repository shape',
                          }[confirmDetection.framework]
                        }
                        {confirmDetection.packageManager
                          ? ` · ${confirmDetection.packageManager}`
                          : ''}
                      </li>
                      {confirmDetection.verificationCommands.length > 0 ? (
                        <li>Verification: {confirmDetection.verificationCommands.join(' · ')}</li>
                      ) : (
                        <li>Verification commands could not be detected</li>
                      )}
                      {confirmDetection.homepageMapping && (
                        <li>Homepage → {confirmDetection.homepageMapping.sourcePaths[0]}</li>
                      )}
                      <li>
                        {confirmDetection.commitHeader
                          ? `Release readback: ${confirmDetection.commitHeader} header`
                          : 'Release readback stays manual (no commit header detected)'}
                      </li>
                    </ul>
                  ) : null}
                  <div className="arcops-github-confirm-actions">
                    <Button
                      variant="primary"
                      type="button"
                      disabled={!confirmReady || confirmSetup.isPending}
                      loading={confirmSetup.isPending}
                      onClick={() =>
                        confirmTarget &&
                        confirmSetup.mutate({
                          connectionUid: confirmTarget.connectionUid,
                          repositoryId: confirmTarget.repositoryId,
                        })
                      }
                    >
                      Confirm and finish
                    </Button>
                    {!confirmReady && !confirmDetect.isPending && (
                      <Button
                        variant="secondary"
                        type="button"
                        loading={bind.isPending}
                        onClick={() =>
                          bind.mutate({
                            connectionUid: selectedConnectionUid,
                            repositoryId: suggestion.repository.id,
                          })
                        }
                      >
                        Bind and set up manually
                      </Button>
                    )}
                    <Button
                      variant="ghost"
                      type="button"
                      onClick={() => setSuggestionDismissed(true)}
                    >
                      Choose another
                    </Button>
                  </div>
                </div>
              ) : (
                <div className="arcops-github-repo-list" role="list" aria-label="Repositories">
                  {sortedRepositories.length > REPO_WINDOW && (
                    <Input
                      value={repoQuery}
                      placeholder="Search repositories…"
                      disabled={bind.isPending}
                      onChange={(event) => setRepoQuery(event.target.value)}
                      aria-label="Search repositories"
                    />
                  )}
                  {visibleRepositories.map((repository) => (
                    <div className="arcops-github-repo-row" role="listitem" key={repository.id}>
                      <GithubLogoIcon aria-hidden="true" />
                      <div className="arcops-github-repo-row-main">
                        <strong>{repository.full_name}</strong>
                        <span>
                          {repository.private ? 'Private' : 'Public'}
                          {repository.pushed_at
                            ? ` · pushed ${formatRelative(repository.pushed_at)}`
                            : ''}
                        </span>
                      </div>
                      <Button
                        variant={binding ? 'secondary' : 'primary'}
                        size="sm"
                        type="button"
                        loading={bind.isPending && bind.variables?.repositoryId === repository.id}
                        disabled={bind.isPending}
                        onClick={() =>
                          bind.mutate({
                            connectionUid: selectedConnectionUid,
                            repositoryId: repository.id,
                          })
                        }
                      >
                        Use
                      </Button>
                    </div>
                  ))}
                  {filteredRepositories.length === 0 && (
                    <p className="arcops-github-scope-line">
                      No repositories match “{repoQuery.trim()}”.
                    </p>
                  )}
                  {hiddenRepositoryCount > 0 && (
                    <p className="arcops-github-scope-line">
                      {hiddenRepositoryCount} more — refine your search to narrow the list.
                    </p>
                  )}
                  <div className="arcops-github-repo-add">
                    <Button
                      variant="ghost"
                      size="sm"
                      type="button"
                      onClick={() => setConsentOpen(true)}
                      loading={install.isPending}
                    >
                      Install another account
                    </Button>
                  </div>
                </div>
              )}
            </>
          )}
          {(install.isError || bind.isError || confirmSetup.isError) && (
            <p className="organic-source-error" role="alert">
              {(install.error || bind.error || confirmSetup.error)?.message}
            </p>
          )}
        </section>
      )}

      {/* The readiness surface only appears while something is missing or
          unreadable. Once every boundary fact is derived, the connected-repo
          card above carries a single quiet meta line instead. */}
      {binding && !editingBinding && (sourcePending || sourceError || !sourceReadiness.ready) && (
        <section className="arcops-github-section" aria-labelledby="github-release-heading">
          <header className="arcops-github-section-header">
            <div>
              <h3 id="github-release-heading">Release readiness</h3>
              <p>
                Arcops owns the boundary between an approved Work and a verified production release.
              </p>
            </div>
            {!sourcePending && !sourceError && (
              <IntegrationStatus
                variant={sourceReadiness.ready ? 'success' : 'neutral'}
                label={sourceReadiness.ready ? 'Ready' : 'In progress'}
              />
            )}
          </header>
          {sourcePending ? (
            <div className="arcops-github-source-loading" aria-busy="true">
              <span className="skeleton" />
              <span className="skeleton" />
            </div>
          ) : sourceError ? (
            <DashboardError
              title="Source mapping is unavailable"
              error={sourceError}
              onRetry={onRetrySource}
            />
          ) : (
            <>
              <div className="arcops-github-card">
                <div className="arcops-github-next-step" role="status">
                  <ClockCountdownIcon aria-hidden="true" />
                  <p>
                    Setup continues automatically. Arcops derives page ownership and verification
                    from the repository; anything still missing can be finished below.
                  </p>
                </div>
                <ul className="arcops-github-readiness">
                  {[
                    {
                      key: 'boundary',
                      done: sourceReadiness.repositoryMatches && sourceReadiness.refReady,
                      label: 'Repository boundary',
                      value:
                        sourceReadiness.repositoryMatches && sourceReadiness.refReady
                          ? `Matched · ${binding.repository.default_branch}`
                          : 'Pending',
                    },
                    {
                      key: 'pages',
                      done: sourceReadiness.mappedPageCount > 0,
                      label: 'Page mapping',
                      value:
                        sourceReadiness.mappedPageCount > 0
                          ? `${sourceReadiness.mappedPageCount} ${
                              sourceReadiness.mappedPageCount === 1 ? 'page' : 'pages'
                            }`
                          : 'Not mapped yet',
                    },
                    {
                      key: 'checks',
                      done: sourceReadiness.verificationCommandCount > 0,
                      label: 'Verification checks',
                      value:
                        sourceReadiness.verificationCommandCount > 0
                          ? `${sourceReadiness.verificationCommandCount} ${
                              sourceReadiness.verificationCommandCount === 1 ? 'check' : 'checks'
                            }`
                          : 'None yet',
                    },
                    {
                      key: 'runtime',
                      done: sourceReadiness.runtimeAllowed,
                      label: 'Execution runtime',
                      value: sourceReadiness.runtimeAllowed ? 'Approved' : 'Pending',
                    },
                  ].map((item) => (
                    <li key={item.key} data-state={item.done ? 'done' : 'pending'}>
                      {item.done ? (
                        <CheckCircleIcon weight="fill" aria-hidden="true" />
                      ) : (
                        <CircleDashedIcon aria-hidden="true" />
                      )}
                      <span>{item.label}</span>
                      <strong>{item.value}</strong>
                    </li>
                  ))}
                </ul>

                {source?.runtime_authority === 'denied' && (
                  <div className="arcops-github-setup-suggestion" role="status">
                    <div>
                      <strong>Approve execution for this repository</strong>
                      <span>
                        Arcops runs each started Work in an isolated sandbox against{' '}
                        {binding.repository.full_name}, opens a pull request, and merges only when
                        you Publish. You can revoke this at any time.
                      </span>
                    </div>
                    <Button
                      variant="primary"
                      size="sm"
                      type="button"
                      onClick={() => approveRuntime.mutate()}
                      loading={approveRuntime.isPending}
                    >
                      Approve execution
                    </Button>
                  </div>
                )}
                {approveRuntime.isError && (
                  <p className="organic-source-error" role="alert">
                    {approveRuntime.error.message}
                  </p>
                )}

                {binding &&
                  setupSuggestionQuery.data &&
                  // The suggestion is only actionable before anything is
                  // applied. Once verification commands exist (e.g. written by
                  // the merged confirm), offering "Apply setup" again would
                  // re-apply what is already the current boundary.
                  (source?.verification_commands.length ?? 0) === 0 && (
                    <div className="arcops-github-setup-suggestion" role="status">
                      <div>
                        <strong>
                          {`Detected ${
                            {
                              next_app: 'Next.js (app router)',
                              next_pages: 'Next.js (pages router)',
                              astro: 'Astro',
                              hugo: 'Hugo',
                              generic: 'repository shape',
                            }[setupSuggestionQuery.data.suggestion.framework]
                          }`}
                          {setupSuggestionQuery.data.suggestion.packageManager
                            ? ` · ${setupSuggestionQuery.data.suggestion.packageManager}`
                            : ''}
                        </strong>
                        <ul>
                          {setupSuggestionQuery.data.suggestion.verificationCommands.length > 0 && (
                            <li>
                              Verification:{' '}
                              {setupSuggestionQuery.data.suggestion.verificationCommands.join(
                                ' · ',
                              )}
                            </li>
                          )}
                          {setupSuggestionQuery.data.suggestion.homepageMapping && (
                            <li>
                              Homepage →{' '}
                              {setupSuggestionQuery.data.suggestion.homepageMapping.sourcePaths[0]}
                            </li>
                          )}
                          <li>
                            {setupSuggestionQuery.data.suggestion.commitHeader
                              ? `Release readback: ${setupSuggestionQuery.data.suggestion.commitHeader} header`
                              : 'Release readback header stays manual (no commit header detected)'}
                          </li>
                        </ul>
                      </div>
                      <div className="arcops-github-setup-suggestion-actions">
                        <Button
                          variant="primary"
                          size="sm"
                          type="button"
                          disabled={
                            setupSuggestionQuery.data.suggestion.verificationCommands.length === 0
                          }
                          loading={applySetup.isPending}
                          onClick={() => applySetup.mutate(setupSuggestionQuery.data.suggestion)}
                        >
                          Apply setup
                        </Button>
                        <Button
                          variant="ghost"
                          size="sm"
                          type="button"
                          onClick={() => setEditingSource(true)}
                        >
                          Configure manually
                        </Button>
                      </div>
                    </div>
                  )}
                {applySetup.isError && (
                  <p className="organic-source-error" role="alert">
                    {applySetup.error.message}
                  </p>
                )}
              </div>
            </>
          )}
        </section>
      )}
      <ConnectorConsentDialog
        icon={<GithubLogoIcon size={14} weight="fill" />}
        open={consentOpen}
        pending={install.isPending}
        content={githubConsentContent(
          'Connect GitHub so your Employee can prepare and publish page changes for this website.',
        )}
        onOpenChange={setConsentOpen}
        onContinue={() => {
          setConsentOpen(false);
          startInstall();
        }}
      />
    </div>
  );
}
