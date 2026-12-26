import { createFileRoute } from '@tanstack/react-router';
import { recordPublicShareLinkView, resolvePublicShareLink } from '@/lib/db/tenant';
import { presentPublicSharedReport } from '@/lib/public-shared-report';

export const Route = createFileRoute('/api/public/shared-reports/$token')({
  server: {
    handlers: {
      GET: async ({ params }) => {
        const headers = new Headers({
          'Content-Type': 'application/json; charset=utf-8',
          'X-Robots-Tag': 'noindex, nofollow',
          'Cache-Control': 'private, no-store',
        });

        const token = typeof params.token === 'string' ? params.token.trim() : '';
        const payload = presentPublicSharedReport(await resolvePublicShareLink(token));
        if (!payload) {
          return new Response(
            JSON.stringify({
              error: {
                code: 'share_link_not_found',
                message: 'This shared report link does not exist or has been revoked.',
              },
            }),
            { status: 404, headers },
          );
        }

        await recordPublicShareLinkView(token).catch(() => {});

        return new Response(JSON.stringify(payload), { status: 200, headers });
      },
    },
  },
});
