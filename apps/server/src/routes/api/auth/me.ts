import { createFileRoute } from '@tanstack/react-router';
import { allMethods } from '@/server/next-shim';

import { db } from '@/lib/db';
import { withAuth } from '@/lib/withAuth';
import { users } from '@/db/schema';
import { eq } from 'drizzle-orm';

const routeHandler = withAuth(async function handler(req, res) {
  if (req.method !== 'GET') {
    return res.status(405).json({ error: 'Method not allowed' });
  }

  const [user] = await db
    .select({ id: users.id, email: users.email, name: users.name })
    .from(users)
    .where(eq(users.id, req.user.userId));

  if (!user) {
    return res.status(404).json({ error: 'User not found' });
  }

  res.status(200).json({ user });
});

export const Route = createFileRoute('/api/auth/me')({
  server: { handlers: allMethods(routeHandler) },
});
