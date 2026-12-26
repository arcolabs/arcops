import { createFileRoute } from '@tanstack/react-router';

import { brand } from '@/ui/brand';
import { HomePage } from '@/ui/marketing/home/home-page';
import '@/ui/app.css';
import '@/ui/marketing/marketing.css';

const title = 'Open-Source Product Ops Control Plane for AI Agents';
const description =
  'Unify traffic, multi-engine search (GSC, Bing, Yandex, AI Search), server-verified Stripe revenue, and Email + Telegram support for Claude, ChatGPT, Codex, Antigravity, and Cursor.';

export const Route = createFileRoute('/')({
  head: () => ({
    meta: [
      { title: `${title} | ${brand.name}` },
      { name: 'description', content: description },
      { property: 'og:title', content: title },
      { property: 'og:description', content: description },
      { property: 'og:url', content: brand.url },
      { property: 'og:image', content: brand.ogImage },
      { name: 'twitter:card', content: 'summary_large_image' },
      { name: 'twitter:title', content: title },
      { name: 'twitter:description', content: description },
      { name: 'twitter:image', content: brand.ogImage },
    ],
    links: [{ rel: 'canonical', href: `${brand.url}/` }],
  }),
  component: HomePage,
});
