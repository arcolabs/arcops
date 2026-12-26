// Shared assembly for the L2a setup suggestion: framework/PM/verification
// detection from repository signals plus the production commit-header probe.
// Used by both the read-only setup-suggestion route and the atomic
// confirm-setup action so the card and the mutation always agree.

import { assertDeliveryUrlAllowed } from '@/lib/events/url-guard';
import type { RepositorySetupSignals } from '@/lib/github-app';
import {
  detectFramework,
  detectPackageManager,
  pickCommitHeader,
  suggestVerificationCommands,
  type RepoSetupSuggestion,
} from '@/lib/github-repo-detect';

export async function buildRepoSetupSuggestion(input: {
  domain: string;
  signals: RepositorySetupSignals;
}): Promise<RepoSetupSuggestion> {
  const { signals } = input;
  const framework = detectFramework(signals.treePaths, signals.packageJson);
  const packageManager = detectPackageManager(signals.treePaths);
  const productionUrl = `https://${input.domain}/`;

  // Release readback probe: look for a production response header that
  // already carries the deployed commit SHA.
  let commitHeader: string | null = null;
  try {
    await assertDeliveryUrlAllowed(productionUrl, { allowOwnDomain: true });
    const probe = await fetch(productionUrl, {
      method: 'GET',
      redirect: 'manual',
      cache: 'no-store',
      headers: { accept: 'text/plain, text/html;q=0.5' },
      signal: AbortSignal.timeout(10_000),
    });
    commitHeader = pickCommitHeader([...probe.headers.entries()]);
    await probe.body?.cancel().catch(() => undefined);
  } catch {
    commitHeader = null;
  }

  return {
    framework: framework.framework,
    packageManager,
    verificationCommands: suggestVerificationCommands(signals.packageJson, packageManager),
    homepageMapping: framework.homepageSourcePath
      ? { pageUrl: productionUrl, sourcePaths: [framework.homepageSourcePath] }
      : null,
    productionUrl,
    commitHeader,
    appRoot: framework.appRoot,
  };
}
