import type { Register } from '@tanstack/react-router';
import {
  createStartHandler,
  defaultStreamHandler,
  type RequestHandler,
} from '@tanstack/react-start/server';

import { apiPathGuardResponse } from './server/api-path-guard';
import { canonicalHostRedirect } from './server/canonical-host';
import { applyHtmlCacheAndSessionHint } from './server/html-cache';
import { retiredRouteResponse } from './server/retired-routes';

const appFetch = createStartHandler(defaultStreamHandler);

const fetch: RequestHandler<Register> = async (request, options) => {
  const early =
    apiPathGuardResponse(request) ??
    canonicalHostRedirect(request) ??
    retiredRouteResponse(request);
  if (early) return early;
  const response = await appFetch(request, options);
  return applyHtmlCacheAndSessionHint(request, response);
};

export type ServerEntry = { fetch: RequestHandler<Register> };

export default { fetch } satisfies ServerEntry;
