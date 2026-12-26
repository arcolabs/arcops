import { createFileRoute } from '@tanstack/react-router';
import { allMethods } from '@/server/next-shim';

import { withAuth } from '@/lib/withAuth';
import { db } from '@/lib/db';
import { sites } from '@/db/schema';
import { eq } from 'drizzle-orm';
import {
  getSiteLink,
  getSiteConnection,
  getDecryptedRefreshToken,
  refreshAccessToken,
  querySearchAnalytics,
} from '@/lib/gsc';
import { resolveGscDateRange } from '@/lib/gsc-date-range';
import { alpha3ToAlpha2 } from '@/lib/iso-countries';

const routeHandler = withAuth(async function handler(req, res) {
  const id = Number(req.query.id);
  if (!Number.isInteger(id) || id <= 0) return res.status(400).json({ error: 'Invalid site id' });
  const { query } = req.query;
  if (!query) return res.status(400).json({ error: 'query required' });
  const range = resolveGscDateRange(req.query);

  const [site] = await db.select({ id: sites.id }).from(sites).where(eq(sites.id, id));
  if (!site) return res.status(404).json({ error: 'Site not found' });

  const link = await getSiteLink(id);
  const conn = await getSiteConnection(id);
  if (!link || link.status === 'disabled' || !conn)
    return res.status(400).json({ error: 'Not connected' });

  let accessToken;
  try {
    const refreshToken = getDecryptedRefreshToken(conn);
    if (!refreshToken)
      return res
        .status(400)
        .json({ error: 'Google authorization is no longer available. Reconnect it.' });
    accessToken = await refreshAccessToken(refreshToken);
  } catch {
    console.error('[GSC keyword] google_search_console_request_failed');
    return res.status(500).json({ error: 'Google Search Console request failed.' });
  }

  const filter = {
    dimensionFilterGroups: [
      {
        filters: [{ dimension: 'query', operator: 'equals', expression: query }],
      },
    ],
  };

  let pages, countries, devices;
  try {
    [pages, countries, devices] = await Promise.all([
      querySearchAnalytics({
        accessToken,
        property: link.gscProperty,
        startDate: range.from,
        endDate: range.to,
        dimensions: ['page'],
        rowLimit: 1000,
        ...filter,
      }),
      querySearchAnalytics({
        accessToken,
        property: link.gscProperty,
        startDate: range.from,
        endDate: range.to,
        dimensions: ['country'],
        rowLimit: 500,
        ...filter,
      }),
      querySearchAnalytics({
        accessToken,
        property: link.gscProperty,
        startDate: range.from,
        endDate: range.to,
        dimensions: ['device'],
        rowLimit: 10,
        ...filter,
      }),
    ]);
  } catch {
    console.error('[GSC keyword] google_search_console_request_failed');
    return res.status(500).json({ error: 'Google Search Console request failed.' });
  }

  const mapRow = (r, key) => ({
    [key]: r.keys?.[0],
    clicks: r.clicks || 0,
    impressions: r.impressions || 0,
    ctr: r.ctr || 0,
    position: r.position || 0,
  });

  return res.status(200).json({
    query,
    period: range.period,
    days: range.days,
    from: range.from,
    to: range.to,
    pages: pages.map((r) => mapRow(r, 'page')).sort((a, b) => b.impressions - a.impressions),
    countries: countries
      .map((r) => ({ ...mapRow(r, 'country'), country_code: alpha3ToAlpha2(r.keys?.[0]) || null }))
      .sort((a, b) => b.impressions - a.impressions),
    devices: devices.map((r) => mapRow(r, 'device')).sort((a, b) => b.impressions - a.impressions),
  });
});

export const Route = createFileRoute('/api/sites/$id/gsc/keyword')({
  server: { handlers: allMethods(routeHandler) },
});
