import type { Request, Response } from 'express';
import { and, desc, eq, gt, sql } from 'drizzle-orm';
import { db, schema } from '../../db';
import { env } from '../../config/env';
import { castingCode } from '../../lib/codes';

const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const day = (d: Date | null | undefined) => (d ?? new Date()).toISOString().slice(0, 10);

/**
 * GET /sitemap.xml — every open audition, built live. Served on the member site as /sitemap-live.xml
 * (Netlify proxy); the fixed pages are in the site's own sitemap-pages.xml. Member profiles are not listed.
 */
export async function sitemap(_req: Request, res: Response) {
  const base = env.PUBLIC_APP_URL.replace(/\/$/, '');
  const c = schema.castings;
  const casts = await db.select({ code: c.code, at: c.updatedAt }).from(c)
    .where(and(eq(c.status, 'LIVE'), gt(c.deadline, new Date()), sql`(${c.proEarlyAccessHours} = 0 OR ${c.publishedAt} + make_interval(hours => ${c.proEarlyAccessHours}) <= now())`))
    .orderBy(desc(c.publishedAt)).limit(5000);
  const urls = casts.map((r) => `<url><loc>${esc(`${base}/casting-calls/${castingCode(r.code)}`)}</loc><lastmod>${day(r.at)}</lastmod><changefreq>daily</changefreq><priority>0.8</priority></url>`);
  res.type('application/xml').set('Cache-Control', 'public, max-age=3600')
    .send(`<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${urls.join('\n')}\n</urlset>\n`);
}
