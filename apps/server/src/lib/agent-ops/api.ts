import type { NextApiRequest, NextApiResponse } from '@/lib/http-types';
import { eq } from 'drizzle-orm';

import { sites } from '@/db/schema';
import { db } from '@/lib/db';
import type { Actor } from './types';

export function parseId(value: string | string[] | undefined): number | null {
  const raw = Array.isArray(value) ? value[0] : value;
  const id = raw ? Number(raw) : NaN;
  return Number.isInteger(id) && id > 0 ? id : null;
}

export function enumValue<T extends readonly string[]>(
  value: unknown,
  allowed: T,
): T[number] | undefined {
  return typeof value === 'string' && allowed.includes(value) ? (value as T[number]) : undefined;
}

export function actorFromRequest(req: NextApiRequest): Actor {
  const user = (req as any).user;
  return { type: 'human', ref: user?.email ?? null };
}

export async function ensureSite(siteId: number): Promise<boolean> {
  const [site] = await db.select({ id: sites.id }).from(sites).where(eq(sites.id, siteId));
  return Boolean(site);
}

export function methodNotAllowed(res: NextApiResponse, methods: string[]) {
  res.setHeader('Allow', methods.join(', '));
  return res.status(405).json({ error: 'Method not allowed' });
}
