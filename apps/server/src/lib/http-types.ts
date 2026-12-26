// Node-http-based mirrors of Next's `NextApiRequest` / `NextApiResponse`.
//
// The S4 migration (Next Pages Router -> TanStack Start) kept every handler
// written against the Next `(req, res)` shape; `src/server/next-shim.ts` builds
// the concrete req/res objects (Node `Readable` / `PassThrough`) at runtime and
// passes them as `any`. These two types exist only so the handful of in-build
// handlers/helpers that still annotate their params keep a faithful, dependency-
// free type after `next` is removed from the tree. Structurally identical to
// Next's public definitions for the surface we use (`for await` raw bodies,
// `req.headers/query/cookies/body`, `res.status().json()/.send()/.setHeader()`).
import type { IncomingMessage, ServerResponse } from 'node:http';

export type NextApiRequest = IncomingMessage & {
  query: Partial<Record<string, string | string[]>>;
  cookies: Partial<Record<string, string>>;
  body: any;
};

type Send<T> = (body: T) => void;

export type NextApiResponse<Data = any> = ServerResponse & {
  send: Send<Data>;
  json: Send<Data>;
  status: (statusCode: number) => NextApiResponse<Data>;
  redirect(url: string): NextApiResponse<Data>;
  redirect(status: number, url: string): NextApiResponse<Data>;
};
