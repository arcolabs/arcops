import { isGuestExternalUserId } from './auth';

export type WidgetEvent =
  | {
      type: 'message_new';
      threadId: number;
      messageId: number;
      direction: 'inbound' | 'outbound';
      status: string;
    }
  | {
      type: 'thread_updated';
      threadId: number;
      status: string;
    };

export type WidgetEventListener = (event: WidgetEvent) => void;

export type WidgetRevokeReason =
  | 'widget_disabled'
  | 'widget_guest_disabled'
  | 'widget_session_revoked'
  | 'widget_session_expired';

export interface WidgetStreamOptions {
  secretVersion?: number;
  expiresAtMs?: number;
  onRevoke?: (reason: WidgetRevokeReason) => void;
  onExpiryChange?: (expiresAtMs: number) => void;
}

interface WidgetSubscription {
  siteId: number;
  externalUserId: string;
  secretVersion: number;
  expiresAtMs: number;
  listener: WidgetEventListener;
  onRevoke?: WidgetStreamOptions['onRevoke'];
  onExpiryChange?: WidgetStreamOptions['onExpiryChange'];
}

export const MAX_WIDGET_STREAMS_PER_USER = 2;

const listeners = new Map<string, Set<WidgetSubscription>>();
const siteSubscriptions = new Map<number, Set<WidgetSubscription>>();

function userKey(siteId: number, externalUserId: string): string {
  return `${siteId}:${externalUserId}`;
}

function removeSubscription(sub: WidgetSubscription): void {
  const key = userKey(sub.siteId, sub.externalUserId);
  const userSet = listeners.get(key);
  if (userSet) {
    userSet.delete(sub);
    if (userSet.size === 0) listeners.delete(key);
  }
  const siteSet = siteSubscriptions.get(sub.siteId);
  if (siteSet) {
    siteSet.delete(sub);
    if (siteSet.size === 0) siteSubscriptions.delete(sub.siteId);
  }
}

export function publishWidgetEvent(
  siteId: number,
  externalUserId: string,
  event: WidgetEvent,
  nowMs: number = Date.now(),
): void {
  const key = userKey(siteId, externalUserId);
  const set = listeners.get(key);
  if (!set || set.size === 0) return;

  const snapshot = [...set];
  for (const sub of snapshot) {
    if (nowMs >= sub.expiresAtMs) {
      removeSubscription(sub);
      try {
        sub.onRevoke?.('widget_session_expired');
      } catch {
        // Ignore cleanup errors on already-closed streams.
      }
      continue;
    }
    try {
      sub.listener(event);
    } catch {
      // Never allow one broken SSE subscriber to disrupt other tabs or callers.
    }
  }
}

export function activeWidgetStreamCount(siteId: number, externalUserId: string): number {
  return listeners.get(userKey(siteId, externalUserId))?.size ?? 0;
}

export function hasActiveWidgetSubscribers(
  siteId: number,
  externalUserId: string,
  nowMs: number = Date.now(),
): boolean {
  const key = userKey(siteId, externalUserId);
  const set = listeners.get(key);
  if (!set || set.size === 0) return false;
  for (const sub of [...set]) {
    if (nowMs >= sub.expiresAtMs) {
      removeSubscription(sub);
      try {
        sub.onRevoke?.('widget_session_expired');
      } catch {
        // Ignore cleanup errors on already-closed streams.
      }
      continue;
    }
    return true;
  }
  return false;
}

export function subscribeWidgetEvents(
  siteId: number,
  externalUserId: string,
  listener: WidgetEventListener,
  opts: WidgetStreamOptions = {},
): { ok: true; unsubscribe: () => void } | { ok: false; code: 'too_many_streams' } {
  const key = userKey(siteId, externalUserId);
  let set = listeners.get(key);
  if (!set) {
    set = new Set();
    listeners.set(key, set);
  }
  if (set.size >= MAX_WIDGET_STREAMS_PER_USER) {
    return { ok: false, code: 'too_many_streams' };
  }

  const sub: WidgetSubscription = {
    siteId,
    externalUserId,
    secretVersion: opts.secretVersion ?? 1,
    expiresAtMs: opts.expiresAtMs ?? Number.POSITIVE_INFINITY,
    listener,
    onRevoke: opts.onRevoke,
    onExpiryChange: opts.onExpiryChange,
  };
  set.add(sub);

  let siteSet = siteSubscriptions.get(siteId);
  if (!siteSet) {
    siteSet = new Set();
    siteSubscriptions.set(siteId, siteSet);
  }
  siteSet.add(sub);

  return {
    ok: true,
    unsubscribe: () => removeSubscription(sub),
  };
}

/**
 * Immediately close and remove active SSE subscriptions for a site, and clamp
 * retained grace-period streams so they terminate at `graceExpiresAtMs`.
 * - When `minVersion` is omitted (e.g. widget disabled): revokes all streams.
 * - When `minVersion` is specified (e.g. secret rotation): revokes streams
 *   authenticated with a credential version strictly below `minVersion`.
 * - When `graceVersion` and `graceExpiresAtMs` are specified: clamps matching
 *   retained streams to `Math.min(sub.expiresAtMs, graceExpiresAtMs)` and
 *   invokes `onExpiryChange` (or revokes immediately if already elapsed).
 */
export function revokeSiteWidgetStreams(
  siteId: number,
  opts: {
    minVersion?: number;
    graceVersion?: number;
    graceExpiresAtMs?: number;
    nowMs?: number;
  } = {},
): number {
  const siteSet = siteSubscriptions.get(siteId);
  if (!siteSet || siteSet.size === 0) return 0;

  const nowMs = opts.nowMs ?? Date.now();
  const reason: WidgetRevokeReason =
    opts.minVersion === undefined ? 'widget_disabled' : 'widget_session_revoked';
  const toClose: Array<{ sub: WidgetSubscription; reason: WidgetRevokeReason }> = [];
  const toClamp: WidgetSubscription[] = [];

  for (const sub of siteSet) {
    if (opts.minVersion === undefined || sub.secretVersion < opts.minVersion) {
      toClose.push({ sub, reason });
    } else if (
      opts.graceVersion !== undefined &&
      opts.graceExpiresAtMs !== undefined &&
      sub.secretVersion === opts.graceVersion
    ) {
      const clamped = Math.min(sub.expiresAtMs, opts.graceExpiresAtMs);
      if (clamped <= nowMs) {
        toClose.push({ sub, reason: 'widget_session_expired' });
      } else {
        sub.expiresAtMs = clamped;
        toClamp.push(sub);
      }
    }
  }

  for (const item of toClose) {
    removeSubscription(item.sub);
    try {
      item.sub.onRevoke?.(item.reason);
    } catch {
      // Ignore cleanup errors on already-closed streams.
    }
  }

  for (const sub of toClamp) {
    try {
      sub.onExpiryChange?.(sub.expiresAtMs);
    } catch {
      // Ignore timer reschedule errors on already-closed streams.
    }
  }

  return toClose.length;
}

export function disconnectGuestSubscribers(siteId: number): number {
  const siteSet = siteSubscriptions.get(siteId);
  if (!siteSet || siteSet.size === 0) return 0;

  const toClose: WidgetSubscription[] = [];
  for (const sub of siteSet) {
    if (isGuestExternalUserId(sub.externalUserId)) {
      toClose.push(sub);
    }
  }

  for (const sub of toClose) {
    removeSubscription(sub);
    try {
      sub.onRevoke?.('widget_guest_disabled');
    } catch {
      // Ignore cleanup errors on already-closed streams.
    }
  }

  return toClose.length;
}

export function __resetWidgetBusForTests(): void {
  listeners.clear();
  siteSubscriptions.clear();
}
