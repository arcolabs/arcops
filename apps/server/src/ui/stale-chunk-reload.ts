// Stale-deploy recovery for content-hashed lazy chunks.
//
// Every production deploy ships a fresh container whose /assets directory
// only holds the current build's content-hashed files. A tab that stays open
// across a deploy keeps running the old entry bundle; navigating to a
// lazily-loaded view then requests a chunk hash the origin no longer has, and
// the import rejects with "Failed to fetch dynamically imported module".
// React.lazy caches the rejection, so the router error boundary (the 500
// status page) renders with no way forward. A full reload fetches fresh HTML
// that references the new hashes, so one guarded reload recovers.

const RELOAD_MARK_KEY = 'arcops:stale-chunk-reload-at';
// At most one reload per cooldown window. After a reload the tab runs the
// current build, so a second chunk failure means the origin itself is broken
// and retrying would only loop.
export const RELOAD_COOLDOWN_MS = 60_000;

const STALE_CHUNK_MARKERS = [
  // Chrome / Edge / Firefox wording observed in the wild.
  'Failed to fetch dynamically imported module',
  // Older Firefox wording.
  'error loading dynamically imported module',
  // Safari wording.
  'Importing a module script failed',
  // webpack-style ChunkLoadError (defensive; upstream tooling may change).
  'error loading chunk',
  'ChunkLoadError',
  // Vite dispatches a `vite:preloadError` event alongside the rejection.
  'vite:preloadError',
];

export function isStaleChunkError(error: unknown): boolean {
  const text =
    error instanceof Error
      ? `${error.name}: ${error.message}`
      : typeof error === 'string'
        ? error
        : '';
  return STALE_CHUNK_MARKERS.some((marker) => text.includes(marker));
}

export function reloadOnceAfterStaleChunk(now: number = Date.now()): void {
  if (typeof window === 'undefined') return;
  try {
    const raw = window.sessionStorage.getItem(RELOAD_MARK_KEY);
    // A missing mark means this tab has not recovered yet, not that it
    // recovered at the epoch.
    if (raw !== null && now - Number(raw) < RELOAD_COOLDOWN_MS) return;
    window.sessionStorage.setItem(RELOAD_MARK_KEY, String(now));
  } catch {
    // sessionStorage can be unavailable (blocked storage); reloading is still
    // the right recovery, the guard just degrades to unguarded.
  }
  window.location.reload();
}
