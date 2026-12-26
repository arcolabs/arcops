import type { Register } from '@tanstack/react-router';
import {
  createStartHandler,
  defaultStreamHandler,
  type RequestHandler,
} from '@tanstack/react-start/server';

import { canonicalHostRedirect } from './server/canonical-host';
import { applyHtmlCacheAndSessionHint } from './server/html-cache';

const appFetch = createStartHandler(defaultStreamHandler);

const fetch: RequestHandler<Register> = async (request, options) => {
  const redirect = canonicalHostRedirect(request);
  if (redirect) return redirect;
  const response = await appFetch(request, options);
  return applyHtmlCacheAndSessionHint(request, response);
};

export type ServerEntry = { fetch: RequestHandler<Register> };

export default { fetch } satisfies ServerEntry;
