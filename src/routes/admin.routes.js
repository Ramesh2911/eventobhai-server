const express = require('express');
const path = require('path');
const { z } = require('zod');
const bcrypt = require('bcryptjs');
const { query, getOne, tx } = require('../config/db');
const { ok, fail, paginated } = require('../utils/response');
const auth = require('../middleware/auth');
const role = require('../middleware/role');
const validate = require('../middleware/validate');
const { upload } = require('../middleware/upload');
const { maskDocNumber } = require('../utils/mask');
const notify = require('../services/notify');

const router = express.Router();
router.use(auth(), role('admin', 'subadmin'));

// ===== IMAGE UPLOAD (multipart/form-data, field: "file") =====
// POST /api/v1/admin/uploads/:folder  →  { url: "/uploads/folder/file.jpg" } (same-origin, proxy-safe)
router.post('/uploads/:folder', upload.single('file'), (req, res) => {
  if (!req.file) return fail(res, 'No file uploaded', 400);
  const folder = path.basename(String(req.params.folder));
  const url = `/uploads/${folder}/${req.file.filename}`;
  return ok(res, { url, folder, size: req.file.size }, 'Uploaded');
});

// ===== DASHBOARD =====
router.get('/dashboard', async (req, res, next) => {
  try {
    const [
      [users],
      [customers],
      [vendors],
      [activeUsers],
      [orders],
      [orderStats],
      [gmv],
      [revenue],
      [pendingSettlements],
      [openComplaints],
      [recentOrders],
      [topVendors],
      [ordersByDay],
      [categoryDemand],
    ] = await Promise.all([
      query('SELECT COUNT(*) c FROM users'),
      query("SELECT COUNT(*) c FROM users WHERE role='customer'"),
      query("SELECT COUNT(*) c FROM vendors"),
      query('SELECT COUNT(*) c FROM users WHERE is_active=1 AND last_login_at > DATE_SUB(NOW(), INTERVAL 30 DAY)'),
      query('SELECT COUNT(*) c FROM orders'),
      query(`SELECT
              SUM(status IN ('delivered')) delivered,
              SUM(status IN ('placed','advance_paid','vendor_accepted','preparing','ready_for_pickup','out_for_delivery','modification_requested')) processing,
              SUM(status IN ('cancelled','vendor_rejected')) cancelled
             FROM orders`),
      query("SELECT IFNULL(SUM(total),0) gmv FROM orders WHERE status != 'cancelled'"),
      query("SELECT IFNULL(SUM(platform_fee),0) revenue FROM orders WHERE status='delivered'"),
      query("SELECT COUNT(*) c, IFNULL(SUM(net_payable),0) amount FROM settlements WHERE status='pending'"),
      query("SELECT COUNT(*) c FROM complaints WHERE status IN ('open','in_progress')"),
      query(
        `SELECT o.id, o.order_no, o.status, o.total, o.created_at, u.name AS customer_name
         FROM orders o JOIN users u ON u.id=o.customer_id ORDER BY o.id DESC LIMIT 8`
      ),
      query(
        `SELECT ve.shop_name, COUNT(o.id) orders, IFNULL(SUM(o.total),0) gmv, ve.rating_avg
         FROM vendors ve LEFT JOIN orders o ON o.vendor_id=ve.id AND o.status='delivered'
         GROUP BY ve.id ORDER BY gmv DESC LIMIT 5`
      ),
      query(
        `SELECT DATE(created_at) day, COUNT(*) orders, IFNULL(SUM(total),0) value
         FROM orders WHERE created_at > DATE_SUB(NOW(), INTERVAL 14 DAY)
         GROUP BY DATE(created_at) ORDER BY day`
      ),
      query(
        `SELECT c.name, COUNT(oi.id) items, IFNULL(SUM(oi.total),0) value
         FROM order_items oi
         JOIN orders o ON o.id=oi.order_id AND o.status='delivered'
         JOIN products p ON p.id=oi.product_id
         JOIN categories c ON c.id=p.category_id
         GROUP BY c.id ORDER BY value DESC LIMIT 6`
      ),
    ]);
    return ok(res, {
      counts: {
        users: users.c,
        customers: customers.c,
        vendors: vendors.c,
        active_users: activeUsers.c,
        orders: orders.c,
        ...orderStats,
      },
      gmv: gmv.gmv,
      revenue: revenue.revenue,
      pending_settlements: pendingSettlements,
      open_complaints: openComplaints.c,
      recent_orders: recentOrders,
      top_vendors: topVendors,
      orders_by_day: ordersByDay,
      category_demand: categoryDemand,
    });
  } catch (e) {
    next(e);
  }
});

// ===== USERS / CUSTOMERS =====
router.get('/customers', async (req, res, next) => {
  try {
    const page = Math.max(1, Number(req.query.page) || 1);
    const limit = Math.min(100, Number(req.query.limit) || 20);
    const offset = (page - 1) * limit;
    const search = req.query.search ? `%${req.query.search}%` : null;
    const where = search ? 'WHERE role="customer" AND (name LIKE ? OR phone LIKE ? OR email LIKE ?)' : 'WHERE role="customer"';
    const params = search ? [search, search, search] : [];
    const [{ total }] = await query(`SELECT COUNT(*) total FROM users ${where}`, params);
    const items = await query(
      `SELECT id, name, phone, email, is_active, is_verified, last_login_at, created_at,
        (SELECT COUNT(*) FROM orders WHERE customer_id=users.id) AS order_count
       FROM users ${where} ORDER BY id DESC LIMIT ? OFFSET ?`,
      [...params, limit, offset]
    );
    return paginated(res, { items, total, page, limit });
  } catch (e) {
    next(e);
  }
});

router.get('/customers/:id', async (req, res, next) => {
  try {
    const customer = await getOne(
      `SELECT id, name, phone, email, is_active, is_verified, last_login_at, created_at,
              (SELECT COUNT(*) FROM orders WHERE customer_id=users.id) AS order_count
       FROM users WHERE id=? AND role='customer'`,
      [req.params.id]
    );
    if (!customer) return fail(res, 'Customer not found', 404);

    const [stats, recentOrders] = await Promise.all([
      getOne(
        `SELECT COUNT(*) orders,
                IFNULL(SUM(total),0) total_spent,
                MAX(created_at) last_order_at
         FROM orders WHERE customer_id=?`,
        [req.params.id]
      ),
      query(
        `SELECT id, order_no, status, total, payment_status, created_at
         FROM orders WHERE customer_id=? ORDER BY id DESC LIMIT 8`,
        [req.params.id]
      ),
    ]);

    return ok(res, { customer, stats: stats || {}, recent_orders: recentOrders });
  } catch (e) {
    next(e);
  }
});

router.put('/customers/:id', async (req, res, next) => {
  try {
    const { name, email, is_active } = req.body;
    await query('UPDATE users SET name=COALESCE(?,name), email=COALESCE(?,email), is_active=COALESCE(?,is_active) WHERE id=? AND role="customer"', [
      name || null,
      email || null,
      is_active == null ? null : is_active ? 1 : 0,
      req.params.id,
    ]);
    return ok(res, null, 'Customer updated');
  } catch (e) {
    next(e);
  }
});

router.delete('/customers/:id', async (req, res, next) => {
  try {
    const r = await query('DELETE FROM users WHERE id=? AND role="customer"', [req.params.id]);
    if (!r.affectedRows) return fail(res, 'Not found', 404);
    return ok(res, null, 'Customer deleted');
  } catch (e) {
    next(e);
  }
});

// ===== VENDORS =====
router.get('/vendors', async (req, res, next) => {
  try {
    const page = Math.max(1, Number(req.query.page) || 1);
    const limit = Math.min(100, Number(req.query.limit) || 20);
    const offset = (page - 1) * limit;
    const params = [];
    let where = '1=1';
    if (req.query.status) {
      where += ' AND v.status = ?';
      params.push(req.query.status);
    }
    if (req.query.search) {
      where += ' AND (v.shop_name LIKE ? OR u.phone LIKE ?)';
      params.push(`%${req.query.search}%`, `%${req.query.search}%`);
    }
    const [{ total }] = await query(`SELECT COUNT(*) total FROM vendors v JOIN users u ON u.id=v.user_id WHERE ${where}`, params);
    const items = await query(
      `SELECT v.*, u.name AS owner_name, u.phone, u.email,
        (SELECT COUNT(*) FROM orders WHERE vendor_id=v.id) AS order_count
       FROM vendors v JOIN users u ON u.id=v.user_id
       WHERE ${where} ORDER BY v.id DESC LIMIT ? OFFSET ?`,
      [...params, limit, offset]
    );
    return paginated(res, { items, total, page, limit });
  } catch (e) {
    next(e);
  }
});

router.get('/vendors/:id', async (req, res, next) => {
  try {
    const v = await getOne('SELECT v.*, u.name owner_name, u.phone, u.email FROM vendors v JOIN users u ON u.id=v.user_id WHERE v.id=?', [
      req.params.id,
    ]);
    if (!v) return fail(res, 'Vendor not found', 404);
    const kyc = await query(
      'SELECT id, kyc_type, doc_number, doc_file, status, remark, created_at FROM vendor_kyc WHERE vendor_id=?',
      [v.id]
    );
    const areas = await query('SELECT * FROM vendor_service_areas WHERE vendor_id=?', [v.id]);
    const categories = await query('SELECT c.* FROM vendor_categories vc JOIN categories c ON c.id=vc.category_id WHERE vc.vendor_id=?', [v.id]);
    const earnings = await getOne('SELECT IFNULL(SUM(gross),0) gross, IFNULL(SUM(commission),0) commission FROM vendor_earnings WHERE vendor_id=?', [v.id]);
    return ok(res, { vendor: v, kyc: kyc.map((k) => ({ ...k, doc_number: maskDocNumber(k.doc_number) })), areas, categories, earnings });
  } catch (e) {
    next(e);
  }
});

// PUT /admin/vendors/:id/status  { status, remark }
router.put(
  '/vendors/:id/status',
  validate(z.object({ status: z.enum(['pending', 'approved', 'rejected', 'suspended']), remark: z.string().max(255).optional() })),
  async (req, res, next) => {
    try {
      const v = await getOne('SELECT * FROM vendors WHERE id=?', [req.params.id]);
      if (!v) return fail(res, 'Vendor not found', 404);
      await query('UPDATE vendors SET status=? WHERE id=?', [req.body.status, v.id]);
      await notify.notifyUser(v.user_id, 'order_placed', 'push', { status: req.body.status }, `Vendor account ${req.body.status}`);
      return ok(res, null, `Vendor ${req.body.status}`);
    } catch (e) {
      next(e);
    }
  }
);

router.put('/vendors/:id/platform-fee', validate(z.object({ percent: z.number().min(0).max(50) })), async (req, res, next) => {
  try {
    await query('UPDATE vendors SET platform_fee_percent=? WHERE id=?', [req.body.percent, req.params.id]);
    return ok(res, null, 'Platform fee updated');
  } catch (e) {
    next(e);
  }
});

router.put('/vendors/:id/sequence', validate(z.object({ sequence: z.number().int().min(0).max(9999) })), async (req, res, next) => {
  try {
    await query('UPDATE vendors SET sequence=? WHERE id=?', [req.body.sequence, req.params.id]);
    return ok(res, null, 'Sequence updated');
  } catch (e) {
    next(e);
  }
});

// PUT /admin/vendors/:id/kyc/:kycId  { status, remark }
router.put(
  '/vendors/:id/kyc/:kycId',
  validate(z.object({ status: z.enum(['pending', 'verified', 'rejected']), remark: z.string().max(255).optional() })),
  async (req, res, next) => {
    try {
      await query('UPDATE vendor_kyc SET status=?, remark=?, verified_by=? WHERE id=? AND vendor_id=?', [
        req.body.status,
        req.body.remark || null,
        req.user.id,
        req.params.kycId,
        req.params.id,
      ]);
      return ok(res, null, `KYC ${req.body.status}`);
    } catch (e) {
      next(e);
    }
  }
);

// POST /admin/vendors/:id/contribution
router.post(
  '/vendors/:id/contribution',
  validate(z.object({ type: z.enum(['deposit', 'penalty', 'waiver', 'refund']), amount: z.number().positive(), note: z.string().max(255).optional() })),
  async (req, res, next) => {
    try {
      const r = await query('INSERT INTO vendor_contributions (vendor_id, type, amount, note, created_by) VALUES (?,?,?,?,?)', [
        req.params.id,
        req.body.type,
        req.body.amount,
        req.body.note || null,
        req.user.id,
      ]);
      return ok(res, { id: r.insertId }, 'Contribution recorded', 201);
    } catch (e) {
      next(e);
    }
  }
);

// POST /admin/vendors/:id/verify
router.post('/vendors/:id/verify', async (req, res, next) => {
  try {
    const v = await getOne('SELECT id FROM vendors WHERE id=?', [req.params.id]);
    if (!v) return fail(res, 'Vendor not found', 404);
    await query("UPDATE vendors SET is_verified=1, status='active' WHERE id=?", [req.params.id]);
    return ok(res, null, 'Vendor verified');
  } catch (e) {
    next(e);
  }
});

// POST /admin/vendors/:id/assign-customer  { customer_id }
router.post('/vendors/:id/assign-customer', validate(z.object({ customer_id: z.number().int() })), async (req, res, next) => {
  try {
    // store as referral-style assignment: simple map in site_settings not ideal; use referrals table with note
    const v = await getOne('SELECT * FROM vendors WHERE id=?', [req.params.id]);
    if (!v) return fail(res, 'Vendor not found', 404);
    await query('UPDATE users SET email = COALESCE(email, email) WHERE id=?', [req.body.customer_id]);
    // customer->vendor mapping via vendor_categories-like table would be cleaner; store in settings row
    await query(
      `INSERT INTO site_settings (\`key\`, \`value\`, group_name) VALUES (?, ?, 'assignments')
       ON DUPLICATE KEY UPDATE \`value\` = \`value\``,
      [`assign_${req.body.customer_id}`, String(v.id)]
    );
    return ok(res, null, 'Vendor assigned to customer');
  } catch (e) {
    next(e);
  }
});

// ===== ORDERS =====
router.get('/orders', async (req, res, next) => {
  try {
    const page = Math.max(1, Number(req.query.page) || 1);
    const limit = Math.min(100, Number(req.query.limit) || 20);
    const offset = (page - 1) * limit;
    const params = [];
    let where = '1=1';
    if (req.query.status) {
      where += ' AND o.status = ?';
      params.push(req.query.status);
    }
    if (req.query.search) {
      where += ' AND (o.order_no LIKE ? OR u.name LIKE ? OR u.phone LIKE ?)';
      params.push(`%${req.query.search}%`, `%${req.query.search}%`, `%${req.query.search}%`);
    }
    const [{ total }] = await query(`SELECT COUNT(*) total FROM orders o JOIN users u ON u.id=o.customer_id WHERE ${where}`, params);
    const items = await query(
      `SELECT o.id, o.order_no, o.status, o.total, o.advance_amount, o.payment_status, o.delivery_type, o.created_at,
              u.name AS customer_name, u.phone AS customer_phone, v.shop_name AS vendor_name
       FROM orders o JOIN users u ON u.id=o.customer_id
       LEFT JOIN vendors v ON v.id=o.vendor_id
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
    const order = await getOne(
      `SELECT o.*, u.name customer_name, u.phone customer_phone, v.shop_name vendor_name,
              a.line1, a.city, a.pincode
       FROM orders o JOIN users u ON u.id=o.customer_id
       LEFT JOIN vendors v ON v.id=o.vendor_id
       LEFT JOIN addresses a ON a.id=o.address_id WHERE o.id=?`,
      [req.params.id]
    );
    if (!order) return fail(res, 'Order not found', 404);
    const items = await query('SELECT * FROM order_items WHERE order_id=?', [order.id]);
    const history = await query(
      `SELECT h.status, h.remark, h.created_at, u.name AS changed_by_name
       FROM order_status_history h LEFT JOIN users u ON u.id=h.changed_by WHERE h.order_id=? ORDER BY h.id`,
      [order.id]
    );
    const payments = await query('SELECT * FROM payments WHERE order_id=?', [order.id]);
    const refunds = await query('SELECT * FROM refunds WHERE order_id=?', [order.id]);
    return ok(res, { order, items, history, payments, refunds });
  } catch (e) {
    next(e);
  }
});

router.put('/orders/:id/status', validate(z.object({ status: z.string().min(3), remark: z.string().max(255).optional() })), async (req, res, next) => {
  try {
    const order = await getOne('SELECT * FROM orders WHERE id=?', [req.params.id]);
    if (!order) return fail(res, 'Order not found', 404);
    await query('UPDATE orders SET status=? WHERE id=?', [req.body.status, order.id]);
    await query('INSERT INTO order_status_history (order_id,status,remark,changed_by) VALUES (?,?,?,?)', [
      order.id,
      req.body.status,
      req.body.remark || 'Admin update',
      req.user.id,
    ]);
    return ok(res, null, 'Order status updated');
  } catch (e) {
    next(e);
  }
});

router.post('/orders/:id/refund', validate(z.object({ amount: z.number().positive(), reason: z.string().max(255).optional() })), async (req, res, next) => {
  try {
    const order = await getOne('SELECT * FROM orders WHERE id=?', [req.params.id]);
    if (!order) return fail(res, 'Order not found', 404);
    await query('INSERT INTO refunds (order_id, amount, reason, status, processed_by) VALUES (?,?,?,?,?)', [
      order.id,
      req.body.amount,
      req.body.reason || null,
      'done',
      req.user.id,
    ]);
    await query('UPDATE orders SET payment_status=? WHERE id=?', ['refunded', order.id]);
    return ok(res, null, 'Refund recorded');
  } catch (e) {
    next(e);
  }
});

// ===== CATEGORIES / BRANDS / UNITS / PRODUCTS =====
router.get('/categories', async (req, res, next) => {
  try {
    const rows = await query('SELECT * FROM categories ORDER BY sort_order, name');
    return ok(res, rows);
  } catch (e) {
    next(e);
  }
});

router.post('/categories', validate(z.object({ name: z.string().min(2).max(100), slug: z.string().optional().or(z.literal('')), parent_id: z.number().int().nullable().optional(), image: z.string().optional().or(z.literal('')), seo_title: z.string().optional().or(z.literal('')), seo_description: z.string().optional().or(z.literal('')) })), async (req, res, next) => {
  try {
    const slug =
      (req.body.slug && String(req.body.slug).trim().toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '')) ||
      req.body.name.toLowerCase().replace(/[^a-z0-9]+/g, '-');
    const r = await query('INSERT INTO categories (name, slug, parent_id, image, seo_title, seo_description) VALUES (?,?,?,?,?,?)', [
      req.body.name,
      slug,
      req.body.parent_id || null,
      req.body.image || null,
      req.body.seo_title || null,
      req.body.seo_description || null,
    ]);
    return ok(res, { id: r.insertId, slug }, 'Category added', 201);
  } catch (e) {
    next(e);
  }
});

router.put('/categories/:id', async (req, res, next) => {
  try {
    const { name, slug, parent_id, image, is_active, sort_order, seo_title, seo_description } = req.body;
    const sets = [];
    const vals = [];
    const has = (k) => Object.prototype.hasOwnProperty.call(req.body, k);

    if (name != null) { sets.push('name=?'); vals.push(name); }
    if (has('slug')) {
      const s = String(slug || '').trim().toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
      if (s) { sets.push('slug=?'); vals.push(s); }
    }
    if (has('parent_id')) {
      const pid = parent_id ? Number(parent_id) : null;
      if (pid === Number(req.params.id)) return fail(res, 'A category cannot be its own parent', 400);
      sets.push('parent_id=?'); vals.push(pid);
    }
    if (image != null) { sets.push('image=?'); vals.push(image || null); }
    if (is_active != null) { sets.push('is_active=?'); vals.push(is_active ? 1 : 0); }
    if (sort_order != null) { sets.push('sort_order=?'); vals.push(Number(sort_order) || 0); }
    if (seo_title != null) { sets.push('seo_title=?'); vals.push(seo_title || null); }
    if (seo_description != null) { sets.push('seo_description=?'); vals.push(seo_description || null); }

    if (!sets.length) return fail(res, 'Nothing to update', 400);
    vals.push(req.params.id);
    await query(`UPDATE categories SET ${sets.join(', ')} WHERE id=?`, vals);
    return ok(res, null, 'Category updated');
  } catch (e) {
    next(e);
  }
});

router.delete('/categories/:id', async (req, res, next) => {
  try {
    const used = await getOne('SELECT COUNT(*) c FROM products WHERE category_id=?', [req.params.id]);
    if (used.c > 0) return fail(res, 'Category has products, cannot delete', 400);
    await query('DELETE FROM categories WHERE id=?', [req.params.id]);
    return ok(res, null, 'Category deleted');
  } catch (e) {
    next(e);
  }
});

router.get('/brands', async (req, res, next) => {
  try {
    return ok(res, await query('SELECT * FROM brands ORDER BY name'));
  } catch (e) {
    next(e);
  }
});

router.post('/brands', validate(z.object({ name: z.string().min(2).max(100), logo: z.string().optional().or(z.literal('')) })), async (req, res, next) => {
  try {
    const slug = req.body.name.toLowerCase().replace(/[^a-z0-9]+/g, '-');
    const r = await query('INSERT INTO brands (name, slug, logo) VALUES (?,?,?)', [req.body.name, slug, req.body.logo || null]);
    return ok(res, { id: r.insertId }, 'Brand added', 201);
  } catch (e) {
    next(e);
  }
});

router.delete('/brands/:id', async (req, res, next) => {
  try {
    await query('DELETE FROM brands WHERE id=?', [req.params.id]);
    return ok(res, null, 'Brand deleted');
  } catch (e) {
    next(e);
  }
});

router.get('/units', async (req, res, next) => {
  try {
    return ok(res, await query('SELECT * FROM units ORDER BY name'));
  } catch (e) {
    next(e);
  }
});

router.post('/units', validate(z.object({ name: z.string().min(2).max(50), shortcode: z.string().min(1).max(20) })), async (req, res, next) => {
  try {
    const r = await query('INSERT INTO units (name, shortcode) VALUES (?,?)', [req.body.name, req.body.shortcode]);
    return ok(res, { id: r.insertId }, 'Unit added', 201);
  } catch (e) {
    next(e);
  }
});

router.delete('/units/:id', async (req, res, next) => {
  try {
    await query('DELETE FROM units WHERE id=?', [req.params.id]);
    return ok(res, null, 'Unit deleted');
  } catch (e) {
    next(e);
  }
});

router.get('/products', async (req, res, next) => {
  try {
    const page = Math.max(1, Number(req.query.page) || 1);
    const limit = Math.min(100, Number(req.query.limit) || 20);
    const offset = (page - 1) * limit;
    const params = [];
    let where = '1=1';
    if (req.query.search) {
      where += ' AND (p.name LIKE ? OR p.slug LIKE ?)';
      params.push(`%${req.query.search}%`, `%${req.query.search}%`);
    }
    if (req.query.category) {
      where += ' AND p.category_id = ?';
      params.push(Number(req.query.category));
    }
    const [{ total }] = await query(`SELECT COUNT(*) total FROM products p WHERE ${where}`, params);
    const items = await query(
      `SELECT p.*, c.name category_name, u.shortcode unit, b.name brand_name, v.shop_name vendor_name
       FROM products p
       JOIN categories c ON c.id=p.category_id
       JOIN units u ON u.id=p.unit_id
       LEFT JOIN brands b ON b.id=p.brand_id
       LEFT JOIN vendors v ON v.id=p.vendor_id
       WHERE ${where} ORDER BY p.id DESC LIMIT ? OFFSET ?`,
      [...params, limit, offset]
    );
    return paginated(res, { items, total, page, limit });
  } catch (e) {
    next(e);
  }
});

router.post('/products', async (req, res, next) => {
  try {
    const b = req.body;
    const slug = String(b.name).toLowerCase().replace(/[^a-z0-9]+/g, '-') + '-' + Date.now().toString(36);
    const r = await query(
      `INSERT INTO products (category_id, brand_id, unit_id, vendor_id, name, slug, description, image, base_price, price, mrp, stock_qty, min_order_qty, is_active, is_featured, seo_title, seo_description)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      [
        b.category_id, b.brand_id || null, b.unit_id, b.vendor_id || null, b.name, slug, b.description || null,
        b.image || null, b.price, b.price, b.mrp || null, b.stock_qty ?? 100, b.min_order_qty ?? 1,
        b.is_active === false ? 0 : 1, b.is_featured ? 1 : 0, b.seo_title || null, b.seo_description || null,
      ]
    );
    return ok(res, { id: r.insertId, slug }, 'Product added', 201);
  } catch (e) {
    next(e);
  }
});

router.put('/products/:id', async (req, res, next) => {
  try {
    const b = req.body;
    await query(
      `UPDATE products SET category_id=COALESCE(?,category_id), brand_id=COALESCE(?,brand_id), unit_id=COALESCE(?,unit_id),
        name=COALESCE(?,name), description=COALESCE(?,description), image=COALESCE(?,image),
        price=COALESCE(?,price), mrp=COALESCE(?,mrp), stock_qty=COALESCE(?,stock_qty),
        is_active=COALESCE(?,is_active), is_featured=COALESCE(?,is_featured),
        seo_title=COALESCE(?,seo_title), seo_description=COALESCE(?,seo_description) WHERE id=?`,
      [
        b.category_id ?? null, b.brand_id ?? null, b.unit_id ?? null, b.name || null, b.description || null,
        b.image || null, b.price ?? null, b.mrp ?? null, b.stock_qty ?? null,
        b.is_active == null ? null : b.is_active ? 1 : 0,
        b.is_featured == null ? null : b.is_featured ? 1 : 0,
        b.seo_title || null, b.seo_description || null, req.params.id,
      ]
    );
    if (b.price) await query('INSERT INTO product_prices (product_id, price, effective_date, created_by) VALUES (?,?,CURDATE(),?)', [req.params.id, b.price, req.user.id]);
    return ok(res, null, 'Product updated');
  } catch (e) {
    next(e);
  }
});

router.delete('/products/:id', async (req, res, next) => {
  try {
    await query('DELETE FROM products WHERE id=?', [req.params.id]);
    return ok(res, null, 'Product deleted');
  } catch (e) {
    next(e);
  }
});

// ===== COUPONS / MARKETING =====
router.get('/coupons', async (req, res, next) => {
  try {
    return ok(res, await query('SELECT c.*, v.shop_name FROM coupons c LEFT JOIN vendors v ON v.id=c.vendor_id ORDER BY c.id DESC'));
  } catch (e) {
    next(e);
  }
});

router.post('/coupons', validate(z.object({
  code: z.string().min(3).max(50).transform((s) => s.toUpperCase()),
  description: z.string().optional().or(z.literal('')),
  type: z.enum(['percent', 'flat']),
  value: z.number().positive(),
  min_order: z.number().min(0).default(0),
  max_discount: z.number().positive().optional(),
  usage_limit: z.number().int().positive().optional(),
  vendor_id: z.number().int().optional(),
  assign_customer_ids: z.array(z.number().int()).optional(),
  starts_at: z.string().optional(),
  ends_at: z.string().optional(),
})), async (req, res, next) => {
  try {
    const b = req.body;
    const exists = await getOne('SELECT id FROM coupons WHERE code=?', [b.code]);
    if (exists) return fail(res, 'Code exists', 409);
    const r = await query(
      `INSERT INTO coupons (code, description, type, value, min_order, max_discount, usage_limit, vendor_id, starts_at, ends_at, created_by)
       VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
      [b.code, b.description || null, b.type, b.value, b.min_order, b.max_discount || null, b.usage_limit || null, b.vendor_id || null, b.starts_at || null, b.ends_at || null, req.user.id]
    );
    if (b.assign_customer_ids) {
      for (const uid of b.assign_customer_ids) {
        await query('INSERT IGNORE INTO coupon_assignments (coupon_id, user_id) VALUES (?,?)', [r.insertId, uid]);
      }
    }
    return ok(res, { id: r.insertId }, 'Coupon created', 201);
  } catch (e) {
    next(e);
  }
});

router.put('/coupons/:id', async (req, res, next) => {
  try {
    const b = req.body;
    await query(
      'UPDATE coupons SET description=COALESCE(?,description), value=COALESCE(?,value), min_order=COALESCE(?,min_order), max_discount=COALESCE(?,max_discount), usage_limit=COALESCE(?,usage_limit), starts_at=COALESCE(?,starts_at), ends_at=COALESCE(?,ends_at), is_active=COALESCE(?,is_active) WHERE id=?',
      [b.description || null, b.value ?? null, b.min_order ?? null, b.max_discount ?? null, b.usage_limit ?? null, b.starts_at || null, b.ends_at || null, b.is_active == null ? null : b.is_active ? 1 : 0, req.params.id]
    );
    return ok(res, null, 'Coupon updated');
  } catch (e) {
    next(e);
  }
});

router.delete('/coupons/:id', async (req, res, next) => {
  try {
    await query('DELETE FROM coupons WHERE id=?', [req.params.id]);
    return ok(res, null, 'Coupon deleted');
  } catch (e) {
    next(e);
  }
});

router.get('/campaigns', async (req, res, next) => {
  try {
    return ok(res, await query('SELECT * FROM campaigns ORDER BY id DESC'));
  } catch (e) {
    next(e);
  }
});

router.post('/campaigns', validate(z.object({
  title: z.string().min(3).max(150),
  channel: z.enum(['push', 'email', 'whatsapp', 'sms']),
  body: z.string().min(3),
  audience: z.enum(['all', 'customers', 'vendors']).default('all'),
  scheduled_at: z.string().optional(),
})), async (req, res, next) => {
  try {
    const b = req.body;
    const r = await query(
      'INSERT INTO campaigns (title, channel, body, audience, status, scheduled_at, created_by) VALUES (?,?,?,?,?,?,?)',
      [b.title, b.channel, b.body, b.audience, b.scheduled_at ? 'scheduled' : 'draft', b.scheduled_at || null, req.user.id]
    );
    return ok(res, { id: r.insertId }, 'Campaign created', 201);
  } catch (e) {
    next(e);
  }
});

router.post('/campaigns/:id/send', async (req, res, next) => {
  try {
    const c = await getOne('SELECT * FROM campaigns WHERE id=?', [req.params.id]);
    if (!c) return fail(res, 'Campaign not found', 404);
    let users = [];
    if (c.audience === 'customers') users = await query("SELECT id FROM users WHERE role='customer' AND is_active=1");
    else if (c.audience === 'vendors') users = await query("SELECT id FROM users WHERE role='vendor' AND is_active=1");
    else users = await query('SELECT id FROM users WHERE is_active=1');
    for (const u of users) {
      await query('INSERT INTO notifications (user_id, title, body) VALUES (?,?,?)', [u.id, c.title, c.body]);
    }
    await query("UPDATE campaigns SET status='sent', sent_at=NOW() WHERE id=?", [c.id]);
    return ok(res, { sent_to: users.length }, `Sent to ${users.length} users`);
  } catch (e) {
    next(e);
  }
});

// ===== CMS =====
router.get('/pages', async (req, res, next) => {
  try {
    return ok(res, await query('SELECT * FROM pages ORDER BY id DESC'));
  } catch (e) {
    next(e);
  }
});

router.post('/pages', validate(z.object({
  title: z.string().min(2).max(200),
  slug: z.string().min(2).max(220),
  content: z.string().optional().or(z.literal('')),
  seo_title: z.string().optional().or(z.literal('')),
  seo_description: z.string().optional().or(z.literal('')),
  seo_keywords: z.string().optional().or(z.literal('')),
  is_published: z.boolean().default(true),
})), async (req, res, next) => {
  try {
    const b = req.body;
    const r = await query(
      'INSERT INTO pages (title, slug, content, seo_title, seo_description, seo_keywords, is_published, created_by) VALUES (?,?,?,?,?,?,?,?)',
      [b.title, b.slug, b.content || null, b.seo_title || null, b.seo_description || null, b.seo_keywords || null, b.is_published ? 1 : 0, req.user.id]
    );
    return ok(res, { id: r.insertId }, 'Page created', 201);
  } catch (e) {
    next(e);
  }
});

router.put('/pages/:id', async (req, res, next) => {
  try {
    const b = req.body;
    await query(
      'UPDATE pages SET title=COALESCE(?,title), slug=COALESCE(?,slug), content=COALESCE(?,content), seo_title=COALESCE(?,seo_title), seo_description=COALESCE(?,seo_description), seo_keywords=COALESCE(?,seo_keywords), is_published=COALESCE(?,is_published) WHERE id=?',
      [b.title || null, b.slug || null, b.content ?? null, b.seo_title || null, b.seo_description || null, b.seo_keywords || null, b.is_published == null ? null : b.is_published ? 1 : 0, req.params.id]
    );
    return ok(res, null, 'Page updated');
  } catch (e) {
    next(e);
  }
});

router.delete('/pages/:id', async (req, res, next) => {
  try {
    await query('DELETE FROM pages WHERE id=?', [req.params.id]);
    return ok(res, null, 'Page deleted');
  } catch (e) {
    next(e);
  }
});

router.get('/menus', async (req, res, next) => {
  try {
    return ok(res, await query('SELECT * FROM menus ORDER BY position, sort_order'));
  } catch (e) {
    next(e);
  }
});

router.post('/menus', validate(z.object({ label: z.string().min(1).max(100), url: z.string().min(1).max(500), position: z.enum(['header', 'footer', 'mobile']), sort_order: z.number().int().default(0) })), async (req, res, next) => {
  try {
    const r = await query('INSERT INTO menus (label, url, position, sort_order) VALUES (?,?,?,?)', [
      req.body.label, req.body.url, req.body.position, req.body.sort_order,
    ]);
    return ok(res, { id: r.insertId }, 'Menu added', 201);
  } catch (e) {
    next(e);
  }
});

router.delete('/menus/:id', async (req, res, next) => {
  try {
    await query('DELETE FROM menus WHERE id=?', [req.params.id]);
    return ok(res, null, 'Menu deleted');
  } catch (e) {
    next(e);
  }
});

// ===== FINANCE =====
router.get('/finance/overview', async (req, res, next) => {
  try {
    const [advance] = await query("SELECT IFNULL(SUM(advance_amount),0) total FROM orders WHERE payment_status IN ('advance_paid','paid')");
    const [commissions] = await query("SELECT IFNULL(SUM(platform_fee),0) total FROM orders WHERE status='delivered'");
    const [refunds] = await query('SELECT IFNULL(SUM(amount),0) total FROM refunds WHERE status="done"');
    const [pendingSettlements] = await query("SELECT COUNT(*) c, IFNULL(SUM(net_payable),0) amount FROM settlements WHERE status='pending'");
    const [payments] = await query('SELECT COUNT(*) c, IFNULL(SUM(amount),0) amount FROM payments WHERE status="success"');
    return ok(res, { advance_collected: advance.total, commissions: commissions.total, refunds: refunds.total, pending_settlements: pendingSettlements, payments });
  } catch (e) {
    next(e);
  }
});

router.get('/finance/payments', async (req, res, next) => {
  try {
    return ok(res, await query('SELECT p.*, o.order_no, u.name customer_name FROM payments p JOIN orders o ON o.id=p.order_id JOIN users u ON u.id=p.user_id ORDER BY p.id DESC LIMIT 50'));
  } catch (e) {
    next(e);
  }
});

router.get('/finance/settlements', async (req, res, next) => {
  try {
    return ok(res, await query('SELECT s.*, v.shop_name FROM settlements s JOIN vendors v ON v.id=s.vendor_id ORDER BY s.id DESC'));
  } catch (e) {
    next(e);
  }
});

router.post('/finance/settlements', validate(z.object({
  vendor_id: z.number().int(),
  period_from: z.string(),
  period_to: z.string(),
})), async (req, res, next) => {
  try {
    const { vendor_id, period_from, period_to } = req.body;
    const [agg] = await query(
      `SELECT IFNULL(SUM(gross),0) gross, IFNULL(SUM(commission),0) commission, IFNULL(SUM(platform_fee),0) platform_fee
       FROM vendor_earnings WHERE vendor_id=? AND status='pending' AND created_at BETWEEN ? AND ?`,
      [vendor_id, period_from, period_to]
    );
    const net = Number(agg.gross) - Number(agg.commission);
    const r = await query(
      'INSERT INTO settlements (vendor_id, period_from, period_to, gross, commission, platform_fee, net_payable) VALUES (?,?,?,?,?,?,?)',
      [vendor_id, period_from, period_to, agg.gross, agg.commission, agg.platform_fee, net]
    );
    return ok(res, { id: r.insertId, net_payable: net }, 'Settlement created', 201);
  } catch (e) {
    next(e);
  }
});

router.put('/finance/settlements/:id', validate(z.object({ status: z.enum(['pending', 'processing', 'paid', 'on_hold']), paid_ref: z.string().optional() })), async (req, res, next) => {
  try {
    await query('UPDATE settlements SET status=?, paid_ref=COALESCE(?,paid_ref), paid_at=IF(?="paid", NOW(), paid_at) WHERE id=?', [
      req.body.status, req.body.paid_ref || null, req.body.status, req.params.id,
    ]);
    if (req.body.status === 'paid') {
      const s = await getOne('SELECT * FROM settlements WHERE id=?', [req.params.id]);
      await query("UPDATE vendor_earnings SET status='settled', settled_at=NOW() WHERE vendor_id=? AND status='pending'", [s.vendor_id]);
    }
    return ok(res, null, 'Settlement updated');
  } catch (e) {
    next(e);
  }
});

router.get('/finance/refunds', async (req, res, next) => {
  try {
    return ok(res, await query('SELECT r.*, o.order_no FROM refunds r JOIN orders o ON o.id=r.order_id ORDER BY r.id DESC'));
  } catch (e) {
    next(e);
  }
});

// ===== COMPLAINTS =====
router.get('/complaints', async (req, res, next) => {
  try {
    return ok(res, await query('SELECT c.*, u.name user_name, u.phone FROM complaints c JOIN users u ON u.id=c.user_id ORDER BY c.id DESC'));
  } catch (e) {
    next(e);
  }
});

router.put('/complaints/:id', validate(z.object({ status: z.enum(['open', 'in_progress', 'resolved', 'closed']), admin_remark: z.string().max(1000).optional() })), async (req, res, next) => {
  try {
    await query('UPDATE complaints SET status=?, admin_remark=?, handled_by=? WHERE id=?', [
      req.body.status, req.body.admin_remark || null, req.user.id, req.params.id,
    ]);
    return ok(res, null, 'Complaint updated');
  } catch (e) {
    next(e);
  }
});

// ===== REPORTS =====
router.get('/reports/vendor-sales', async (req, res, next) => {
  try {
    const rows = await query(
      `SELECT v.id, v.shop_name, v.rating_avg,
        COUNT(o.id) total_orders,
        SUM(o.status='delivered') delivered,
        SUM(o.status='cancelled') cancelled,
        IFNULL(SUM(CASE WHEN o.status='delivered' THEN o.total END),0) gmv
       FROM vendors v LEFT JOIN orders o ON o.vendor_id=v.id
       GROUP BY v.id ORDER BY gmv DESC`
    );
    return ok(res, rows);
  } catch (e) {
    next(e);
  }
});

router.get('/reports/category-demand', async (req, res, next) => {
  try {
    const rows = await query(
      `SELECT c.name category, COUNT(oi.id) items_sold, IFNULL(SUM(oi.total),0) value
       FROM categories c
       LEFT JOIN products p ON p.category_id=c.id
       LEFT JOIN order_items oi ON oi.product_id=p.id
       LEFT JOIN orders o ON o.id=oi.order_id AND o.status='delivered'
       GROUP BY c.id ORDER BY value DESC`
    );
    return ok(res, rows);
  } catch (e) {
    next(e);
  }
});

router.get('/reports/area-demand', async (req, res, next) => {
  try {
    const rows = await query(
      `SELECT a.city, a.pincode, COUNT(o.id) orders, IFNULL(SUM(o.total),0) value
       FROM addresses a JOIN orders o ON o.address_id=a.id
       WHERE o.status != 'cancelled'
       GROUP BY a.city, a.pincode ORDER BY value DESC`
    );
    return ok(res, rows);
  } catch (e) {
    next(e);
  }
});

router.get('/reports/settlement', async (req, res, next) => {
  try {
    const rows = await query(
      `SELECT v.shop_name, IFNULL(SUM(e.gross),0) gross, IFNULL(SUM(e.commission),0) commission,
        IFNULL(SUM(CASE WHEN e.status='settled' THEN e.net END),0) settled,
        IFNULL(SUM(CASE WHEN e.status='pending' THEN e.net END),0) pending
       FROM vendors v LEFT JOIN vendor_earnings e ON e.vendor_id=v.id
       GROUP BY v.id`
    );
    return ok(res, rows);
  } catch (e) {
    next(e);
  }
});

router.get('/reports/performance', async (req, res, next) => {
  try {
    const vendors = await query(
      `SELECT v.shop_name, v.rating_avg, v.rating_count,
        COUNT(o.id) orders,
        SUM(o.status='delivered') delivered,
        ROUND(SUM(o.status='delivered') / NULLIF(COUNT(o.id),0) * 100, 1) success_rate
       FROM vendors v LEFT JOIN orders o ON o.vendor_id=v.id
       GROUP BY v.id ORDER BY success_rate DESC`
    );
    const customers = await query(
      `SELECT u.name, u.phone, COUNT(o.id) orders,
        IFNULL(SUM(CASE WHEN o.status='delivered' THEN o.total END),0) lifetime_value
       FROM users u LEFT JOIN orders o ON o.customer_id=u.id
       WHERE u.role='customer' GROUP BY u.id ORDER BY lifetime_value DESC LIMIT 20`
    );
    return ok(res, { vendors, customers });
  } catch (e) {
    next(e);
  }
});

// ===== SETTINGS =====
router.get('/settings', async (req, res, next) => {
  try {
    const rows = await query('SELECT * FROM site_settings ORDER BY group_name, `key`');
    return ok(res, rows);
  } catch (e) {
    next(e);
  }
});

router.put('/settings', validate(z.object({ key: z.string().min(1), value: z.string() })), async (req, res, next) => {
  try {
    await query('INSERT INTO site_settings (`key`, `value`, group_name) VALUES (?,?,?) ON DUPLICATE KEY UPDATE `value` = VALUES(`value`)', [
      req.body.key, req.body.value, req.body.group || 'general',
    ]);
    return ok(res, null, 'Setting saved');
  } catch (e) {
    next(e);
  }
});

router.put('/settings/bulk', validate(z.object({ settings: z.array(z.object({ key: z.string(), value: z.string(), group: z.string().optional() })) })), async (req, res, next) => {
  try {
    for (const s of req.body.settings) {
      await query('INSERT INTO site_settings (`key`, `value`, group_name) VALUES (?,?,?) ON DUPLICATE KEY UPDATE `value` = VALUES(`value`)', [
        s.key, s.value, s.group || 'general',
      ]);
    }
    return ok(res, null, 'Settings saved');
  } catch (e) {
    next(e);
  }
});

// ===== NOTIFICATION TEMPLATES =====
router.get('/templates', async (req, res, next) => {
  try {
    return ok(res, await query('SELECT * FROM notification_templates ORDER BY code, channel'));
  } catch (e) {
    next(e);
  }
});

router.put('/templates/:id', validate(z.object({ subject: z.string().optional(), body: z.string().min(3), is_active: z.boolean().optional() })), async (req, res, next) => {
  try {
    await query('UPDATE notification_templates SET subject=COALESCE(?,subject), body=?, is_active=COALESCE(?,is_active) WHERE id=?', [
      req.body.subject || null, req.body.body, req.body.is_active == null ? null : req.body.is_active ? 1 : 0, req.params.id,
    ]);
    return ok(res, null, 'Template updated');
  } catch (e) {
    next(e);
  }
});

// ===== SUBADMIN =====
router.post('/subadmins', validate(z.object({ name: z.string().min(2), phone: z.string().regex(/^\d{10}$/), email: z.string().email().optional().or(z.literal('')), password: z.string().min(8) })), async (req, res, next) => {
  try {
    const hash = bcrypt.hashSync(req.body.password, 10);
    const r = await query('INSERT INTO users (role, name, phone, email, password_hash, is_verified) VALUES (?,?,?,?,?,1)', [
      'subadmin', req.body.name, req.body.phone, req.body.email || null, hash,
    ]);
    return ok(res, { id: r.insertId }, 'Subadmin created', 201);
  } catch (e) {
    next(e);
  }
});

router.get('/notifications/recent', async (req, res, next) => {
  try {
    return ok(res, await query('SELECT n.*, u.name user_name FROM notifications n JOIN users u ON u.id=n.user_id ORDER BY n.id DESC LIMIT 50'));
  } catch (e) {
    next(e);
  }
});

module.exports = router;
