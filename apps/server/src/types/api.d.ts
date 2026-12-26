import 'next';

declare module 'next' {
  interface NextApiRequest {
    user?: { userId: number; email: string; name: string | null };
  }
}
