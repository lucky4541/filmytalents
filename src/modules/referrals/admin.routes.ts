import { Router } from 'express';
import { and, desc, eq, ilike, inArray, or, sql, type SQL } from 'drizzle-orm';
import { z } from 'zod';
import { db, schema } from '../../db';
import { ah, paging, pageResult, parse } from '../../lib/http';
import { badRequest, notFound } from '../../lib/errors';
import { audit } from '../../lib/audit';
import { notify } from '../../lib/notify';
import { setSetting } from '../../lib/settings';
import { maskPhone } from '../../lib/codes';
import { requireAdmin, requirePerm } from '../../middleware/auth';
import { describeTerms, programSettings, referrerTotals, termsFor, type ReferralProgram } from './service';

const { referralRewards: rr, users, payments } = schema;
const inr = (p: number) => `₹${(p / 100).toLocaleString('en-IN', { maximumFractionDigits: 2 })}`;

export const adminReferrals = Router();
adminReferrals.use(requireAdmin, requirePerm('payments'));

/* ---------- Programme settings ---------- */
adminReferrals.get('/settings', ah(async (_req, res) => {
  const p = await programSettings();
  res.json({ settings: p, summary: describeTerms(p) });
}));

adminReferrals.put('/settings', ah(async (req, res) => {
  const b = parse(z.object({
    enabled: z.boolean(),
    amount: z.coerce.number().int('Use a whole rupee amount').min(1, 'Enter at least ₹1').max(100000, 'At most ₹1,00,000 per referral'),
    minPayout: z.coerce.number().int().min(0).max(10_000_000),
  }), req.body);
  const next: ReferralProgram = { enabled: b.enabled, type: 'fixed', value: b.amount, on: 'first', minPayout: b.minPayout };
  await setSetting('referrals', next, req.admin!.id);
  await audit(req, 'referrals', `Referral programme ${b.enabled ? 'on' : 'off'}: ${describeTerms(next)}, payout from ${inr(b.minPayout)}`);
  res.json({ settings: next, summary: describeTerms(next) });
}));

/* ---------- Overview ---------- */
adminReferrals.get('/summary', ah(async (_req, res) => {
  const [[signups], [converted], [money], [refs]] = await Promise.all([
    db.select({ n: sql<number>`count(*)`.mapWith(Number) }).from(users).where(sql`${users.referredById} is not null`),
    db.select({ n: sql<number>`count(distinct ${rr.referredId})`.mapWith(Number) }).from(rr).where(sql`${rr.status} <> 'CANCELLED'`),
    db.select({
      pending: sql<number>`coalesce(sum(${rr.amount}) filter (where ${rr.kind} = 'CASH' and ${rr.status} = 'EARNED'), 0)`.mapWith(Number),
      paid: sql<number>`coalesce(sum(${rr.amount}) filter (where ${rr.kind} = 'CASH' and ${rr.status} = 'PAID'), 0)`.mapWith(Number),
      cancelled: sql<number>`coalesce(sum(${rr.amount}) filter (where ${rr.status} = 'CANCELLED'), 0)`.mapWith(Number),
      days: sql<number>`coalesce(sum(${rr.days}) filter (where ${rr.status} <> 'CANCELLED'), 0)`.mapWith(Number),
      revenue: sql<number>`coalesce(sum(${rr.basis}) filter (where ${rr.status} <> 'CANCELLED'), 0)`.mapWith(Number),
    }).from(rr),
    db.select({ n: sql<number>`count(distinct ${users.referredById})`.mapWith(Number) }).from(users).where(sql`${users.referredById} is not null`),
  ]);
  const p = await programSettings();
  const [due] = await db.select({ n: sql<number>`count(*)`.mapWith(Number) }).from(
    db.select({ id: rr.referrerId }).from(rr).where(and(eq(rr.kind, 'CASH'), eq(rr.status, 'EARNED'))).groupBy(rr.referrerId).having(sql`sum(${rr.amount}) >= ${p.minPayout}`).as('d'));
  res.json({ signups: signups.n, converted: converted.n, conversion: signups.n ? Math.round((converted.n / signups.n) * 100) : 0, referrers: refs.n, payoutsDue: due.n, ...money });
}));

/* ---------- Referrers (one row per member who invited someone) ---------- */
const listQ = z.object({ q: z.string().trim().max(60).optional(), filter: z.enum(['all', 'due', 'earning']).default('all'), page: z.coerce.number().optional(), limit: z.coerce.number().optional() });

adminReferrals.get('/referrers', ah(async (req, res) => {
  const f = parse(listQ, req.query);
  const { page, limit, skip } = paging(f);
  const p = await programSettings();
  const invited = db.select({ by: users.referredById, n: sql<number>`count(*)`.as('n') }).from(users).where(sql`${users.referredById} is not null`).groupBy(users.referredById).as('inv');
  const money = db.select({
    by: rr.referrerId,
    converted: sql<number>`count(distinct ${rr.referredId}) filter (where ${rr.status} <> 'CANCELLED')`.as('converted'),
    pending: sql<number>`coalesce(sum(${rr.amount}) filter (where ${rr.kind} = 'CASH' and ${rr.status} = 'EARNED'), 0)`.as('pending'),
    paid: sql<number>`coalesce(sum(${rr.amount}) filter (where ${rr.kind} = 'CASH' and ${rr.status} = 'PAID'), 0)`.as('paid'),
    days: sql<number>`coalesce(sum(${rr.days}) filter (where ${rr.status} <> 'CANCELLED'), 0)`.as('days'),
  }).from(rr).groupBy(rr.referrerId).as('m');
  const w: SQL[] = [];
  if (f.q) w.push(or(ilike(users.name, `%${f.q}%`), ilike(users.code, `%${f.q}%`), ilike(users.phone, `%${f.q.replace(/\D/g, '') || f.q}%`))!);
  if (f.filter === 'due') w.push(sql`coalesce(${money.pending}, 0) >= ${p.minPayout} and coalesce(${money.pending}, 0) > 0`);
  if (f.filter === 'earning') w.push(sql`coalesce(${money.converted}, 0) > 0`);
  const where = w.length ? and(...w) : undefined;
  const base = db.select({ u: users, invited: invited.n, converted: money.converted, pending: money.pending, paid: money.paid, days: money.days })
    .from(invited).innerJoin(users, eq(users.id, invited.by)).leftJoin(money, eq(money.by, users.id));
  const rows = await base.where(where).orderBy(desc(sql`coalesce(${money.pending}, 0)`), desc(invited.n)).limit(limit).offset(skip);
  const [{ total }] = await db.select({ total: sql<number>`count(*)`.mapWith(Number) }).from(invited).innerJoin(users, eq(users.id, invited.by)).leftJoin(money, eq(money.by, users.id)).where(where);
  res.json(pageResult(rows.map((r) => ({
    user: { id: r.u.id, code: r.u.code, name: r.u.name, avatarUrl: r.u.avatarUrl, phone: maskPhone(r.u.phone), planId: r.u.planId },
    invited: Number(r.invited), converted: Number(r.converted ?? 0), pending: Number(r.pending ?? 0), paid: Number(r.paid ?? 0), days: Number(r.days ?? 0),
    payoutUpi: r.u.payoutUpi,
    due: Number(r.pending ?? 0) > 0 && Number(r.pending ?? 0) >= p.minPayout,
  })), total, page, limit));
}));

/** Full report for one member: their terms, everyone they invited, every reward. */
adminReferrals.get('/referrers/:userId', ah(async (req, res) => {
  const u = await db.query.users.findFirst({ where: eq(users.id, req.params.userId) });
  if (!u) throw notFound('Member');
  const [terms, totals, invited, rewards, p] = await Promise.all([
    termsFor(u), referrerTotals(u.id),
    db.select({ id: users.id, code: users.code, name: users.name, createdAt: users.createdAt, planId: users.planId, planUntil: users.planUntil, status: users.status }).from(users).where(eq(users.referredById, u.id)).orderBy(desc(users.createdAt)).limit(500),
    db.select({ r: rr, name: users.name, code: users.code, invoiceNo: payments.invoiceNo, planId: payments.planId, cycle: payments.cycle, paid: payments.amount, payStatus: payments.status })
      .from(rr).innerJoin(users, eq(users.id, rr.referredId)).innerJoin(payments, eq(payments.id, rr.paymentId)).where(eq(rr.referrerId, u.id)).orderBy(desc(rr.createdAt)).limit(500),
    programSettings(),
  ]);
  const paysBy = await (invited.length ? db.select({ userId: payments.userId, n: sql<number>`count(*)`.mapWith(Number), total: sql<number>`coalesce(sum(${payments.amount} - ${payments.refundAmount}), 0)`.mapWith(Number) })
    .from(payments).where(and(inArray(payments.userId, invited.map((x) => x.id)), inArray(payments.status, ['SUCCESS', 'PARTIAL_REFUND']))).groupBy(payments.userId) : Promise.resolve([]));
  const pm = new Map(paysBy.map((x) => [x.userId, x]));
  const now = new Date();
  res.json({
    user: { id: u.id, code: u.code, name: u.name, avatarUrl: u.avatarUrl, phone: maskPhone(u.phone), payoutUpi: u.payoutUpi, referralCode: u.referralCode },
    terms, termsSummary: terms ? describeTerms(terms) : 'No commission (programme is off)', minPayout: p.minPayout,
    totals,
    invited: invited.map((x) => ({ ...x, isPro: x.planId !== 'free' && !!x.planUntil && x.planUntil > now, payments: pm.get(x.id)?.n ?? 0, spent: pm.get(x.id)?.total ?? 0 })),
    rewards: rewards.map(({ r, ...rest }) => ({ ...r, ...rest })),
  });
}));

/** Mark pending commission as paid (after sending it by UPI / bank). */
adminReferrals.post('/referrers/:userId/payout', ah(async (req, res) => {
  const b = parse(z.object({ reference: z.string().trim().min(3, 'Add the UPI / bank reference').max(120), rewardIds: z.array(z.string()).max(500).optional() }), req.body);
  const u = await db.query.users.findFirst({ where: eq(users.id, req.params.userId), columns: { id: true, code: true, name: true } });
  if (!u) throw notFound('Member');
  const w = [eq(rr.referrerId, u.id), eq(rr.kind, 'CASH'), eq(rr.status, 'EARNED')];
  if (b.rewardIds?.length) w.push(inArray(rr.id, b.rewardIds));
  const rows = await db.update(rr).set({ status: 'PAID', paidAt: new Date(), paidRef: b.reference, paidBy: req.admin!.name }).where(and(...w)).returning();
  if (!rows.length) throw badRequest('Nothing is waiting to be paid for this member');
  const total = rows.reduce((s, r) => s + r.amount, 0);
  await audit(req, 'referrals', `Paid referral commission ${inr(total)} (${rows.length} reward${rows.length === 1 ? '' : 's'}), ref ${b.reference}`, `${u.code} ${u.name}`);
  await notify(u.id, 'referral', `${inr(total)} referral commission paid 💸`, `We sent ${inr(total)} to your UPI ID. Reference: ${b.reference}.`, '/referrals');
  res.json({ paid: rows.length, total });
}));

/* ---------- Rewards ledger ---------- */
const rewardsQ = z.object({ status: z.enum(['EARNED', 'PAID', 'CANCELLED']).optional(), q: z.string().trim().max(60).optional(), page: z.coerce.number().optional(), limit: z.coerce.number().optional() });
const referrer = schema.users;

adminReferrals.get('/rewards', ah(async (req, res) => {
  const f = parse(rewardsQ, req.query);
  const { page, limit, skip } = paging(f);
  const ref = db.select({ id: referrer.id, name: referrer.name, code: referrer.code, payoutUpi: referrer.payoutUpi }).from(referrer).as('ref');
  const w: SQL[] = [];
  if (f.status) w.push(eq(rr.status, f.status));
  if (f.q) w.push(or(ilike(ref.name, `%${f.q}%`), ilike(ref.code, `%${f.q}%`), ilike(users.name, `%${f.q}%`), ilike(users.code, `%${f.q}%`), ilike(payments.invoiceNo, `%${f.q}%`))!);
  const where = w.length ? and(...w) : undefined;
  const q = db.select({ r: rr, refName: ref.name, refCode: ref.code, refId: ref.id, upi: ref.payoutUpi, name: users.name, code: users.code, invoiceNo: payments.invoiceNo, planId: payments.planId, cycle: payments.cycle })
    .from(rr).innerJoin(ref, eq(ref.id, rr.referrerId)).innerJoin(users, eq(users.id, rr.referredId)).innerJoin(payments, eq(payments.id, rr.paymentId));
  const [rows, [{ total }]] = await Promise.all([
    q.where(where).orderBy(desc(rr.createdAt)).limit(limit).offset(skip),
    db.select({ total: sql<number>`count(*)`.mapWith(Number) }).from(rr).innerJoin(ref, eq(ref.id, rr.referrerId)).innerJoin(users, eq(users.id, rr.referredId)).innerJoin(payments, eq(payments.id, rr.paymentId)).where(where),
  ]);
  res.json(pageResult(rows.map(({ r, ...x }) => ({ ...r, ...x })), total, page, limit));
}));

adminReferrals.post('/rewards/:id/cancel', ah(async (req, res) => {
  const b = parse(z.object({ reason: z.string().trim().min(3, 'Add a reason').max(200) }), req.body);
  const r = await db.query.referralRewards.findFirst({ where: eq(rr.id, req.params.id) });
  if (!r) throw notFound('Reward');
  if (r.status !== 'EARNED') throw badRequest('Only unpaid rewards can be cancelled');
  await db.update(rr).set({ status: 'CANCELLED', note: b.reason }).where(eq(rr.id, r.id));
  await audit(req, 'referrals', `Cancelled referral reward ${inr(r.amount)}: ${b.reason}`, r.id);
  await notify(r.referrerId, 'referral', 'A referral reward was cancelled', `${inr(r.amount)} was removed from your balance. Reason: ${b.reason}`, '/referrals');
  res.json({ ok: true });
}));

adminReferrals.get('/export.csv', ah(async (req, res) => {
  const f = parse(rewardsQ, req.query);
  const ref = db.select({ id: referrer.id, name: referrer.name, code: referrer.code, payoutUpi: referrer.payoutUpi }).from(referrer).as('ref');
  const rows = await db.select({ r: rr, refName: ref.name, refCode: ref.code, upi: ref.payoutUpi, name: users.name, code: users.code, invoiceNo: payments.invoiceNo, planId: payments.planId, cycle: payments.cycle })
    .from(rr).innerJoin(ref, eq(ref.id, rr.referrerId)).innerJoin(users, eq(users.id, rr.referredId)).innerJoin(payments, eq(payments.id, rr.paymentId))
    .where(f.status ? eq(rr.status, f.status) : undefined).orderBy(desc(rr.createdAt)).limit(20000);
  const esc = (v: unknown) => { const s = v == null ? '' : String(v); return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };
  const head = ['Date', 'Referrer ID', 'Referrer', 'Referrer UPI', 'Invited member ID', 'Invited member', 'Invoice', 'Plan', 'Paid (excl. GST) ₹', 'Reward type', 'Commission ₹', 'Free days', 'Status', 'Paid on', 'Payout reference', 'Note'];
  const lines = rows.map(({ r, ...x }) => [r.createdAt.toISOString().slice(0, 10), x.refCode, x.refName, x.upi, x.code, x.name, x.invoiceNo, `${x.planId} ${x.cycle}`, (r.basis / 100).toFixed(2), r.kind === 'CASH' ? 'Commission' : 'Free days', (r.amount / 100).toFixed(2), r.days || '', r.status, r.paidAt?.toISOString().slice(0, 10) ?? '', r.paidRef, r.note].map(esc).join(','));
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="referral-rewards-${new Date().toISOString().slice(0, 10)}.csv"`);
  res.send('﻿' + [head.join(','), ...lines].join('\n'));
}));
