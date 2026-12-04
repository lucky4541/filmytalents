import { Router } from 'express';
import { eq } from 'drizzle-orm';
import { db, schema } from '../../db';
import { ah } from '../../lib/http';
import { logger } from '../../lib/logger';
import { recordWebhook, verifyCashfreeWebhook, verifyRazorpayWebhook } from './gateways';
import { adjustForRefund } from '../referrals/service';
import { markFailed, markPaid } from './service';

/**
 * Gateways call these when a payment finishes, even if the member closed the app.
 * Razorpay webhook URL: <API>/api/v1/webhooks/razorpay   (events: payment.captured, order.paid, payment.failed, refund.processed)
 * Cashfree webhook URL: <API>/api/v1/webhooks/cashfree   (PAYMENT_SUCCESS / PAYMENT_FAILED / REFUND_STATUS)
 */
const router = Router();
const { payments } = schema;

const byOrder = (orderId: string) => db.query.payments.findFirst({ where: eq(payments.gatewayOrderId, orderId) });

router.post('/razorpay', ah(async (req, res) => {
  const raw = req.body as Buffer;
  const mode = await verifyRazorpayWebhook(raw, req.header('x-razorpay-signature'));
  if (!mode) {
    logger.warn('razorpay webhook: bad signature');
    await recordWebhook('razorpay', { ok: false, error: req.header('x-razorpay-signature') ? 'Signature didn’t match — check the webhook secret' : 'No signature header' });
    return res.status(400).json({ ok: false });
  }
  let evt: { event: string; payload: Record<string, { entity: Record<string, unknown> }> };
  try { evt = JSON.parse(raw.toString('utf8')); } catch { return res.status(400).json({ ok: false }); }
  evt.payload ??= {};
  await recordWebhook('razorpay', { ok: true, event: evt.event, mode });
  const pay = evt.payload.payment?.entity;
  const orderId = (pay?.order_id ?? evt.payload.order?.entity?.id) as string | undefined;
  if ((evt.event === 'payment.captured' || evt.event === 'order.paid') && orderId) {
    const p = await byOrder(orderId);
    if (p) await markPaid(p.id, { gatewayPaymentId: pay?.id as string, method: pay?.method as string });
  } else if (evt.event === 'payment.failed' && orderId) {
    const p = await byOrder(orderId);
    if (p) await markFailed(p.id, String(pay?.error_description ?? 'Payment failed'));
  } else if (evt.event === 'refund.processed') {
    const r = evt.payload.refund?.entity;
    const p = r ? await db.query.payments.findFirst({ where: eq(payments.gatewayPaymentId, String(r.payment_id)) }) : undefined;
    if (p && !p.refundedAt) {
      const [row] = await db.update(payments).set({ refundedAt: new Date() }).where(eq(payments.id, p.id)).returning();
      await adjustForRefund(row);
    }
  }
  res.json({ ok: true });
}));

router.post('/cashfree', ah(async (req, res) => {
  const raw = req.body as Buffer;
  if (!(await verifyCashfreeWebhook(raw, req.header('x-webhook-signature'), req.header('x-webhook-timestamp')))) {
    logger.warn('cashfree webhook: bad signature');
    await recordWebhook('cashfree', { ok: false, error: 'Signature didn’t match — check the secret key' });
    return res.status(400).json({ ok: false });
  }
  const evt = JSON.parse(raw.toString('utf8')) as { type: string; data: { order?: { order_id: string }; payment?: { cf_payment_id: number | string; payment_group?: string; payment_message?: string }; refund?: { order_id: string; refund_status: string } } };
  await recordWebhook('cashfree', { ok: true, event: evt.type });
  const orderId = evt.data.order?.order_id ?? evt.data.refund?.order_id;
  const p = orderId ? await byOrder(orderId) : undefined;
  if (p) {
    if (evt.type.startsWith('PAYMENT_SUCCESS')) await markPaid(p.id, { gatewayPaymentId: String(evt.data.payment?.cf_payment_id ?? ''), method: evt.data.payment?.payment_group });
    else if (evt.type.startsWith('PAYMENT_FAILED') || evt.type.startsWith('PAYMENT_USER_DROPPED')) await markFailed(p.id, evt.data.payment?.payment_message ?? 'Payment failed');
    else if (evt.type.startsWith('REFUND_STATUS') && evt.data.refund?.refund_status === 'SUCCESS' && !p.refundedAt) await db.update(payments).set({ refundedAt: new Date() }).where(eq(payments.id, p.id));
  }
  res.json({ ok: true });
}));

export default router;
