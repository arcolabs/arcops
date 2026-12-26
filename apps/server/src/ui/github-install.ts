// Backward-compatible alias: see @/ui/connector-popup for the shared helper.
import { openConnectorPopup } from '@/ui/connector-popup';

export function openGithubInstallPopup(url: string, options?: { onClosed?: () => void }): void {
  openConnectorPopup(url, 'arcops-github-install', options);
}
