// Process-local pub/sub for inbox events. One EventEmitter per Node
// process (Next.js server), one channel per site. The webhook handler
// publishes after a successful DB write; SSE subscribers in
// `/api/sites/[id]/inbox/events` relay events to connected browsers.
//
// Single Zeabur instance today → in-process fanout is sufficient. When we
// scale to multiple app instances, swap the internals to Redis pub/sub;
// the exported surface (publish / subscribe) stays the same so consumers
// don't change.

import { EventEmitter } from 'node:events';

export type InboxEvent =
  | { type: 'thread_new'; siteId: number; threadId: number; unreadCount: number }
  | { type: 'thread_updated'; siteId: number; threadId: number; unreadCount: number }
  | { type: 'thread_reply_sent'; siteId: number; threadId: number; unreadCount: number }
  | {
      type: 'delivery_updated';
      siteId: number;
      threadId: number;
      messageId: number;
      status: 'queued' | 'sending' | 'sent' | 'failed' | 'unknown';
      unreadCount: number;
    };

const bus = new EventEmitter();
// Default cap is 10. Each SSE connection adds one listener, so 100 gives us
// plenty of headroom across all operators × open tabs without Node warning.
bus.setMaxListeners(100);

function channel(siteId: number): string {
  return `site:${siteId}`;
}

export function publish(siteId: number, event: InboxEvent): void {
  bus.emit(channel(siteId), event);
}

export function subscribe(siteId: number, cb: (event: InboxEvent) => void): () => void {
  const ch = channel(siteId);
  bus.on(ch, cb);
  return () => bus.off(ch, cb);
}
