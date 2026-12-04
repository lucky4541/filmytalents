import { beforeAll, describe, expect, it } from 'vitest';
import { api, auth, loginAdmin, loginMember } from './helpers';

let admin: Awaited<ReturnType<typeof loginAdmin>>;
const billing = { name: 'Test Payer', email: 'payer@example.com', state: 'Telangana' };

async function buy(token: string, cycle = 'MONTHLY') {
  const o = await api().post('/api/v1/payments/order').set(auth(token)).send({ planId: 'pro', cycle, billing });
  expect(o.status).toBe(201);
  const v = await api().post('/api/v1/payments/verify').set(auth(token)).send({ paymentId: o.body.paymentId, mock: 'success', method: 'UPI' });
  expect(v.body.status).toBe('SUCCESS');
  return v.body.payment as { id: string; amount: number; gst: number };
}
const mine = async (token: string) => (await api().get('/api/v1/me/referrals').set(auth(token))).body;
const setProgram = (b: Record<string, unknown>) => api().put('/api/v1/admin/referrals/settings').set(auth(admin.token)).send(b);

beforeAll(async () => {
  admin = await loginAdmin();
  expect((await setProgram({ enabled: true, amount: 50, minPayout: 10000 })).status).toBe(200);
});

describe('referral commission (fixed ₹ per referral)', () => {
  it('nothing for a sign-up; ₹50 once when the friend takes premium; renewals earn nothing more', async () => {
    const a = await loginMember();
    const b = await loginMember(undefined, { referralCode: a.user.referralCode });
    let r = await mine(a.token);
    expect(r.joined).toBe(1);
    expect(r.totals.earned).toBe(0);
    expect(r.terms).toBe('₹50 for each friend who takes a premium plan');

    await buy(b.token, 'YEARLY');
    r = await mine(a.token);
    expect(r.totals.pending).toBe(5000); // same ₹50 whatever plan they bought
    expect(r.upgraded).toBe(1);
    expect(r.items[0].earned).toBe(5000);

    await buy(b.token); // renewal → no second reward
    expect((await mine(a.token)).rewards).toHaveLength(1);
  });

  it('each referral earns the fixed amount; report, payout, export', async () => {
    const a = await loginMember();
    const b = await loginMember(undefined, { referralCode: a.user.referralCode });
    const c = await loginMember(undefined, { referralCode: a.user.referralCode });
    await loginMember(undefined, { referralCode: a.user.referralCode }); // stays free
    await setProgram({ enabled: true, amount: 75, minPayout: 10000 });
    await buy(b.token); await buy(c.token);
    let r = await mine(a.token);
    expect(r.joined).toBe(3);
    expect(r.totals.pending).toBe(15000);

    const list = await api().get('/api/v1/admin/referrals/referrers?filter=due').set(auth(admin.token));
    expect(list.body.items.find((x: { user: { id: string } }) => x.user.id === a.user.id)).toMatchObject({ invited: 3, converted: 2, pending: 15000, due: true });
    const rep = await api().get(`/api/v1/admin/referrals/referrers/${a.user.id}`).set(auth(admin.token));
    expect(rep.body.invited).toHaveLength(3);
    expect(rep.body.rewards).toHaveLength(2);

    expect((await api().patch('/api/v1/me/referrals/payout').set(auth(a.token)).send({ upi: 'not a upi' })).status).toBe(400);
    expect((await api().patch('/api/v1/me/referrals/payout').set(auth(a.token)).send({ upi: 'asha@okaxis' })).status).toBe(200);
    const pay = await api().post(`/api/v1/admin/referrals/referrers/${a.user.id}/payout`).set(auth(admin.token)).send({ reference: 'UPI 412345678901' });
    expect(pay.body).toEqual({ paid: 2, total: 15000 });
    r = await mine(a.token);
    expect(r).toMatchObject({ payoutUpi: 'asha@okaxis', totals: { pending: 0, paid: 15000 } });
    expect((await api().post(`/api/v1/admin/referrals/referrers/${a.user.id}/payout`).set(auth(admin.token)).send({ reference: 'again' })).status).toBe(400);
    expect((await api().get('/api/v1/admin/referrals/export.csv').set(auth(admin.token))).text).toContain('UPI 412345678901');
    await setProgram({ enabled: true, amount: 50, minPayout: 10000 });
  });

  it('a refunded payment cancels its unpaid commission', async () => {
    const a = await loginMember();
    const b = await loginMember(undefined, { referralCode: a.user.referralCode });
    const p = await buy(b.token);
    expect((await mine(a.token)).totals.pending).toBe(5000);
    expect((await api().post(`/api/v1/admin/payments/${p.id}/refund`).set(auth(admin.token)).send({ reason: 'Asked for refund' })).status).toBe(200);
    const r = await mine(a.token);
    expect(r.totals.pending).toBe(0);
    expect(r.rewards[0].status).toBe('CANCELLED');
  });

  it('validates the amount; programme off → nothing earned', async () => {
    expect((await setProgram({ enabled: true, amount: 0, minPayout: 0 })).status).toBe(400);
    expect((await setProgram({ enabled: true, amount: 10.5, minPayout: 0 })).status).toBe(400);
    await setProgram({ enabled: false, amount: 50, minPayout: 10000 });
    const a = await loginMember();
    const b = await loginMember(undefined, { referralCode: a.user.referralCode });
    await buy(b.token);
    const r = await mine(a.token);
    expect(r.active).toBe(false);
    expect(r.totals.earned).toBe(0);
    await setProgram({ enabled: true, amount: 50, minPayout: 10000 });
  });
});
