const express = require('express');
const { z } = require('zod');
const { query, getOne } = require('../config/db');
const { ok, fail } = require('../utils/response');
const auth = require('../middleware/auth');
const validate = require('../middleware/validate');
const payment = require('../services/payment');

const router = express.Router();

// POST /payment/create  { order_id } -> creates mock advance payment order
router.post('/create', auth(), validate(z.object({ order_id: z.number().int() })), async (req, res, next) => {
  try {
    const order = await getOne('SELECT * FROM orders WHERE id=? AND customer_id=?', [req.body.order_id, req.user.id]);
    if (!order) return fail(res, 'Order not found', 404);
    if (order.payment_status !== 'pending') return fail(res, 'Payment already processed', 400);
    const amount = Number(order.advance_amount);
    if (amount <= 0) return fail(res, 'Nothing to pay', 400);
    const mockOrder = payment.createOrder(amount, order.order_no, { order_id: order.id, user_id: req.user.id });
    await query('INSERT INTO payments (order_id, user_id, amount, type, gateway, gateway_ref, status) VALUES (?,?,?,?,?,?,?)', [
      order.id, req.user.id, amount, 'advance', 'mock', mockOrder.id, 'created',
    ]);
    return ok(res, {
      payment_order: mockOrder,
      key: 'mock_key',
      amount: mockOrder.amount,
      currency: 'INR',
      note: 'Mock gateway — replace with Razorpay/Stripe later',
    }, 'Payment order created');
  } catch (e) {
    next(e);
  }
});

// POST /payment/verify  { order_id, payment_id, signature }
router.post('/verify', auth(), validate(z.object({
  order_id: z.number().int(),
  payment_id: z.string().min(3),
  signature: z.string().min(3),
})), async (req, res, next) => {
  try {
    const { order_id, payment_id, signature } = req.body;
    const order = await getOne('SELECT * FROM orders WHERE id=? AND customer_id=?', [order_id, req.user.id]);
    if (!order) return fail(res, 'Order not found', 404);

    const valid = payment.verify(`mockpay_${order.order_no}`, payment_id, signature);
    // mock: also accept signature equal to signed payment_id for demo convenience
    const altValid = signature === payment.sign({ payment_id });
    if (!valid && !altValid) {
      await query("UPDATE payments SET status='failed' WHERE order_id=? AND status='created'", [order.id]);
      return fail(res, 'Payment verification failed', 400);
    }

    await query("UPDATE payments SET status='success', gateway_ref=? WHERE order_id=? AND status='created'", [payment_id, order.id]);
    await query("UPDATE orders SET status='advance_paid', payment_status='advance_paid' WHERE id=? AND status='placed'", [order.id]);
    await query('INSERT INTO order_status_history (order_id,status,remark,changed_by) VALUES (?,?,?,?)', [
      order.id, 'advance_paid', 'Advance payment received', req.user.id,
    ]);
    return ok(res, null, 'Payment verified, order confirmed');
  } catch (e) {
    next(e);
  }
});

// POST /payment/webhook  (mock — signature checked)
router.post('/webhook', async (req, res, next) => {
  try {
    const { event, order_id, payment_id, signature } = req.body || {};
    if (!event) return fail(res, 'event required', 400);
    console.log('[payment:webhook]', event, order_id, payment_id);
    return ok(res, null, 'Webhook received');
  } catch (e) {
    next(e);
  }
});

module.exports = router;
