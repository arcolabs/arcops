import { expect, test } from 'bun:test';
import { verifyLarkResponse } from './lark-response';

test('only an explicit Lark success acknowledges a send', async () => {
  const interrupted = new Response(
    new ReadableStream({
      start(controller) {
        controller.error(new Error('disconnect'));
      },
    }),
  );
  for (const res of [
    interrupted,
    new Response(''),
    Response.json({}),
    new Response(null, { status: 502 }),
  ]) {
    await expect(verifyLarkResponse(res, 'test')).rejects.toMatchObject({
      retryable: false,
      httpStatus: res.status,
    });
  }
  await expect(verifyLarkResponse(Response.json({ code: 1 }), 'test')).rejects.toMatchObject({
    retryable: true,
  });
  await verifyLarkResponse(Response.json({ code: 0 }), 'test');
});
