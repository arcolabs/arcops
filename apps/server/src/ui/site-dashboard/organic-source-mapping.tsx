import { useEffect, useState } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { Button } from '@cloudflare/kumo/components/button';
import { Input, InputArea } from '@cloudflare/kumo/components/input';

import { apiFetch } from '@/ui/query-request';
import {
  siteGitSourceQueryOptions,
  githubSiteBindingQueryOptions,
  type SiteGitSource,
} from '@/ui/query-options';
import {
  canonicalPageUrl,
  cleanPageMappingDrafts,
  parseSourcePaths,
  replacePageMapping,
  type PageMappingDraft,
} from './source-mapping-draft';
import {
  sourceMappingArchiveAvailable,
  sourceMappingArchiveErrorMessage,
  sourceMappingArchiveSubmitEnabled,
} from './source-mapping-archive-state';
import {
  releaseContractDraft,
  releaseContractEditorAvailable,
  releaseContractEmptyState,
  releaseContractErrorMessage,
  releaseContractSubmitEnabled,
} from './release-contract-state';

function lines(value: string): string[] {
  return parseSourcePaths(value);
}

function pageMappingDrafts(
  mappings: SiteGitSource['page_mappings'] | undefined,
): PageMappingDraft[] {
  return (mappings ?? []).map((mapping) => ({
    key: mapping.page_url,
    page_url: mapping.page_url,
    source_paths: mapping.source_paths.join('\n'),
  }));
}

export function OrganicSourceMappingEditor({
  workspaceId,
  siteId,
  source,
  pageUrl,
  onClose,
  repositoryBoundary,
}: {
  workspaceId: string;
  siteId: number;
  source: SiteGitSource | null;
  pageUrl?: string;
  onClose?: () => void;
  repositoryBoundary?: { repositoryUrl: string; ref: string };
}) {
  const queryClient = useQueryClient();
  const normalizedPageUrl = pageUrl ? canonicalPageUrl(pageUrl) : null;
  const currentPage = normalizedPageUrl
    ? source?.page_mappings.find(
        (mapping) => canonicalPageUrl(mapping.page_url) === normalizedPageUrl,
      )
    : null;
  const [repositoryUrl, setRepositoryUrl] = useState(
    repositoryBoundary?.repositoryUrl ?? source?.repository_url ?? '',
  );
  const [sourceRef, setSourceRef] = useState(
    repositoryBoundary && source?.repository_url !== repositoryBoundary.repositoryUrl
      ? repositoryBoundary.ref
      : (source?.ref ?? repositoryBoundary?.ref ?? 'main'),
  );
  const [verificationCommands, setVerificationCommands] = useState(
    source?.verification_commands.join('\n') ?? '',
  );
  const [sourcePaths, setSourcePaths] = useState(currentPage?.source_paths.join('\n') ?? '');
  const [pageMappings, setPageMappings] = useState(() => pageMappingDrafts(source?.page_mappings));
  const [productionUrl, setProductionUrl] = useState(
    releaseContractDraft(source?.release_contract ?? null).productionUrl,
  );
  const [commitHeader, setCommitHeader] = useState(
    releaseContractDraft(source?.release_contract ?? null).commitHeader,
  );
  const [archiveReason, setArchiveReason] = useState('');
  const [archiveConfirming, setArchiveConfirming] = useState(false);
  useEffect(() => {
    if (!repositoryBoundary) return;
    setRepositoryUrl(repositoryBoundary.repositoryUrl);
    setSourceRef(
      source && source.repository_url === repositoryBoundary.repositoryUrl
        ? source.ref
        : repositoryBoundary.ref,
    );
  }, [
    repositoryBoundary?.ref,
    repositoryBoundary?.repositoryUrl,
    source?.ref,
    source?.repository_url,
  ]);
  const save = useMutation({
    mutationFn: () => {
      const payloadPageMappings = normalizedPageUrl
        ? replacePageMapping(source?.page_mappings ?? [], normalizedPageUrl, lines(sourcePaths))
        : cleanPageMappingDrafts(pageMappings);
      return apiFetch<{ source: SiteGitSource }>(`/api/sites/${siteId}/source-mapping`, {
        method: 'PUT',
        body: JSON.stringify({
          repository_url: repositoryUrl,
          ref: sourceRef,
          ref_type: source?.ref_type ?? 'branch',
          verification_commands: lines(verificationCommands),
          page_mappings: payloadPageMappings,
          // The commit-header readback mechanism was retired in favor of
          // content-level readback (2026-09-05 lifecycle design); the fields
          // are gone from this editor, and any previously stored contract is
          // passed through untouched.
          release_contract: source?.release_contract ?? null,
        }),
      });
    },
    onSuccess: async () => {
      await queryClient.invalidateQueries({
        queryKey: siteGitSourceQueryOptions(workspaceId, siteId).queryKey,
      });
      if (repositoryBoundary) {
        await Promise.all([
          queryClient.invalidateQueries({
            queryKey: githubSiteBindingQueryOptions(workspaceId, siteId).queryKey,
          }),
          queryClient.invalidateQueries({
            queryKey: ['workspace', workspaceId, 'site', siteId, 'integration-readback'],
          }),
        ]);
      }
      onClose?.();
    },
  });
  const saveContract = useMutation({
    mutationFn: () =>
      apiFetch<{ source: SiteGitSource }>(`/api/sites/${siteId}/source-mapping/release-contract`, {
        method: 'POST',
        body: JSON.stringify({
          schema_version: 1,
          mode: 'github_merge',
          production_url: productionUrl.trim(),
          commit_header: commitHeader.trim(),
        }),
      }),
    onSuccess: async () => {
      await queryClient.invalidateQueries({
        queryKey: siteGitSourceQueryOptions(workspaceId, siteId).queryKey,
      });
      if (repositoryBoundary) {
        await Promise.all([
          queryClient.invalidateQueries({
            queryKey: githubSiteBindingQueryOptions(workspaceId, siteId).queryKey,
          }),
          queryClient.invalidateQueries({
            queryKey: ['workspace', workspaceId, 'site', siteId, 'integration-readback'],
          }),
        ]);
      }
    },
  });
  const archive = useMutation({
    mutationFn: () =>
      apiFetch(`/api/sites/${siteId}/source-mapping/archive`, {
        method: 'POST',
        body: JSON.stringify({ reason: archiveReason.trim() }),
      }),
    onSuccess: async () => {
      setArchiveReason('');
      setArchiveConfirming(false);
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
        queryClient.invalidateQueries({
          queryKey: ['workspace', workspaceId, 'site', siteId, 'organic', 'work-card'],
        }),
        queryClient.invalidateQueries({
          queryKey: ['workspace', workspaceId, 'organic', 'work-cards'],
        }),
      ]);
    },
  });
  const incomplete =
    !repositoryUrl.trim() ||
    !sourceRef.trim() ||
    lines(verificationCommands).length === 0 ||
    Boolean(normalizedPageUrl && lines(sourcePaths).length === 0);
  const contractSubmitEnabled = releaseContractSubmitEnabled({
    source,
    current: source?.release_contract ?? null,
    draft: { productionUrl, commitHeader },
    pending: saveContract.isPending,
  });
  const editorDisabled = save.isPending || archive.isPending || Boolean(source?.archived_at);

  return (
    <form
      className="organic-source-editor"
      onSubmit={(event) => {
        event.preventDefault();
        if (!incomplete && !save.isPending) save.mutate();
      }}
    >
      <header>
        <div>
          <h3>
            {normalizedPageUrl ? 'Map this page to its source' : 'Connect the website source'}
          </h3>
          <p>
            Arcops stores this boundary before execution. Approval cannot replace the repository,
            ref, paths, or verification commands.
          </p>
        </div>
        {source?.archived_at && (
          <p role="status">Archived source mapping. This record is read-only.</p>
        )}
      </header>

      <div className="organic-source-fields">
        <Input
          label="GitHub repository"
          description={
            repositoryBoundary
              ? 'Selected from the Workspace GitHub App installation.'
              : 'Credential-free HTTPS URL. The repository must also be approved in the Agent runtime allowlist.'
          }
          value={repositoryUrl}
          placeholder="https://github.com/owner/repository"
          inputMode="url"
          disabled={editorDisabled || Boolean(repositoryBoundary)}
          onChange={(event) => setRepositoryUrl(event.target.value)}
        />
        <Input
          label={source?.ref_type === 'commit' ? 'Commit' : 'Branch'}
          description={
            repositoryBoundary
              ? 'Start from the repository default, or enter another branch. Arcops freezes it into every approved coding task.'
              : 'Arcops freezes this ref into every approved coding task.'
          }
          value={sourceRef}
          placeholder="main"
          disabled={editorDisabled}
          onChange={(event) => setSourceRef(event.target.value)}
        />
      </div>

      {normalizedPageUrl && (
        <>
          <Input label="Production page" value={normalizedPageUrl} readOnly />
          <InputArea
            label="Repository paths"
            description="One repository-relative file or directory/** boundary per line."
            value={sourcePaths}
            placeholder={'apps/web/src/routes/pricing.tsx\napps/web/src/content/pricing/**'}
            autoResize
            minRows={3}
            maxRows={7}
            disabled={editorDisabled}
            onValueChange={setSourcePaths}
          />
        </>
      )}

      {!normalizedPageUrl && (
        <section>
          <h4>Page mappings</h4>
          <p>Map each production page to its repository-relative source paths.</p>
          {pageMappings.map((mapping, index) => (
            <div key={mapping.key ?? index} className="organic-source-fields">
              <Input
                label="Canonical page URL"
                value={mapping.page_url}
                placeholder="https://example.com/pricing"
                inputMode="url"
                disabled={editorDisabled}
                onChange={(event) => {
                  const value = event.target.value;
                  setPageMappings((current) =>
                    current.map((item, itemIndex) =>
                      itemIndex === index ? { ...item, page_url: value } : item,
                    ),
                  );
                }}
              />
              <InputArea
                label="Repository paths"
                description="One repository-relative file or directory/** boundary per line."
                value={mapping.source_paths}
                placeholder={'apps/web/src/routes/pricing.tsx\napps/web/src/content/pricing/**'}
                autoResize
                minRows={3}
                maxRows={7}
                disabled={editorDisabled}
                onValueChange={(value) => {
                  setPageMappings((current) =>
                    current.map((item, itemIndex) =>
                      itemIndex === index ? { ...item, source_paths: value } : item,
                    ),
                  );
                }}
              />
              <Button
                variant="secondary"
                type="button"
                onClick={() =>
                  setPageMappings((current) =>
                    current.filter((_, itemIndex) => itemIndex !== index),
                  )
                }
                disabled={editorDisabled}
              >
                Remove mapping
              </Button>
            </div>
          ))}
          <Button
            variant="secondary"
            type="button"
            onClick={() =>
              setPageMappings((current) => [
                ...current,
                { key: `new:${current.length}:${Date.now()}`, page_url: '', source_paths: '' },
              ])
            }
            disabled={editorDisabled}
          >
            Add page mapping
          </Button>
        </section>
      )}

      <InputArea
        label="Verification commands"
        description="One deterministic command per line. Commands run only in the short-lived sandbox without production credentials."
        value={verificationCommands}
        placeholder={'bun run typecheck\nbun run build'}
        autoResize
        minRows={3}
        maxRows={7}
        disabled={editorDisabled}
        onValueChange={setVerificationCommands}
      />

      {source && releaseContractEditorAvailable(source) && (
        <section>
          <h4>Production readback</h4>
          <p>
            Coding work can verify without this contract, but a site cannot release until Arcops
            knows where to read the deployed commit and which response header contains it.
          </p>
          {releaseContractEmptyState(source.release_contract) && (
            <p role="status">{releaseContractEmptyState(source.release_contract)}</p>
          )}
          <div className="organic-source-fields">
            <Input
              label="Production URL"
              description="The existing production URL Arcops checks after a GitHub merge."
              value={productionUrl}
              placeholder="https://example.com"
              inputMode="url"
              disabled={save.isPending || saveContract.isPending || Boolean(source.archived_at)}
              onChange={(event) => setProductionUrl(event.target.value)}
            />
            <Input
              label="Commit response header"
              description="The lowercase response header whose value is the deployed 40-character commit."
              value={commitHeader}
              placeholder="x-arcops-commit"
              disabled={save.isPending || saveContract.isPending || Boolean(source.archived_at)}
              onChange={(event) => setCommitHeader(event.target.value)}
            />
          </div>
          {saveContract.isError && (
            <p className="organic-source-error" role="alert">
              {releaseContractErrorMessage(saveContract.error)}
            </p>
          )}
          <Button
            variant="secondary"
            type="button"
            disabled={!contractSubmitEnabled || Boolean(source.archived_at)}
            onClick={() => saveContract.mutate()}
          >
            {saveContract.isPending ? 'Saving readback…' : 'Save production readback'}
          </Button>
        </section>
      )}

      {save.isError && (
        <p className="organic-source-error" role="alert">
          {save.error.message}
        </p>
      )}

      {archive.isError && (
        <p className="organic-source-error" role="alert">
          {sourceMappingArchiveErrorMessage(archive.error)}
        </p>
      )}

      {sourceMappingArchiveAvailable(source) && !archiveConfirming && (
        <section>
          <h4>Source disposition</h4>
          <p>Archive this source only when its GitHub binding and execution references are gone.</p>
          <Button
            variant="destructive"
            type="button"
            onClick={() => setArchiveConfirming(true)}
            disabled={save.isPending || archive.isPending}
          >
            Archive orphaned source
          </Button>
        </section>
      )}

      {archiveConfirming && sourceMappingArchiveAvailable(source) && (
        <section>
          <h4>Confirm source archive</h4>
          <p>This keeps the source row inspectable while preventing it from being used.</p>
          <InputArea
            label="Reason"
            description="Required for the audit record."
            value={archiveReason}
            placeholder="The GitHub binding was removed and no work references remain."
            autoResize
            minRows={3}
            maxRows={5}
            disabled={archive.isPending}
            onValueChange={setArchiveReason}
          />
          <footer>
            <Button
              variant="secondary"
              type="button"
              onClick={() => {
                setArchiveConfirming(false);
                setArchiveReason('');
              }}
              disabled={archive.isPending}
            >
              Cancel
            </Button>
            <Button
              variant="destructive"
              type="button"
              onClick={() => archive.mutate()}
              disabled={
                !sourceMappingArchiveSubmitEnabled(source, archiveReason) || archive.isPending
              }
            >
              {archive.isPending ? 'Archiving source…' : 'Confirm archive'}
            </Button>
          </footer>
        </section>
      )}

      <footer>
        {onClose && (
          <Button variant="secondary" type="button" onClick={onClose} disabled={editorDisabled}>
            Cancel
          </Button>
        )}
        <Button variant="primary" type="submit" disabled={incomplete || editorDisabled}>
          {save.isPending
            ? 'Saving source…'
            : normalizedPageUrl
              ? 'Save page mapping'
              : 'Save website source'}
        </Button>
      </footer>
    </form>
  );
}
