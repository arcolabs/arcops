import { describe, expect, test } from 'bun:test';
import {
  DISCORD_GATEWAY_INTENTS,
  DISCORD_OP_DISPATCH,
  DISCORD_OP_HEARTBEAT,
  DISCORD_OP_HEARTBEAT_ACK,
  DISCORD_OP_HELLO,
  DISCORD_OP_IDENTIFY,
  DISCORD_OP_INVALID_SESSION,
  DISCORD_OP_RECONNECT,
  DISCORD_OP_RESUME,
  DiscordGatewayClient,
  type DiscordWebSocketLike,
} from './gateway';

class FakeWebSocket implements DiscordWebSocketLike {
  readyState = 1;
  sent: Array<Record<string, unknown>> = [];
  closed: Array<{ code?: number; reason?: string }> = [];
  private listeners = new Map<string, Array<(evt: any) => void>>();

  constructor(public readonly url: string) {}

  send(data: string): void {
    this.sent.push(JSON.parse(data));
  }
  close(code?: number, reason?: string): void {
    this.closed.push({ code, reason });
    this.readyState = 3;
    this.emit('close', { code: code ?? 1000, reason: reason ?? '' });
  }
  addEventListener(type: string, listener: (evt: any) => void): void {
    const arr = this.listeners.get(type) ?? [];
    arr.push(listener);
    this.listeners.set(type, arr);
  }
  emit(type: string, evt: any): void {
    for (const fn of this.listeners.get(type) ?? []) {
      fn(evt);
    }
  }
  serverSend(payload: Record<string, unknown>): void {
    this.emit('message', { data: JSON.stringify(payload) });
  }
}

describe('DiscordGatewayClient v10', () => {
  test('performs HELLO -> IDENTIFY, persists READY resume state, and RESUMES after RECONNECT', async () => {
    const sockets: FakeWebSocket[] = [];
    const dispatched: Array<{ t: string; s: number | null }> = [];
    const states: Array<{
      sessionId: string | null;
      resumeUrl: string | null;
      lastSeq: number | null;
    }> = [];
    const timers: Array<() => void> = [];

    const client = new DiscordGatewayClient({
      token: 'BOT_TOK',
      wsFactory: (url) => {
        const ws = new FakeWebSocket(url);
        sockets.push(ws);
        return ws;
      },
      randomFn: () => 0,
      setTimeoutFn: ((fn: () => void) => {
        timers.push(fn);
        return timers.length as any;
      }) as typeof setTimeout,
      clearTimeoutFn: (() => {}) as typeof clearTimeout,
      setIntervalFn: (() => 1) as unknown as typeof setInterval,
      clearIntervalFn: (() => {}) as typeof clearInterval,
      onDispatch: (t, _d, s) => {
        dispatched.push({ t, s });
      },
      onStateChange: (st) => {
        states.push(st);
      },
    });

    client.start();
    expect(sockets).toHaveLength(1);
    const ws1 = sockets[0]!;

    ws1.serverSend({ op: DISCORD_OP_HELLO, d: { heartbeat_interval: 1000 } });
    expect(ws1.sent[0]).toMatchObject({
      op: DISCORD_OP_IDENTIFY,
      d: { token: 'BOT_TOK', intents: DISCORD_GATEWAY_INTENTS },
    });

    ws1.serverSend({
      op: DISCORD_OP_DISPATCH,
      t: 'READY',
      s: 1,
      d: { session_id: 'sess-1', resume_gateway_url: 'wss://us-east1.discord.gg' },
    });
    await client.flush();
    expect(states[0]?.sessionId).toBe('sess-1');
    expect(states[0]?.resumeUrl).toBe('wss://us-east1.discord.gg/?v=10&encoding=json');

    ws1.serverSend({ op: DISCORD_OP_DISPATCH, t: 'MESSAGE_CREATE', s: 42, d: { id: 'm1' } });
    await client.flush();
    expect(dispatched).toEqual([
      { t: 'READY', s: 1 },
      { t: 'MESSAGE_CREATE', s: 42 },
    ]);

    // Server sends RECONNECT -> closes & reconnects with RESUME to resume_gateway_url
    ws1.serverSend({ op: DISCORD_OP_RECONNECT });
    expect(ws1.closed[0]?.code).toBe(4000);
    // Run reconnect timer
    const reconnectFn = timers.pop()!;
    reconnectFn();
    expect(sockets).toHaveLength(2);
    const ws2 = sockets[1]!;
    expect(ws2.url).toBe('wss://us-east1.discord.gg/?v=10&encoding=json');

    ws2.serverSend({ op: DISCORD_OP_HELLO, d: { heartbeat_interval: 1000 } });
    expect(ws2.sent[0]).toEqual({
      op: DISCORD_OP_RESUME,
      d: { token: 'BOT_TOK', session_id: 'sess-1', seq: 42 },
    });

    const finalState = client.close();
    expect(finalState).toEqual({
      sessionId: 'sess-1',
      resumeUrl: 'wss://us-east1.discord.gg/?v=10&encoding=json',
      lastSeq: 42,
    });
  });

  test('detects zombie heartbeat, clears non-resumable INVALID_SESSION, and stops on fatal close', () => {
    const sockets: FakeWebSocket[] = [];
    let intervalFn: (() => void) | null = null;
    const timeouts: Array<() => void> = [];
    let fatalCode = null as number | null;

    const client = new DiscordGatewayClient({
      token: 'BOT_TOK',
      initialState: { sessionId: 'old', resumeUrl: 'http://evil.test', lastSeq: 5 },
      wsFactory: (url) => {
        const ws = new FakeWebSocket(url);
        sockets.push(ws);
        return ws;
      },
      randomFn: () => 0,
      setTimeoutFn: ((fn: () => void) => {
        timeouts.push(fn);
        return timeouts.length as any;
      }) as typeof setTimeout,
      clearTimeoutFn: (() => {}) as typeof clearTimeout,
      setIntervalFn: ((fn: () => void) => {
        intervalFn = fn;
        return 1 as any;
      }) as typeof setInterval,
      clearIntervalFn: (() => {}) as typeof clearInterval,
      onDispatch: () => {},
      onFatalClose: (code) => {
        fatalCode = code;
      },
    });

    client.start();
    const ws1 = sockets[0]!;
    // Reject non-wss resume URL
    expect(ws1.url).toBe('wss://gateway.discord.gg/?v=10&encoding=json');

    ws1.serverSend({ op: DISCORD_OP_HELLO, d: { heartbeat_interval: 1000 } });
    // Trigger first heartbeat
    timeouts.shift()!();
    expect(ws1.sent[1]).toEqual({ op: DISCORD_OP_HEARTBEAT, d: 5 });
    // ACK clears zombie flag
    ws1.serverSend({ op: DISCORD_OP_HEARTBEAT_ACK });
    intervalFn!();
    expect(ws1.sent[2]).toEqual({ op: DISCORD_OP_HEARTBEAT, d: 5 });
    // No ACK -> next heartbeat closes zombie socket
    intervalFn!();
    expect(ws1.closed[0]?.code).toBe(4000);

    // Non-resumable INVALID_SESSION clears session state
    const ws2 = new FakeWebSocket('wss://gateway.discord.gg/?v=10&encoding=json');
    sockets.push(ws2);
    ws1.serverSend({ op: DISCORD_OP_INVALID_SESSION, d: false });
    expect(client.getState()).toEqual({ sessionId: null, resumeUrl: null, lastSeq: null });

    // Fatal close code stops reconnect loop
    timeouts.shift()!();
    const latest = sockets[sockets.length - 1]!;
    latest.emit('close', { code: 4014, reason: 'Disallowed intent(s).' });
    expect(fatalCode).toBe(4014);
  });

  test('B6: serializes async dispatches, advances ackedSeq only after success, and reconnects without advancing on error', async () => {
    const sockets: FakeWebSocket[] = [];
    const order: string[] = [];
    let releaseFirst!: () => void;

    const client = new DiscordGatewayClient({
      token: 'BOT_TOK',
      initialState: { sessionId: 's1', resumeUrl: 'wss://us-east1.discord.gg', lastSeq: 10 },
      wsFactory: (url) => {
        const ws = new FakeWebSocket(url);
        sockets.push(ws);
        return ws;
      },
      randomFn: () => 0,
      setTimeoutFn: (() => 1) as unknown as typeof setTimeout,
      clearTimeoutFn: (() => {}) as typeof clearTimeout,
      setIntervalFn: (() => 1) as unknown as typeof setInterval,
      clearIntervalFn: (() => {}) as typeof clearInterval,
      onDispatch: async (_t, d: any) => {
        order.push(`start:${d.id}`);
        if (d.id === 'first') {
          await new Promise<void>((res) => {
            releaseFirst = res;
          });
        }
        if (d.id === 'boom') {
          throw new Error('transient db failure');
        }
        order.push(`end:${d.id}`);
      },
    });

    client.start();
    const ws = sockets[0]!;
    ws.serverSend({ op: DISCORD_OP_DISPATCH, t: 'MESSAGE_CREATE', s: 11, d: { id: 'first' } });
    ws.serverSend({ op: DISCORD_OP_DISPATCH, t: 'MESSAGE_CREATE', s: 12, d: { id: 'boom' } });
    ws.serverSend({ op: DISCORD_OP_DISPATCH, t: 'MESSAGE_CREATE', s: 13, d: { id: 'after' } });

    await Promise.resolve();
    expect(order).toEqual(['start:first']);
    // ackedSeq must remain 10 until first completes
    expect(client.getState().lastSeq).toBe(10);

    releaseFirst();
    await client.flush();

    expect(order).toEqual(['start:first', 'end:first', 'start:boom']);
    // ackedSeq advanced to 11 only; seq 12 failed so socket closed for RESUME replay
    expect(client.getState().lastSeq).toBe(11);
    expect(ws.closed[0]?.code).toBe(4000);
  });
});
