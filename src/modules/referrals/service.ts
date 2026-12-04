import { and, eq, inArray, sql } from 'drizzle-orm';
import { db, schema } from '../../db';
import type { ReferralTerms } from '../../db/schema';
import { getSetting } from '../../lib/settings';
import { notify } from '../../lib/notify';
import { logger } from '../../lib/logger';

const { referralRewards, users, payments } = schema;

/**
 * Referral commission: one FIXED ₹ amount per referral, the same for every member (Admin → Referrals).
 * A member earns it ONLY when someone they invited buys a premium plan (their first premium payment).
 * Signing up alone earns nothing; renewals don't earn again.
 * (The reward record keeps a generic { type, value, on } shape so older rewards stay readable.)
 */
export interface ReferralProgram extends ReferralTerms {
  enabled: boolean;
  minPayout: number; // paise — commission is paid out once the balance reaches this
}
export const DEFAULT_PROGRAM: ReferralProgram = { enabled: true, type: 'fixed', value: 50, on: 'first', minPayout: 10000 };

export const programSettings = async (): Promise<ReferralProgram> => {
  const s = { ...DEFAULT_PROGRAM, ...(await getSetting<Partial<ReferralProgram>>('referrals', {})) };
  return s.type === 'fixed' && s.on === 'first' ? s : { ...s, type: 'fixed', value: DEFAULT_PROGRAM.value, on: 'first' };
};

const inr = (paise: number) => `₹${(paise / 100).toLocaleString('en-IN', { maximumFractionDigits: 2 })}`;

/** "₹50 for each friend who takes a premium plan" (older reward types are still described). */
export function describeTerms(t: ReferralTerms): string {
  if (t.type === 'fixed' && t.on === 'first') return `${inr(t.value * 100)} for each friend who takes a premium plan`;
  const what = t.type === 'percent' ? `${t.value}% of` : t.type === 'fixed' ? `${inr(t.value * 100)} for` : `${t.value} free Pro days for`;
  const which = t.on === 'first' ? 'their first premium payment' : 'every premium payment they make';
  return t.type === 'percent' ? `${what} ${which} (excluding GST)` : `${what} ${which}`;
}

/** The terms every referrer earns on (null when the programme is off). Same for all members. */
export async function termsFor(_referrer?: unknown): Promise<ReferralTerms | null> {
  const p = await programSettings();
  return p.enabled ? { type: p.type, value: p.value, on: p.on } : null;
}

/** Called once when a payment succeeds and the plan is activated. */
export async function rewardReferral(payment: typeof payments.$inferSelect, referred: typeof users.$inferSelect) {
  if (!referred.referredById || referred.referredById === referred.id) return;
  const referrer = await db.query.users.findFirst({ where: eq(users.id, referred.referredById) });
  if (!referrer || referrer.status === 'DELETED' || referrer.status === 'BANNED') return;
  const terms = await termsFor(referrer);
  if (!terms || terms.value <= 0) return;
  if (terms.on === 'first') {
    const [{ n }] = await db.select({ n: sql<number>`count(*)`.mapWith(Number) }).from(payments)
      .where(and(eq(payments.userId, referred.id), inArray(payments.status, ['SUCCESS', 'PARTIAL_REFUND', 'REFUNDED'])));
    if (n !== 1) return;
  }
  const basis = Math.max(0, payment.amount - payment.gst);
  const kind = terms.type === 'days' ? 'DAYS' : 'CASH';
  const amount = terms.type === 'percent' ? Math.round((basis * terms.value) / 100) : terms.type === 'fixed' ? Math.round(terms.value * 100) : 0;
  const days = terms.type === 'days' ? Math.round(terms.value) : 0;
  if (kind === 'CASH' && amount <= 0) return; // e.g. a 100% coupon — nothing was paid

  const [row] = await db.insert(referralRewards).values({
    referrerId: referrer.id, referredId: referred.id, paymentId: payment.id, kind, amount, days, basis, terms,
    // Free days are added to the plan right away, so they count as paid.
    ...(kind === 'DAYS' ? { status: 'PAID' as const, paidAt: new Date(), paidRef: 'Added to plan' } : {}),
  }).onConflictDoNothing().returning();
  if (!row) return;

  const who = referred.name || 'Someone you invited';
  if (kind === 'DAYS') {
    const active = referrer.planId !== 'free' && referrer.planUntil && referrer.planUntil > new Date();
    if (active) await db.update(users).set({ planUntil: new Date(referrer.planUntil!.getTime() + days * 86_400_000) }).where(eq(users.id, referrer.id));
    else await db.update(users).set({ bonusDays: sql`${users.bonusDays} + ${days}` }).where(eq(users.id, referrer.id));
    await notify(referrer.id, 'referral', `You earned ${days} free Pro days 🎉`, `${who} took a premium plan.${active ? ' We added the days to your plan.' : ' They will be added when you go Pro.'}`, '/referrals');
  } else {
    await notify(referrer.id, 'referral', `You earned ${inr(amount)} referral commission 🎉`, `${who} took a premium plan. It will be paid to your UPI ID once your balance reaches the payout minimum.`, '/referrals');
  }
  logger.info({ referrer: referrer.id, paymentId: payment.id, kind, amount, days }, 'referral reward');
}

/** A refunded payment takes back commission that hasn't been paid out yet (partly, for a partial refund). */
export async function adjustForRefund(payment: typeof payments.$inferSelect) {
  const r = await db.query.referralRewards.findFirst({ where: eq(referralRewards.paymentId, payment.id) });
  if (!r || r.kind !== 'CASH') return;
  if (r.status !== 'EARNED') {
    if (r.status === 'PAID' && !r.note.includes('refunded')) await db.update(referralRewards).set({ note: `${r.note ? `${r.note} · ` : ''}Payment refunded after payout` }).where(eq(referralRewards.id, r.id));
    return;
  }
  const full = payment.refundAmount >= payment.amount;
  if (full) {
    await db.update(referralRewards).set({ status: 'CANCELLED', note: 'Payment refunded' }).where(eq(referralRewards.id, r.id));
    await notify(r.referrerId, 'referral', 'Referral commission cancelled', `The payment it was based on was refunded, so ${inr(r.amount)} was removed from your balance.`, '/referrals');
    return;
  }
  const kept = Math.max(0, Math.round(r.amount * (1 - payment.refundAmount / payment.amount)));
  await db.update(referralRewards).set({ amount: kept, note: `Reduced after a partial refund (was ${inr(r.amount)})` }).where(eq(referralRewards.id, r.id));
}

/** Totals for one referrer (paise / days). */
export async function referrerTotals(referrerId: string) {
  const [t] = await db.select({
    pending: sql<number>`coalesce(sum(${referralRewards.amount}) filter (where ${referralRewards.kind} = 'CASH' and ${referralRewards.status} = 'EARNED'), 0)`.mapWith(Number),
    paid: sql<number>`coalesce(sum(${referralRewards.amount}) filter (where ${referralRewards.kind} = 'CASH' and ${referralRewards.status} = 'PAID'), 0)`.mapWith(Number),
    days: sql<number>`coalesce(sum(${referralRewards.days}) filter (where ${referralRewards.kind} = 'DAYS' and ${referralRewards.status} <> 'CANCELLED'), 0)`.mapWith(Number),
    rewards: sql<number>`count(*) filter (where ${referralRewards.status} <> 'CANCELLED')`.mapWith(Number),
  }).from(referralRewards).where(eq(referralRewards.referrerId, referrerId));
  return { ...t, earned: t.pending + t.paid };
}

export const UPI_RE = /^[a-zA-Z0-9._-]{2,256}@[a-zA-Z][a-zA-Z0-9]{1,63}$/;
