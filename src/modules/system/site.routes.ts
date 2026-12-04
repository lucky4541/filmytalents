import { Router } from 'express';
import { and, asc, desc, eq, inArray } from 'drizzle-orm';
import { db, schema } from '../../db';
import { ah, parse } from '../../lib/http';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import { badRequest } from '../../lib/errors';
import { getSetting, setSetting } from '../../lib/settings';
import { isPaid, optionalMember } from '../../middleware/auth';
import { publicUser } from '../../lib/serialize';
import { publicCasting, rolesFor } from '../castings/service';

const { catalogueItems, castings, users } = schema;

/** Lists used by forms and filters (crafts, languages, cities, project types, report reasons …). */
export async function catalogue(activeOnly = true) {
  const rows = await db.select().from(catalogueItems).where(activeOnly ? eq(catalogueItems.active, true) : undefined).orderBy(asc(catalogueItems.list), asc(catalogueItems.order), asc(catalogueItems.name));
  const out: Record<string, string[]> = {};
  for (const r of rows) (out[r.list] ??= []).push(r.name);
  return out;
}

export type LaunchSetting = { enabled?: boolean; launchAt?: string | null; title?: string; message?: string; previewKey?: string; ceremonyKey?: string; ceremonySeconds?: number; launchedAt?: string };

/** Secret key that lets the team open the real site while the launch screen is up (Admin → Settings → Launch screen → Preview). */
export async function launchPreviewKey() {
  const l = await getSetting<LaunchSetting>('launch', {});
  if (l.previewKey) return l.previewKey;
  const key = randomBytes(12).toString('base64url');
  await setSetting('launch', { ...l, previewKey: key }, 'system');
  return key;
}

/** Secret key for the launch ceremony link: shows a "Launch now" button that opens the site for everyone. */
export async function launchCeremonyKey() {
  const l = await getSetting<LaunchSetting>('launch', {});
  if (l.ceremonyKey) return l.ceremonyKey;
  const key = randomBytes(12).toString('base64url');
  await setSetting('launch', { ...l, ceremonyKey: key }, 'system');
  return key;
}

const same = (a: unknown, b: string | undefined) => typeof a === 'string' && !!b && a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));

/** What the member app needs to decide whether to show the launch countdown. Opens by itself once launchAt passes. */
export async function launchStatus(preview?: unknown, ceremony?: unknown) {
  const l = await getSetting<LaunchSetting>('launch', {});
  const now = Date.now();
  const at = l.launchAt ? Date.parse(l.launchAt) : NaN;
  const waiting = !!l.enabled && (Number.isNaN(at) || at > now);
  const previewing = waiting && same(preview, l.previewKey);
  return { active: waiting && !previewing, preview: previewing, canLaunch: waiting && same(ceremony, l.ceremonyKey), ceremonySeconds: l.ceremonySeconds ?? 10, launchAt: Number.isNaN(at) ? null : new Date(at).toISOString(), title: l.title ?? '', message: l.message ?? '', serverNow: new Date(now).toISOString() };
}

type Banner = { id: string; audience?: string; startsAt?: string | null; endsAt?: string | null; active?: boolean };

/**
 * Everything the member app needs on start: branding, feature switches, home page content,
 * announcement bar, banners for this viewer (visitor / Free / Pro), catalogue lists and legal text.
 */
export const site = Router();

site.get('/', optionalMember, ah(async (req, res) => {
  const [general, features, home, maintenance, legal, uploads, lists, launch] = await Promise.all([
    getSetting<Record<string, unknown>>('general', {}),
    getSetting<Record<string, boolean>>('features', {}),
    getSetting<{ banners?: Banner[]; featuredCastings?: string[]; featuredTalent?: string[]; [k: string]: unknown }>('home', {}),
    getSetting<{ enabled?: boolean; message?: string }>('maintenance', {}),
    getSetting<Record<string, string>>('legal', {}),
    getSetting<Record<string, number>>('uploads', {}),
    catalogue(),
    launchStatus(req.query.preview, req.query.launch),
  ]);
  const who = !req.user ? 'visitors' : isPaid(req.user) ? 'paid' : 'free';
  const now = Date.now();
  const banners = (home.banners ?? []).filter((b) => b.active !== false && (!b.audience || b.audience === 'all' || b.audience === who)
    && (!b.startsAt || Date.parse(b.startsAt) <= now) && (!b.endsAt || Date.parse(b.endsAt) >= now));

  const fc = home.featuredCastings?.length ? await db.select().from(castings).where(and(inArray(castings.id, home.featuredCastings), eq(castings.status, 'LIVE'))) : [];
  const roles = await rolesFor(fc.map((c) => c.id));
  const ft = home.featuredTalent?.length ? await db.select().from(users).where(and(inArray(users.id, home.featuredTalent), eq(users.status, 'ACTIVE'))) : [];
  const latest = await db.select().from(castings).where(eq(castings.status, 'LIVE')).orderBy(desc(castings.featured), desc(castings.publishedAt)).limit(6);
  const latestRoles = await rolesFor(latest.map((c) => c.id));

  res.json({
    general, features, maintenance, launch, legal, uploads, catalogue: lists,
    home: { ...home, banners, featuredCastings: fc.map((c) => publicCasting(c, roles.get(c.id) ?? [], req.user)), featuredTalent: ft.map(publicUser), latestCastings: latest.map((c) => publicCasting(c, latestRoles.get(c.id) ?? [], req.user)) },
    viewer: who,
  });
}));

/** Small, fast check used by the launch countdown screen. */
site.get('/launch', ah(async (req, res) => { res.json(await launchStatus(req.query.preview, req.query.launch)); }));

/** The "Launch now" button on the ceremony link: opens the site for everyone. */
site.post('/launch/now', ah(async (req, res) => {
  const { key } = parse(z.object({ key: z.string().max(100) }), req.body);
  const l = await getSetting<LaunchSetting>('launch', {});
  if (!same(key, l.ceremonyKey)) throw badRequest('This launch link isn’t valid. Copy it again from Admin → Settings → Launch screen.');
  if (l.enabled) await setSetting('launch', { ...l, enabled: false, launchedAt: new Date().toISOString() }, 'launch-ceremony');
  res.json(await launchStatus());
}));

site.get('/catalogue', ah(async (_req, res) => { res.json(await catalogue()); }));
site.get('/legal/:key', ah(async (req, res) => {
  const legal = await getSetting<Record<string, string>>('legal', {});
  res.json({ key: req.params.key, text: legal[req.params.key] ?? '' });
}));
