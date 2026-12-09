const express = require('express');
const { z } = require('zod');
const { query, getOne, tx } = require('../config/db');
const { ok, fail, paginated } = require('../utils/response');
const auth = require('../middleware/auth');
const validate = require('../middleware/validate');
const notify = require('../services/notify');
const env = require('../config/env');

const router = express.Router();
router.use(auth());

const addressSchema = z.object({
  label: z.string().min(2).max(50).default('Home'),
  line1: z.string().min(3).max(255),
  line2: z.string().max(255).optional().or(z.literal('')),
  city: z.string().min(2).max(100),
  state: z.string().max(100).optional().or(z.literal('')),
  pincode: z.string().regex(/^\d{6}$/, '6-digit pincode'),
  lat: z.number().optional(),
  lng: z.number().optional(),
  is_default: z.boolean().optional(),
});

// ===== ADDRESSES =====
router.get('/addresses', async (req, res, next) => {
  try {
    const rows = await query('SELECT * FROM addresses WHERE user_id=? ORDER BY is_default DESC, id DESC', [req.user.id]);
    return ok(res, rows);
  } catch (e) {
    next(e);
  }
});

router.post('/addresses', validate(addressSchema), async (req, res, next) => {
  try {
    const b = req.body;
    if (b.is_default) await query('UPDATE addresses SET is_default=0 WHERE user_id=?', [req.user.id]);
    const r = await query(
      'INSERT INTO addresses (user_id,label,line1,line2,city,state,pincode,lat,lng,is_default) VALUES (?,?,?,?,?,?,?,?,?,?)',
      [req.user.id, b.label, b.line1, b.line2 || null, b.city, b.state || null, b.pincode, b.lat || null, b.lng || null, b.is_default ? 1 : 0]
    );
    const row = await getOne('SELECT * FROM addresses WHERE id=?', [r.insertId]);
    return ok(res, row, 'Address added', 201);
  } catch (e) {
    next(e);
  }
});

router.put('/addresses/:id', validate(addressSchema.partial()), async (req, res, next) => {
  try {
    const existing = await getOne('SELECT * FROM addresses WHERE id=? AND user_id=?', [req.params.id, req.user.id]);
    if (!existing) return fail(res, 'Address not found', 404);
    const b = { ...existing, ...req.body };
    if (b.is_default) await query('UPDATE addresses SET is_default=0 WHERE user_id=?', [req.user.id]);
    await query(
      'UPDATE addresses SET label=?, line1=?, line2=?, city=?, state=?, pincode=?, lat=?, lng=?, is_default=? WHERE id=?',
      [b.label, b.line1, b.line2, b.city, b.state, b.pincode, b.lat, b.lng, b.is_default ? 1 : 0, existing.id]
    );
    return ok(res, null, 'Address updated');
  } catch (e) {
    next(e);
  }
});

router.delete('/addresses/:id', async (req, res, next) => {
  try {
    await query('DELETE FROM addresses WHERE id=? AND user_id=?', [req.params.id, req.user.id]);
    return ok(res, null, 'Address deleted');
  } catch (e) {
    next(e);
  }
});

// ===== ORDERS =====
const orderItemSchema = z.object({
  product_id: z.number().int(),
  qty: z.number().positive(),
});

const placeOrderSchema = z.object({
  address_id: z.number().int(),
  delivery_type: z.enum(['delivery', 'porter', 'pickup', 'custom']).default('delivery'),
  items: z.array(orderItemSchema).min(1),
  note: z.string().max(1000).optional().or(z.literal('')),
  coupon_code: z.string().max(50).optional().or(z.literal('')),
  scheduled_at: z.string().optional(),
});

async function calcOrder(items) {
  let subtotal = 0;
  const lines = [];
  for (const it of items) {
    const p = await getOne(
      `SELECT p.id, p.name, p.price, p.stock_qty, p.min_order_qty, u.shortcode AS unit
       FROM products p JOIN units u ON u.id=p.unit_id WHERE p.id=? AND p.is_active=1`,
      [it.product_id]
    );
    if (!p) throw Object.assign(new Error(`Product ${it.product_id} not available`), { status: 400 });
    const total = Number(p.price) * Number(it.qty);
    subtotal += total;
    lines.push({ ...p, qty: it.qty, price: Number(p.price), total });
  }
  return { subtotal: Math.round(subtotal * 100) / 100, lines };
}

// POST /customer/orders  (place order)
router.post('/orders', validate(placeOrderSchema), async (req, res, next) => {
  try {
    const b = req.body;
    const addr = await getOne('SELECT * FROM addresses WHERE id=? AND user_id=?', [b.address_id, req.user.id]);
    if (!addr && b.delivery_type !== 'pickup') return fail(res, 'Address not found', 404);

    const { subtotal, lines } = await calcOrder(b.items);
    if (subtotal <= 0) return fail(res, 'Invalid order total', 400);

    let discount = 0;
    let couponCode = null;
    if (b.coupon_code) {
      const c = await getOne('SELECT * FROM coupons WHERE code=? AND is_active=1', [b.coupon_code.toUpperCase()]);
      if (c && (!c.usage_limit || c.used_count < c.usage_limit) && subtotal >= Number(c.min_order)) {
        discount = c.type === 'percent' ? (subtotal * Number(c.value)) / 100 : Number(c.value);
        if (c.max_discount) discount = Math.min(discount, Number(c.max_discount));
        discount = Math.round(discount * 100) / 100;
        couponCode = c.code;
      }
    }

    const feePercent = env.platform.feePercent;
    const platformFee = Math.round(((subtotal - discount) * feePercent) / 100 * 100) / 100;
    const deliveryFee = b.delivery_type === 'pickup' ? 0 : 0;
    const total = Math.max(0, Math.round((subtotal - discount + platformFee + deliveryFee) * 100) / 100);
    const advanceAmount = Math.round((total * env.platform.advancePercent) / 100 * 100) / 100;

    // vendor assignment: assigned via customer->vendor map (referrals style) else best rated+sequence
    let vendorUser = await getOne(
      `SELECT u.id FROM users u JOIN vendors v ON v.user_id=u.id
       WHERE v.status='approved' AND u.is_active=1 ORDER BY v.rating_avg DESC, v.sequence ASC LIMIT 1`
    );

    const orderNo = `EB${Date.now()}${Math.floor(Math.random() * 90 + 10)}`;

    const orderId = await tx(async (conn) => {
      const [r] = await conn.query(
        `INSERT INTO orders (order_no,customer_id,vendor_id,address_id,status,delivery_type,note,
           subtotal,platform_fee,delivery_fee,discount,total,advance_percent,advance_amount,balance_amount,
           coupon_code,scheduled_at)
         VALUES (?,?,?,?, 'placed', ?, ?, ?,?,?,?,?,?,?,?,?,?,?)`,
        [
          orderNo,
          req.user.id,
          vendorUser ? vendorUser.id : null,
          addr ? addr.id : null,
          b.delivery_type,
          b.note || null,
          subtotal,
          platformFee,
          deliveryFee,
          discount,
          total,
          env.platform.advancePercent,
          advanceAmount,
          Math.round((total - advanceAmount) * 100) / 100,
          couponCode,
          b.scheduled_at || null,
        ]
      );
      const oid = r.insertId;
      for (const line of lines) {
        await conn.query(
          'INSERT INTO order_items (order_id,product_id,product_name,unit_shortcode,qty,price,total) VALUES (?,?,?,?,?,?,?)',
          [oid, line.id, line.name, line.unit, line.qty, line.price, line.total]
        );
      }
      await conn.query('INSERT INTO order_status_history (order_id,status,remark) VALUES (?,?,?)', [
        oid,
        'placed',
        'Order placed',
      ]);
      if (couponCode) {
        await conn.query(
          `INSERT INTO coupon_assignments (coupon_id, user_id, used_at)
           SELECT id, ?, NOW() FROM coupons WHERE code = ?`,
          [req.user.id, couponCode]
        );
        await conn.query('UPDATE coupons SET used_count = used_count + 1 WHERE code = ?', [couponCode]);
      }
      return oid;
    });

    const order = await getOne('SELECT * FROM orders WHERE id=?', [orderId]);
    await notify.notifyUser(req.user.id, 'order_placed', 'push', { order_no: orderNo, total }, 'Order placed');
    await notify.notifyUser(req.user.id, 'order_placed', 'email', { order_no: orderNo, total });
    await notify.notifyUser(req.user.id, 'order_placed', 'whatsapp', { order_no: orderNo, total });
    if (vendorUser) {
      await notify.notifyUser(vendorUser.id, 'vendor_new_order', 'email', { order_no: orderNo, total });
      await notify.notifyUser(vendorUser.id, 'vendor_new_order', 'whatsapp', { order_no: orderNo, total });
    }

    return ok(res, { order, items: lines, advance_to_pay: advanceAmount }, 'Order placed', 201);
  } catch (e) {
    next(e);
  }
});

// GET /customer/orders
router.get('/orders', async (req, res, next) => {
  try {
    const page = Math.max(1, Number(req.query.page) || 1);
    const limit = Math.min(50, Number(req.query.limit) || 10);
    const offset = (page - 1) * limit;
    const params = [req.user.id];
    let where = 'o.customer_id = ?';
    if (req.query.status) {
      where += ' AND o.status = ?';
      params.push(req.query.status);
    }
    const [{ total }] = await query(`SELECT COUNT(*) total FROM orders o WHERE ${where}`, params);
    const items = await query(
      `SELECT o.*, (SELECT COUNT(*) FROM order_items oi WHERE oi.order_id=o.id) AS item_count,
              v.shop_name AS vendor_shop_name
       FROM orders o LEFT JOIN vendors v ON v.id=o.vendor_id
       WHERE ${where} ORDER BY o.id DESC LIMIT ? OFFSET ?`,
      [...params, limit, offset]
    );
    return paginated(res, { items, total, page, limit });
  } catch (e) {
    next(e);
  }
});

// GET /customer/orders/:id
router.get('/orders/:id', async (req, res, next) => {
  try {
    const order = await getOne(
      `SELECT o.*, a.label AS addr_label, a.line1 AS addr_line1, a.city AS addr_city, a.pincode AS addr_pincode,
              v.shop_name AS vendor_shop_name, u.name AS customer_name, u.phone AS customer_phone
       FROM orders o
       LEFT JOIN addresses a ON a.id=o.address_id
       LEFT JOIN vendors v ON v.id=o.vendor_id
       LEFT JOIN users u ON u.id=o.customer_id
       WHERE o.id=? AND o.customer_id=?`,
      [req.params.id, req.user.id]
    );
    if (!order) return fail(res, 'Order not found', 404);
    const items = await query('SELECT * FROM order_items WHERE order_id=?', [order.id]);
    const history = await query('SELECT status, remark, created_at FROM order_status_history WHERE order_id=? ORDER BY id', [
      order.id,
    ]);
    const modifications = await query('SELECT * FROM order_modifications WHERE order_id=? ORDER BY id DESC', [order.id]);
    const payments = await query('SELECT id, amount, type, gateway, status, created_at FROM payments WHERE order_id=?', [
      order.id,
    ]);
    return ok(res, { order, items, history, modifications, payments });
  } catch (e) {
    next(e);
  }
});

// POST /customer/orders/:id/cancel
router.post('/orders/:id/cancel', async (req, res, next) => {
  try {
    const order = await getOne('SELECT * FROM orders WHERE id=? AND customer_id=?', [req.params.id, req.user.id]);
    if (!order) return fail(res, 'Order not found', 404);
    const cancelable = ['placed', 'advance_paid', 'vendor_accepted', 'preparing'];
    if (!cancelable.includes(order.status)) return fail(res, 'Order cannot be cancelled now', 400);
    await query('UPDATE orders SET status=?, cancel_reason=? WHERE id=?', [
      'cancelled',
      req.body.reason || 'Customer cancelled',
      order.id,
    ]);
    await query('INSERT INTO order_status_history (order_id,status,remark,changed_by) VALUES (?,?,?,?)', [
      order.id,
      'cancelled',
      req.body.reason || 'Customer cancelled',
      req.user.id,
    ]);
    if (Number(order.advance_amount) > 0) {
      await query('INSERT INTO refunds (order_id, amount, reason, status) VALUES (?,?,?,?)', [
        order.id,
        order.advance_amount,
        'Order cancelled',
        'pending',
      ]);
      await query('UPDATE orders SET payment_status=? WHERE id=?', ['refunded', order.id]);
    }
    return ok(res, null, 'Order cancelled');
  } catch (e) {
    next(e);
  }
});

// POST /customer/orders/:id/modification-response  { modification_id, approve }
router.post(
  '/orders/:id/modification-response',
  validate(z.object({ modification_id: z.number().int(), approve: z.boolean() })),
  async (req, res, next) => {
    try {
      const { modification_id, approve } = req.body;
      const order = await getOne('SELECT * FROM orders WHERE id=? AND customer_id=?', [req.params.id, req.user.id]);
      if (!order) return fail(res, 'Order not found', 404);
      const mod = await getOne('SELECT * FROM order_modifications WHERE id=? AND order_id=? AND status=?', [
        modification_id,
        order.id,
        'requested',
      ]);
      if (!mod) return fail(res, 'Modification request not found', 404);

      await query('UPDATE order_modifications SET status=?, decided_by=?, decided_at=NOW() WHERE id=?', [
        approve ? 'approved' : 'rejected',
        req.user.id,
        mod.id,
      ]);

      if (approve && mod.type === 'replace' && mod.proposed_product_id) {
        await query('UPDATE order_items SET status=? WHERE id=?', ['replaced', mod.item_id]);
        const p = await getOne('SELECT p.name, p.price, u.shortcode unit FROM products p JOIN units u ON u.id=p.unit_id WHERE p.id=?', [
          mod.proposed_product_id,
        ]);
        if (p) {
          const qty = mod.proposed_qty || 1;
          await query(
            'INSERT INTO order_items (order_id,product_id,product_name,unit_shortcode,qty,price,total) VALUES (?,?,?,?,?,?,?)',
            [order.id, mod.proposed_product_id, p.name, p.unit, qty, mod.proposed_price || p.price, (mod.proposed_price || p.price) * qty]
          );
        }
      } else if (approve && mod.type === 'quantity') {
        await query('UPDATE order_items SET qty=?, total=price*? WHERE id=?', [mod.proposed_qty, mod.proposed_qty, mod.item_id]);
      } else if (!approve) {
        await query('UPDATE order_items SET status=? WHERE id=?', ['active', mod.item_id]);
      }

      const newStatus = approve ? 'vendor_accepted' : 'preparing';
      await query('UPDATE orders SET status=? WHERE id=?', [newStatus, order.id]);
      await query('INSERT INTO order_status_history (order_id,status,remark,changed_by) VALUES (?,?,?,?)', [
        order.id,
        newStatus,
        approve ? 'Modification approved' : 'Modification rejected',
        req.user.id,
      ]);
      return ok(res, null, approve ? 'Modification approved' : 'Modification rejected');
    } catch (e) {
      next(e);
    }
  }
);

// POST /customer/orders/:id/rate  { rating, comment }
router.post(
  '/orders/:id/rate',
  validate(z.object({ rating: z.number().int().min(1).max(5), comment: z.string().max(1000).optional() })),
  async (req, res, next) => {
    try {
      const order = await getOne('SELECT * FROM orders WHERE id=? AND customer_id=?', [req.params.id, req.user.id]);
      if (!order) return fail(res, 'Order not found', 404);
      if (order.status !== 'delivered') return fail(res, 'Can rate only delivered orders', 400);
      await query('INSERT INTO reviews (order_id, vendor_id, user_id, rating, comment) VALUES (?,?,?,?,?)', [
        order.id,
        order.vendor_id,
        req.user.id,
        req.body.rating,
        req.body.comment || null,
      ]);
      if (order.vendor_id) {
        await query(
          `UPDATE vendors ve SET
            rating_count = (SELECT COUNT(*) FROM reviews WHERE vendor_id=ve.id AND is_active=1),
            rating_avg = (SELECT IFNULL(ROUND(AVG(rating),2),0) FROM reviews WHERE vendor_id=ve.id AND is_active=1)
           WHERE ve.id = ?`,
          [order.vendor_id]
        );
      }
      return ok(res, null, 'Thanks for your rating');
    } catch (e) {
      next(e);
    }
  }
);

// ===== COMPLAINTS =====
router.get('/complaints', async (req, res, next) => {
  try {
    const rows = await query('SELECT * FROM complaints WHERE user_id=? ORDER BY id DESC', [req.user.id]);
    return ok(res, rows);
  } catch (e) {
    next(e);
  }
});

router.post(
  '/complaints',
  validate(z.object({ subject: z.string().min(3).max(200), message: z.string().min(5).max(5000), order_id: z.number().int().optional() })),
  async (req, res, next) => {
    try {
      const r = await query('INSERT INTO complaints (user_id, order_id, subject, message) VALUES (?,?,?,?)', [
        req.user.id,
        req.body.order_id || null,
        req.body.subject,
        req.body.message,
      ]);
      return ok(res, { id: r.insertId }, 'Complaint submitted', 201);
    } catch (e) {
      next(e);
    }
  }
);

// ===== NOTIFICATIONS =====
router.get('/notifications', async (req, res, next) => {
  try {
    const rows = await query('SELECT * FROM notifications WHERE user_id=? ORDER BY id DESC LIMIT 50', [req.user.id]);
    return ok(res, rows);
  } catch (e) {
    next(e);
  }
});

router.post('/notifications/read-all', async (req, res, next) => {
  try {
    await query('UPDATE notifications SET is_read=1 WHERE user_id=?', [req.user.id]);
    return ok(res, null, 'All marked read');
  } catch (e) {
    next(e);
  }
});

// ===== PROFILE / REFERRAL =====
router.get('/referral', async (req, res, next) => {
  try {
    let ref = await getOne('SELECT * FROM referrals WHERE user_id=?', [req.user.id]);
    if (!ref) {
      const code = `EB${req.user.id}${Date.now().toString(36).toUpperCase().slice(-5)}`;
      await query('INSERT INTO referrals (code, user_id) VALUES (?,?)', [code, req.user.id]);
      ref = await getOne('SELECT * FROM referrals WHERE user_id=?', [req.user.id]);
    }
    const earnings = await query('SELECT * FROM referral_earnings WHERE user_id=? ORDER BY id DESC', [req.user.id]);
    const referred = await query(
      'SELECT COUNT(*) c FROM referrals WHERE referred_user_id=? OR user_id=?',
      [req.user.id, req.user.id]
    );
    return ok(res, { code: ref.code, earnings, referred_count: referred[0].c });
  } catch (e) {
    next(e);
  }
});

module.exports = router;
