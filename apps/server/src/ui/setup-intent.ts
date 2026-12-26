// Setup intent for the connector flow: written when the founder leaves a
// calendar card to connect a provider, read by the connector page to keep the
// origin context (which site, which job) alive through the OAuth boundary.
// Lives in sessionStorage: it survives intra-app navigation and the install
// popup, and dies with the tab, so it can never go stale across sessions.

export type SetupIntent = {
  siteId: number;
  itemUid: string;
  title: string;
};

const storageKey = (siteId: number) => `arcops:setup-intent:${siteId}`;

export function writeSetupIntent(intent: SetupIntent): void {
  if (typeof window === 'undefined') return;
  try {
    window.sessionStorage.setItem(storageKey(intent.siteId), JSON.stringify(intent));
  } catch {
    // Storage full or blocked: the flow simply loses its origin context.
  }
}

export function readSetupIntent(siteId: number): SetupIntent | null {
  if (typeof window === 'undefined') return null;
  try {
    const raw = window.sessionStorage.getItem(storageKey(siteId));
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<SetupIntent>;
    if (parsed.siteId !== siteId || typeof parsed.itemUid !== 'string') return null;
    return { siteId, itemUid: parsed.itemUid, title: String(parsed.title ?? '') };
  } catch {
    return null;
  }
}

export function clearSetupIntent(siteId: number): void {
  if (typeof window === 'undefined') return;
  try {
    window.sessionStorage.removeItem(storageKey(siteId));
  } catch {
    // Ignore.
  }
}
