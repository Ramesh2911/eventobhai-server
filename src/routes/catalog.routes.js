const express = require('express');
const { query, getOne } = require('../config/db');
const { ok, fail, paginated } = require('../utils/response');
const auth = require('../middleware/auth');

const router = express.Router();

// GET /catalog/categories
router.get('/categories', async (req, res, next) => {
  try {
    const rows = await query(
      `SELECT c.*, (SELECT COUNT(*) FROM products p WHERE p.category_id=c.id AND p.is_active=1) AS product_count
       FROM categories c WHERE c.is_active=1 ORDER BY c.sort_order, c.name`
    );
    return ok(res, rows);
  } catch (e) {
    next(e);
  }
});

// GET /catalog/categories/:slug
router.get('/categories/:slug', async (req, res, next) => {
  try {
    const cat = await getOne('SELECT * FROM categories WHERE slug=? AND is_active=1', [req.params.slug]);
    if (!cat) return fail(res, 'Category not found', 404);
    const children = await query('SELECT * FROM categories WHERE parent_id=? AND is_active=1', [cat.id]);
    return ok(res, { ...cat, children });
  } catch (e) {
    next(e);
  }
});

// GET /catalog/products?search=&category=&brand=&min=&max=&sort=&page=&limit=
router.get('/products', async (req, res, next) => {
  try {
    const page = Math.max(1, Number(req.query.page) || 1);
    const limit = Math.min(50, Number(req.query.limit) || 20);
    const offset = (page - 1) * limit;
    const where = ['p.is_active = 1'];
    const params = [];

    if (req.query.search) {
      where.push('(p.name LIKE ? OR p.description LIKE ?)');
      params.push(`%${req.query.search}%`, `%${req.query.search}%`);
    }
    if (req.query.category) {
      where.push('(p.category_id = ? OR p.category_id IN (SELECT id FROM categories WHERE slug = ? OR parent_id = (SELECT id FROM categories WHERE slug = ?)))');
      params.push(Number(req.query.category) || 0, req.query.category, req.query.category);
    }
    if (req.query.brand) {
      where.push('p.brand_id = (SELECT id FROM brands WHERE slug = ?)');
      params.push(req.query.brand);
    }
    if (req.query.min) {
      where.push('p.price >= ?');
      params.push(Number(req.query.min));
    }
    if (req.query.max) {
      where.push('p.price <= ?');
      params.push(Number(req.query.max));
    }
    if (req.query.featured === '1') where.push('p.is_featured = 1');
    if (req.query.vendor) {
      where.push('p.vendor_id = ?');
      params.push(Number(req.query.vendor));
    }

    const orderMap = {
      price_asc: 'p.price ASC',
      price_desc: 'p.price DESC',
      rating: 'p.rating_avg DESC',
      newest: 'p.created_at DESC',
    };
    const orderBy = orderMap[req.query.sort] || 'p.is_featured DESC, p.id DESC';

    const whereSql = where.join(' AND ');
    const [{ total }] = await query(`SELECT COUNT(*) AS total FROM products p WHERE ${whereSql}`, params);
    const items = await query(
      `SELECT p.id, p.name, p.slug, p.price, p.mrp, p.image, p.stock_qty, p.min_order_qty,
              p.rating_avg, p.rating_count, p.is_featured,
              c.name AS category_name, c.slug AS category_slug,
              u.shortcode AS unit, b.name AS brand_name
       FROM products p
       JOIN categories c ON c.id = p.category_id
       JOIN units u ON u.id = p.unit_id
       LEFT JOIN brands b ON b.id = p.brand_id
       WHERE ${whereSql} ORDER BY ${orderBy} LIMIT ? OFFSET ?`,
      [...params, limit, offset]
    );
    return paginated(res, { items, total, page, limit });
  } catch (e) {
    next(e);
  }
});

// GET /catalog/products/:slug
router.get('/products/:slug', async (req, res, next) => {
  try {
    const p = await getOne(
      `SELECT p.*, c.name AS category_name, c.slug AS category_slug,
              u.shortcode AS unit, u.name AS unit_name, b.name AS brand_name,
              v.id AS vendor_user_id, ve.shop_name AS vendor_shop_name
       FROM products p
       JOIN categories c ON c.id = p.category_id
       JOIN units u ON u.id = p.unit_id
       LEFT JOIN brands b ON b.id = p.brand_id
       LEFT JOIN vendors ve ON ve.id = p.vendor_id
       LEFT JOIN users v ON v.id = ve.user_id
       WHERE p.slug = ? AND p.is_active = 1`,
      [req.params.slug]
    );
    if (!p) return fail(res, 'Product not found', 404);
    const related = await query(
      `SELECT p.id, p.name, p.slug, p.price, p.mrp, p.image, u.shortcode AS unit
       FROM products p JOIN units u ON u.id=p.unit_id
       WHERE p.category_id=? AND p.id != ? AND p.is_active=1 LIMIT 8`,
      [p.category_id, p.id]
    );
    const reviews = await query(
      `SELECT r.rating, r.comment, r.created_at, u.name AS user_name
       FROM reviews r JOIN users u ON u.id=r.user_id
       WHERE r.product_id=? AND r.is_active=1 ORDER BY r.id DESC LIMIT 10`,
      [p.id]
    );
    return ok(res, { ...p, related, reviews });
  } catch (e) {
    next(e);
  }
});

// GET /catalog/brands
router.get('/brands', async (req, res, next) => {
  try {
    const rows = await query('SELECT * FROM brands WHERE is_active=1 ORDER BY name');
    return ok(res, rows);
  } catch (e) {
    next(e);
  }
});

// GET /catalog/units
router.get('/units', async (req, res, next) => {
  try {
    const rows = await query('SELECT * FROM units WHERE is_active=1 ORDER BY name');
    return ok(res, rows);
  } catch (e) {
    next(e);
  }
});

// GET /catalog/featured
router.get('/featured', async (req, res, next) => {
  try {
    const rows = await query(
      `SELECT p.id, p.name, p.slug, p.price, p.mrp, p.image, p.rating_avg, u.shortcode AS unit
       FROM products p JOIN units u ON u.id=p.unit_id
       WHERE p.is_active=1 AND p.is_featured=1 ORDER BY p.id DESC LIMIT 12`
    );
    return ok(res, rows);
  } catch (e) {
    next(e);
  }
});

// GET /catalog/check-coupon?code=&order_total=&vendor=
router.get('/check-coupon', auth(true), async (req, res, next) => {
  try {
    const { code, order_total = 0, vendor } = req.query;
    if (!code) return fail(res, 'code required', 400);
    const c = await getOne('SELECT * FROM coupons WHERE code = ? AND is_active = 1', [String(code).toUpperCase()]);
    if (!c) return fail(res, 'Invalid coupon code', 404);
    const now = new Date();
    if (c.starts_at && new Date(c.starts_at) > now) return fail(res, 'Coupon not started yet', 400);
    if (c.ends_at && new Date(c.ends_at) < now) return fail(res, 'Coupon expired', 400);
    if (c.usage_limit && c.used_count >= c.usage_limit) return fail(res, 'Coupon usage limit reached', 400);
    if (Number(order_total) < Number(c.min_order)) return fail(res, `Min order ₹${c.min_order} required`, 400);
    if (c.vendor_id && vendor && Number(vendor) !== Number(c.vendor_id))
      return fail(res, 'Coupon not applicable for this vendor', 400);
    if (req.user) {
      const assigned = await getOne('SELECT * FROM coupon_assignments WHERE coupon_id=? AND user_id=?', [c.id, req.user.id]);
      const used = await getOne('SELECT * FROM coupon_assignments WHERE coupon_id=? AND user_id=? AND used_at IS NOT NULL', [
        c.id,
        req.user.id,
      ]);
      if (assigned && used) return fail(res, 'Coupon already used', 400);
    }
    let discount = c.type === 'percent' ? (Number(order_total) * Number(c.value)) / 100 : Number(c.value);
    if (c.max_discount) discount = Math.min(discount, Number(c.max_discount));
    discount = Math.round(discount * 100) / 100;
    return ok(res, { code: c.code, type: c.type, value: c.value, discount, final_total: Number(order_total) - discount });
  } catch (e) {
    next(e);
  }
});

module.exports = router;
