import { describe, expect, test } from 'bun:test';
import { Readable } from 'node:stream';
import formidable from 'formidable';
import fs from 'node:fs';
import { runNextHandler } from './next-shim';
import { operationalHealth } from './operational-health';

describe('next request shim', () => {
  test('does not log handler error details', async () => {
    const originalError = console.error;
    const calls: unknown[][] = [];
    console.error = (...args: unknown[]) => {
      calls.push(args);
    };
    try {
      const response = await runNextHandler(
        () => {
          throw new Error('params: 42,sc-domain:foreign-marker.example');
        },
        new Request('http://localhost/api/failure'),
        {},
      );

      expect(response.status).toBe(500);
      const requestId = response.headers.get('x-request-id');
      expect(requestId).toMatch(/^req_[a-f0-9]{32}$/);
      expect(await response.json()).toEqual({
        error: {
          code: 'internal_error',
          message: 'Arcops could not complete this request.',
        },
        request_id: requestId,
      });
      expect(calls).toEqual([[`[next-shim] handler_failed request_id=${requestId}`]]);
      expect(JSON.stringify(calls)).not.toContain('foreign-marker');
      const component = operationalHealth
        .snapshot()
        .components.find((item) => item.name === 'http-handler');
      expect(component?.state).toBe('degraded');
      expect(component?.lastFailureCode).toBe('handler_failed');

      const recovered = await runNextHandler(
        (_req, res) => res.status(204).end(),
        new Request('http://localhost/api/recovered'),
        {},
      );
      expect(recovered.status).toBe(204);
      const recoveredComponent = operationalHealth
        .snapshot()
        .components.find((item) => item.name === 'http-handler');
      expect(recoveredComponent?.state).toBe('ok');
      expect(recoveredComponent?.lastFailureCode).toBe('handler_failed');
    } finally {
      console.error = originalError;
    }
  });

  test('exposes the fetch abort signal to streaming handlers', async () => {
    const controller = new AbortController();
    let receivedSignal: AbortSignal | undefined;

    const response = await runNextHandler(
      (req, res) => {
        receivedSignal = req.signal;
        res.status(204).end();
      },
      new Request('http://localhost/api/stream', { signal: controller.signal }),
      {},
    );

    expect(response.status).toBe(204);
    expect(receivedSignal).toBe(controller.signal);
    expect(receivedSignal?.aborted).toBe(false);

    controller.abort();
    expect(receivedSignal?.aborted).toBe(true);
  });

  test('route params override same-name query parameters', async () => {
    const response = await runNextHandler(
      (req, res) =>
        res.status(200).json({
          queryId: req.query.id,
          paramsId: req.params.id,
          filter: req.query.filter,
        }),
      new Request('http://localhost/api/sites/7?id=99&filter=active'),
      { id: '7' },
    );

    expect((await response.json()) as Record<string, unknown>).toEqual({
      queryId: '7',
      paramsId: '7',
      filter: 'active',
    });
  });

  test('returns completed JSON without converting an ended Node stream', async () => {
    const originalToWeb = Readable.toWeb;
    Readable.toWeb = (() => {
      throw new Error('ended stream conversion must not run');
    }) as typeof Readable.toWeb;
    try {
      const response = await runNextHandler(
        (_req, res) => res.status(200).json({ ok: true }),
        new Request('http://localhost/api/buffered'),
        {},
      );

      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ ok: true });
      expect(response.headers.get('x-request-id')).toMatch(/^req_[a-f0-9]{32}$/);
    } finally {
      Readable.toWeb = originalToWeb;
    }
  });

  test('preserves only a safe inbound request ID', async () => {
    const accepted = await runNextHandler(
      (req, res) => res.status(200).json({ requestId: req.headers['x-request-id'] }),
      new Request('http://localhost/api/request-id', {
        headers: { 'x-request-id': 'edge-request_123' },
      }),
      {},
    );
    expect(accepted.headers.get('x-request-id')).toBe('edge-request_123');
    expect(await accepted.json()).toEqual({ requestId: 'edge-request_123' });

    const replaced = await runNextHandler(
      (req, res) => res.status(200).json({ requestId: req.headers['x-request-id'] }),
      new Request('http://localhost/api/request-id', {
        headers: { 'x-request-id': 'unsafe request id' },
      }),
      {},
    );
    const generated = replaced.headers.get('x-request-id');
    expect(generated).toMatch(/^req_[a-f0-9]{32}$/);
    expect(await replaced.json()).toEqual({ requestId: generated });
  });

  test('populates content-length for FormData bodies so formidable parses multipart requests', async () => {
    const formData = new FormData();
    formData.append('action', 'approve');
    formData.append(
      'attachments',
      new File([Buffer.from('hello world')], 'note.txt', { type: 'text/plain' }),
    );
    const response = await runNextHandler(
      async (req, res) => {
        const form = formidable();
        const [fields, files] = await form.parse(req);
        const uploaded = Array.isArray(files.attachments) ? files.attachments : [];
        try {
          res.status(200).json({
            action: Array.isArray(fields.action) ? fields.action[0] : fields.action,
            filenames: uploaded.map((f) => f.originalFilename),
          });
        } finally {
          for (const f of uploaded) {
            try {
              fs.unlinkSync(f.filepath);
            } catch {
              /* ignore */
            }
          }
        }
      },
      new Request('http://localhost/api/upload', { method: 'POST', body: formData }),
      {},
    );

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      action: 'approve',
      filenames: ['note.txt'],
    });
  });
});
