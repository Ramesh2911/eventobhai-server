const express = require('express');
const { z } = require('zod');
const { query, getOne, tx } = require('../config/db');
const { ok, fail, paginated } = require('../utils/response');
const auth = require('../middleware/auth');
const role = require('../middleware/role');
const validate = require('../middleware/validate');
const notify = require('../services/notify');
const { maskDocNumber } = require('../utils/mask');

const router = express.Router();
router.use(auth(), role('vendor', 'admin'));

async function getVendor(userId) {
  return getOne('SELECT * FROM vendors WHERE user_id=?', [userId]);
}

async function vendorId(req) {
  const v = await getVendor(req.user.role === 'admin' && req.query.vendor_user ? req.query.vendor_user : req.user.id);
  return v;
}

// GET /vendor/me
router.get('/me', async (req, res, next) => {
  try {
    const v = await getVendor(req.user.id);
    if (!v) return fail(res, 'Vendor profile not found', 404);
    const areas = await query('SELECT * FROM vendor_service_areas WHERE vendor_id=?', [v.id]);
    const cats = await query(
      'SELECT c.id, c.name, c.slug FROM vendor_categories vc JOIN categories c ON c.id=vc.category_id WHERE vc.vendor_id=?',
      [v.id]
    );
    const kyc = await query(
      'SELECT id, kyc_type, LEFT(doc_number,3) AS doc_masked, status, created_at FROM vendor_kyc WHERE vendor_id=?',
      [v.id]
    );
    return ok(res, { vendor: v, areas, categories: cats, kyc });
  } catch (e) {
    next(e);
  }
});

// POST /vendor/register  (customer -> vendor registration)
const registerSchema = z.object({
  shop_name: z.string().min(3).max(150),
  business_type: z.string().max(80).optional().or(z.literal('')),
  description: z.string().max(2000).optional().or(z.literal('')),
  categories: z.array(z.number().int()).default([]),
  areas: z.array(z.object({ city: z.string().min(2), pincode: z.string().regex(/^\d{6}$/) })).default([]),
});

router.post('/register', validate(registerSchema), async (req, res, next) => {
  try {
    const existing = await getVendor(req.user.id);
    if (existing) return fail(res, 'Vendor already registered', 409);
    const b = req.body;
    const slug = b.shop_name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') + '-' + Date.now().toString(36);
    const vid = await tx(async (conn) => {
      const [r] = await conn.query(
        'INSERT INTO vendors (user_id, shop_name, shop_slug, business_type, description) VALUES (?,?,?,?,?)',
        [req.user.id, b.shop_name, slug, b.business_type || null, b.description || null]
      );
      for (const cid of b.categories) {
        await conn.query('INSERT IGNORE INTO vendor_categories (vendor_id, category_id) VALUES (?,?)', [r.insertId, cid]);
      }
      for (const a of b.areas) {
        await conn.query('INSERT IGNORE INTO vendor_service_areas (vendor_id, city, pincode) VALUES (?,?,?)', [
          r.insertId,
          a.city,
          a.pincode,
        ]);
      }
      return r.insertId;
    });
    await query('UPDATE users SET role=? WHERE id=?', ['vendor', req.user.id]);
    return ok(res, { vendor_id: vid }, 'Vendor registration submitted, pending approval', 201);
  } catch (e) {
    next(e);
  }
});

// PUT /vendor/profile
router.put('/profile', async (req, res, next) => {
  try {
    const v = await getVendor(req.user.id);
    if (!v) return fail(res, 'Vendor not found', 404);
    const { shop_name, description, business_type } = req.body;
    await query('UPDATE vendors SET shop_name=COALESCE(?,shop_name), description=COALESCE(?,description), business_type=COALESCE(?,business_type) WHERE id=?', [
      shop_name || null,
      description || null,
      business_type || null,
      v.id,
    ]);
    return ok(res, null, 'Profile updated');
  } catch (e) {
    next(e);
  }
});

// ===== KYC =====
router.post(
  '/kyc',
  validate(
    z.object({
      kyc_type: z.enum(['aadhaar', 'pan', 'gst', 'shop_act', 'other']),
      doc_number: z.string().min(4).max(100).optional().or(z.literal('')),
      doc_file: z.string().max(500).optional().or(z.literal('')),
    })
  ),
  async (req, res, next) => {
    try {
      const v = await getVendor(req.user.id);
      if (!v) return fail(res, 'Vendor not found', 404);
      const r = await query('INSERT INTO vendor_kyc (vendor_id, kyc_type, doc_number, doc_file) VALUES (?,?,?,?)', [
        v.id,
        req.body.kyc_type,
        req.body.doc_number || null,
        req.body.doc_file || null,
      ]);
      return ok(res, { id: r.insertId }, 'KYC submitted', 201);
    } catch (e) {
      next(e);
    }
  }
);

// ===== SERVICE AREAS =====
router.post(
  '/areas',
  validate(z.object({ city: z.string().min(2), pincode: z.string().regex(/^\d{6}$/) })),
  async (req, res, next) => {
    try {
      const v = await getVendor(req.user.id);
      if (!v) return fail(res, 'Vendor not found', 404);
      await query('INSERT IGNORE INTO vendor_service_areas (vendor_id, city, pincode) VALUES (?,?,?)', [
        v.id,
        req.body.city,
        req.body.pincode,
      ]);
      return ok(res, null, 'Area added');
    } catch (e) {
      next(e);
    }
  }
);

router.delete('/areas/:id', async (req, res, next) => {
  try {
    const v = await getVendor(req.user.id);
    await query('DELETE FROM vendor_service_areas WHERE id=? AND vendor_id=?', [req.params.id, v.id]);
    return ok(res, null, 'Area removed');
  } catch (e) {
    next(e);
  }
});

// ===== PRODUCTS =====
router.get('/products', async (req, res, next) => {
  try {
    const v = await getVendor(req.user.id);
    if (!v) return fail(res, 'Vendor not found', 404);
    const page = Math.max(1, Number(req.query.page) || 1);
    const limit = Math.min(50, Number(req.query.limit) || 20);
    const offset = (page - 1) * limit;
    const [{ total }] = await query('SELECT COUNT(*) total FROM products WHERE vendor_id=?', [v.id]);
    const items = await query(
      `SELECT p.*, u.shortcode AS unit, c.name AS category_name
       FROM products p JOIN units u ON u.id=p.unit_id JOIN categories c ON c.id=p.category_id
       WHERE p.vendor_id=? ORDER BY p.id DESC LIMIT ? OFFSET ?`,
      [v.id, limit, offset]
    );
    return paginated(res, { items, total, page, limit });
  } catch (e) {
    next(e);
  }
});

const productSchema = z.object({
  category_id: z.number().int(),
  unit_id: z.number().int(),
  name: z.string().min(2).max(200),
  description: z.string().max(5000).optional().or(z.literal('')),
  price: z.number().positive(),
  mrp: z.number().positive().optional(),
  stock_qty: z.number().min(0).default(100),
  min_order_qty: z.number().positive().default(1),
  image: z.string().max(500).optional().or(z.literal('')),
  is_active: z.boolean().default(true),
});

router.post('/products', validate(productSchema), async (req, res, next) => {
  try {
    const v = await getVendor(req.user.id);
    if (!v) return fail(res, 'Vendor not found', 404);
    if (v.status !== 'approved') return fail(res, 'Vendor not approved yet', 403);
    const b = req.body;
    const slug = b.name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') + '-' + Date.now().toString(36);
    const r = await query(
      `INSERT INTO products (category_id, unit_id, vendor_id, name, slug, description, image, base_price, price, mrp, stock_qty, min_order_qty, is_active)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      [b.category_id, b.unit_id, v.id, b.name, slug, b.description || null, b.image || null, b.price, b.price, b.mrp || null, b.stock_qty, b.min_order_qty, b.is_active ? 1 : 0]
    );
    await query('INSERT INTO product_prices (product_id, price, effective_date, created_by) VALUES (?,?,CURDATE(),?)', [r.insertId, b.price, req.user.id]);
    return ok(res, { id: r.insertId }, 'Product added', 201);
  } catch (e) {
    next(e);
  }
});

router.put('/products/:id', validate(productSchema.partial()), async (req, res, next) => {
  try {
    const v = await getVendor(req.user.id);
    const p = await getOne('SELECT * FROM products WHERE id=? AND vendor_id=?', [req.params.id, v.id]);
    if (!p) return fail(res, 'Product not found', 404);
    const b = { ...p, ...req.body };
    await query(
      `UPDATE products SET category_id=?, unit_id=?, name=?, description=?, image=?, price=?, mrp=?, stock_qty=?, min_order_qty=?, is_active=? WHERE id=?`,
      [b.category_id, b.unit_id, b.name, b.description, b.image, b.price, b.mrp, b.stock_qty, b.min_order_qty, b.is_active ? 1 : 0, p.id]
    );
    if (req.body.price && Number(req.body.price) !== Number(p.price)) {
      await query('INSERT INTO product_prices (product_id, price, effective_date, created_by) VALUES (?,?,CURDATE(),?)', [p.id, req.body.price, req.user.id]);
    }
    return ok(res, null, 'Product updated');
  } catch (e) {
    next(e);
  }
});

router.delete('/products/:id', async (req, res, next) => {
  try {
    const v = await getVendor(req.user.id);
    const r = await query('DELETE FROM products WHERE id=? AND vendor_id=?', [req.params.id, v.id]);
    if (!r.affectedRows) return fail(res, 'Product not found', 404);
    return ok(res, null, 'Product deleted');
  } catch (e) {
    next(e);
  }
});

// POST /vendor/products/bulk-price  { items: [{product_id, price, mrp?}] }
router.post(
  '/products/bulk-price',
  validate(z.object({ items: z.array(z.object({ product_id: z.number().int(), price: z.number().positive(), mrp: z.number().positive().optional() })).min(1) })),
  async (req, res, next) => {
    try {
      const v = await getVendor(req.user.id);
      let updated = 0;
      for (const it of req.body.items) {
        const r = await query('UPDATE products SET price=?, mrp=COALESCE(?, mrp) WHERE id=? AND vendor_id=?', [
          it.price,
          it.mrp || null,
          it.product_id,
          v.id,
        ]);
        if (r.affectedRows) {
          await query('INSERT INTO product_prices (product_id, price, effective_date, created_by) VALUES (?,?,CURDATE(),?)', [it.product_id, it.price, req.user.id]);
          updated++;
        }
      }
      return ok(res, { updated }, `${updated} prices updated`);
    } catch (e) {
      next(e);
    }
  }
);

// ===== ORDERS =====
router.get('/orders', async (req, res, next) => {
  try {
    const v = await getVendor(req.user.id);
    const page = Math.max(1, Number(req.query.page) || 1);
    const limit = Math.min(50, Number(req.query.limit) || 10);
    const offset = (page - 1) * limit;
    const params = [v.id];
    let where = 'o.vendor_id = ?';
    if (req.query.status) {
      where += ' AND o.status = ?';
      params.push(req.query.status);
    }
    const [{ total }] = await query(`SELECT COUNT(*) total FROM orders o WHERE ${where}`, params);
    const items = await query(
      `SELECT o.id, o.order_no, o.status, o.total, o.advance_amount, o.delivery_type, o.created_at,
              u.name AS customer_name, u.phone AS customer_phone,
              (SELECT COUNT(*) FROM order_items oi WHERE oi.order_id=o.id) AS item_count
       FROM orders o JOIN users u ON u.id=o.customer_id
       WHERE ${where} ORDER BY o.id DESC LIMIT ? OFFSET ?`,
      [...params, limit, offset]
    );
    return paginated(res, { items, total, page, limit });
  } catch (e) {
    next(e);
  }
});

router.get('/orders/:id', async (req, res, next) => {
  try {
    const v = await getVendor(req.user.id);
    const order = await getOne(
      `SELECT o.*, u.name AS customer_name, u.phone AS customer_phone,
              a.line1, a.city, a.pincode, a.label AS addr_label
       FROM orders o JOIN users u ON u.id=o.customer_id
       LEFT JOIN addresses a ON a.id=o.address_id
       WHERE o.id=? AND o.vendor_id=?`,
      [req.params.id, v.id]
    );
    if (!order) return fail(res, 'Order not found', 404);
    const items = await query('SELECT * FROM order_items WHERE order_id=?', [order.id]);
    const history = await query('SELECT status, remark, created_at FROM order_status_history WHERE order_id=? ORDER BY id', [order.id]);
    const modifications = await query('SELECT * FROM order_modifications WHERE order_id=? ORDER BY id DESC', [order.id]);
    return ok(res, { order, items, history, modifications });
  } catch (e) {
    next(e);
  }
});

// POST /vendor/orders/:id/accept | /reject
router.post('/orders/:id/accept', async (req, res, next) => {
  return changeOrderStatus(req, res, next, 'vendor_accepted', ['placed', 'advance_paid'], 'Order accepted');
});
router.post('/orders/:id/reject', async (req, res, next) => {
  return changeOrderStatus(req, res, next, 'vendor_rejected', ['placed', 'advance_paid'], 'Order rejected');
});

async function changeOrderStatus(req, res, next, newStatus, allowed, remark) {
  try {
    const v = await getVendor(req.user.id);
    const order = await getOne('SELECT * FROM orders WHERE id=? AND vendor_id=?', [req.params.id, v.id]);
    if (!order) return fail(res, 'Order not found', 404);
    if (!allowed.includes(order.status)) return fail(res, `Cannot change from ${order.status}`, 400);
    await query('UPDATE orders SET status=? WHERE id=?', [newStatus, order.id]);
    await query('INSERT INTO order_status_history (order_id,status,remark,changed_by) VALUES (?,?,?,?)', [
      order.id,
      newStatus,
      req.body.remark || remark,
      req.user.id,
    ]);
    if (newStatus === 'vendor_rejected' && Number(order.advance_amount) > 0) {
      await query('INSERT INTO refunds (order_id, amount, reason) VALUES (?,?,?)', [order.id, order.advance_amount, 'Vendor rejected']);
      await query('UPDATE orders SET payment_status=? WHERE id=?', ['refunded', order.id]);
    }
    await notify.notifyUser(order.customer_id, 'order_placed', 'push', { order_no: order.order_no, status: newStatus }, `Order ${newStatus}`);
    return ok(res, null, remark);
  } catch (e) {
    next(e);
  }
}

// POST /vendor/orders/:id/status  { status, remark }
router.post(
  '/orders/:id/status',
  validate(z.object({ status: z.enum(['preparing', 'ready_for_pickup', 'out_for_delivery', 'delivered']), remark: z.string().max(255).optional() })),
  async (req, res, next) => {
    try {
      const v = await getVendor(req.user.id);
      const order = await getOne('SELECT * FROM orders WHERE id=? AND vendor_id=?', [req.params.id, v.id]);
      if (!order) return fail(res, 'Order not found', 404);
      const flow = ['vendor_accepted', 'preparing', 'ready_for_pickup', 'out_for_delivery'];
      if (!flow.includes(order.status) && !(order.status === 'modification_requested' && req.body.status === 'preparing')) {
        return fail(res, `Invalid transition from ${order.status}`, 400);
      }
      await query('UPDATE orders SET status=? WHERE id=?', [req.body.status, order.id]);
      await query('INSERT INTO order_status_history (order_id,status,remark,changed_by) VALUES (?,?,?,?)', [
        order.id,
        req.body.status,
        req.body.remark || req.body.status,
        req.user.id,
      ]);
      if (req.body.status === 'delivered') {
        await query('UPDATE orders SET delivered_at=NOW(), payment_status=? WHERE id=?', ['paid', order.id]);
        // create earning
        const commission = Math.round((Number(order.total) * 5) / 100 * 100) / 100;
        await query(
          `INSERT INTO vendor_earnings (vendor_id, order_id, gross, commission, platform_fee, net, status)
           VALUES (?,?,?,?,?,?,'pending') ON DUPLICATE KEY UPDATE status=status`,
          [v.id, order.id, order.total, commission, commission, Math.round((order.total - commission) * 100) / 100]
        );
      }
      await notify.notifyUser(order.customer_id, 'order_placed', 'push', { order_no: order.order_no, status: req.body.status }, `Order ${req.body.status}`);
      return ok(res, null, 'Status updated');
    } catch (e) {
      next(e);
    }
  }
);

// POST /vendor/orders/:id/modification  (suggest replace/qty change)
router.post(
  '/orders/:id/modification',
  validate(
    z.object({
      item_id: z.number().int(),
      type: z.enum(['replace', 'quantity', 'remove']),
      proposed_product_id: z.number().int().optional(),
      proposed_qty: z.number().positive().optional(),
      proposed_price: z.number().positive().optional(),
      proposed_name: z.string().max(200).optional(),
    })
  ),
  async (req, res, next) => {
    try {
      const v = await getVendor(req.user.id);
      const order = await getOne('SELECT * FROM orders WHERE id=? AND vendor_id=?', [req.params.id, v.id]);
      if (!order) return fail(res, 'Order not found', 404);
      const item = await getOne('SELECT * FROM order_items WHERE id=? AND order_id=?', [req.body.item_id, order.id]);
      if (!item) return fail(res, 'Item not found', 404);
      const r = await query(
        `INSERT INTO order_modifications (order_id, item_id, type, proposed_product_id, proposed_name, proposed_qty, proposed_price, requested_by)
         VALUES (?,?,?,?,?,?,?,?)`,
        [order.id, item.id, req.body.type, req.body.proposed_product_id || null, req.body.proposed_name || null, req.body.proposed_qty || null, req.body.proposed_price || null, req.user.id]
      );
      if (req.body.type !== 'quantity') {
        await query('UPDATE orders SET status=? WHERE id=?', ['modification_requested', order.id]);
        await query('INSERT INTO order_status_history (order_id,status,remark,changed_by) VALUES (?,?,?,?)', [
          order.id,
          'modification_requested',
          'Vendor requested modification',
          req.user.id,
        ]);
      }
      await notify.notifyUser(order.customer_id, 'order_placed', 'push', { order_no: order.order_no }, 'Order modification requested');
      return ok(res, { id: r.insertId }, 'Modification requested, waiting for customer approval', 201);
    } catch (e) {
      next(e);
    }
  }
);

// ===== EARNINGS / SETTLEMENTS =====
router.get('/earnings', async (req, res, next) => {
  try {
    const v = await getVendor(req.user.id);
    const summary = await getOne(
      `SELECT IFNULL(SUM(gross),0) gross, IFNULL(SUM(commission),0) commission,
              IFNULL(SUM(CASE WHEN status='settled' THEN net ELSE 0 END),0) settled,
              IFNULL(SUM(CASE WHEN status='pending' THEN net ELSE 0 END),0) pending
       FROM vendor_earnings WHERE vendor_id=?`,
      [v.id]
    );
    const rows = await query(
      `SELECT e.*, o.order_no FROM vendor_earnings e LEFT JOIN orders o ON o.id=e.order_id
       WHERE e.vendor_id=? ORDER BY e.id DESC LIMIT 30`,
      [v.id]
    );
    return ok(res, { summary, recent: rows });
  } catch (e) {
    next(e);
  }
});

router.get('/settlements', async (req, res, next) => {
  try {
    const v = await getVendor(req.user.id);
    const rows = await query('SELECT * FROM settlements WHERE vendor_id=? ORDER BY id DESC', [v.id]);
    return ok(res, rows);
  } catch (e) {
    next(e);
  }
});

router.get('/contributions', async (req, res, next) => {
  try {
    const v = await getVendor(req.user.id);
    const rows = await query('SELECT * FROM vendor_contributions WHERE vendor_id=? ORDER BY id DESC', [v.id]);
    const balance = await getOne(
      `SELECT IFNULL(SUM(CASE WHEN type IN ('deposit','refund','waiver') THEN amount ELSE -amount END),0) AS balance
       FROM vendor_contributions WHERE vendor_id=?`,
      [v.id]
    );
    return ok(res, { rows, balance: balance.balance });
  } catch (e) {
    next(e);
  }
});

// ===== VENDOR COUPONS =====
router.get('/coupons', async (req, res, next) => {
  try {
    const v = await getVendor(req.user.id);
    const rows = await query('SELECT * FROM coupons WHERE vendor_id=? OR vendor_id IS NULL ORDER BY id DESC', [v.id]);
    return ok(res, rows);
  } catch (e) {
    next(e);
  }
});

const couponSchema = z.object({
  code: z.string().min(3).max(50).transform((s) => s.toUpperCase()),
  description: z.string().max(255).optional().or(z.literal('')),
  type: z.enum(['percent', 'flat']),
  value: z.number().positive(),
  min_order: z.number().min(0).default(0),
  max_discount: z.number().positive().optional(),
  usage_limit: z.number().int().positive().optional(),
  starts_at: z.string().optional(),
  ends_at: z.string().optional(),
});

router.post('/coupons', validate(couponSchema), async (req, res, next) => {
  try {
    const v = await getVendor(req.user.id);
    const b = req.body;
    const exists = await getOne('SELECT id FROM coupons WHERE code=?', [b.code]);
    if (exists) return fail(res, 'Coupon code already exists', 409);
    const r = await query(
      `INSERT INTO coupons (code, description, type, value, min_order, max_discount, usage_limit, starts_at, ends_at, vendor_id, created_by)
       VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
      [b.code, b.description || null, b.type, b.value, b.min_order, b.max_discount || null, b.usage_limit || null, b.starts_at || null, b.ends_at || null, v.id, req.user.id]
    );
    return ok(res, { id: r.insertId }, 'Coupon created', 201);
  } catch (e) {
    next(e);
  }
});

router.put('/coupons/:id', validate(couponSchema.partial()), async (req, res, next) => {
  try {
    const v = await getVendor(req.user.id);
    const c = await getOne('SELECT * FROM coupons WHERE id=? AND vendor_id=?', [req.params.id, v.id]);
    if (!c) return fail(res, 'Coupon not found', 404);
    const b = { ...c, ...req.body };
    await query(
      'UPDATE coupons SET description=?, type=?, value=?, min_order=?, max_discount=?, usage_limit=?, starts_at=?, ends_at=?, is_active=? WHERE id=?',
      [b.description, b.type, b.value, b.min_order, b.max_discount, b.usage_limit, b.starts_at, b.ends_at, b.is_active, c.id]
    );
    return ok(res, null, 'Coupon updated');
  } catch (e) {
    next(e);
  }
});

router.delete('/coupons/:id', async (req, res, next) => {
  try {
    const v = await getVendor(req.user.id);
    const r = await query('DELETE FROM coupons WHERE id=? AND vendor_id=?', [req.params.id, v.id]);
    if (!r.affectedRows) return fail(res, 'Coupon not found', 404);
    return ok(res, null, 'Coupon deleted');
  } catch (e) {
    next(e);
  }
});

// ===== RATINGS / SUPPORT =====
router.get('/ratings', async (req, res, next) => {
  try {
    const v = await getVendor(req.user.id);
    const rows = await query(
      `SELECT r.rating, r.comment, r.created_at, u.name AS customer_name, o.order_no
       FROM reviews r JOIN users u ON u.id=r.user_id LEFT JOIN orders o ON o.id=r.order_id
       WHERE r.vendor_id=? ORDER BY r.id DESC LIMIT 50`,
      [v.id]
    );
    const dist = await query('SELECT rating, COUNT(*) count FROM reviews WHERE vendor_id=? GROUP BY rating', [v.id]);
    return ok(res, { recent: rows, distribution: dist });
  } catch (e) {
    next(e);
  }
});

router.get('/support', async (req, res, next) => {
  try {
    const settings = await query("SELECT `key`,`value` FROM site_settings WHERE `key` IN ('contact_email','contact_phone')");
    return ok(res, settings);
  } catch (e) {
    next(e);
  }
});

module.exports = router;
