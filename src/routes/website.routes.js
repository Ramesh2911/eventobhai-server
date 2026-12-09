const express = require('express');
const { query, getOne } = require('../config/db');
const { ok, fail } = require('../utils/response');

const router = express.Router();

// Public website API

// GET /website/menus
router.get('/menus', async (req, res, next) => {
  try {
    const rows = await query('SELECT * FROM menus WHERE is_active=1 ORDER BY position, sort_order');
    const grouped = { header: [], footer: [], mobile: [] };
    rows.forEach((r) => (grouped[r.position] = grouped[r.position] || []).push(r));
    return ok(res, grouped);
  } catch (e) {
    next(e);
  }
});

// GET /website/pages
router.get('/pages', async (req, res, next) => {
  try {
    const rows = await query(
      'SELECT id, title, slug, seo_title, seo_description, seo_keywords, updated_at FROM pages WHERE is_published=1 ORDER BY title'
    );
    return ok(res, rows);
  } catch (e) {
    next(e);
  }
});

// GET /website/pages/:slug
router.get('/pages/:slug', async (req, res, next) => {
  try {
    const page = await getOne('SELECT * FROM pages WHERE slug=? AND is_published=1', [req.params.slug]);
    if (!page) return fail(res, 'Page not found', 404);
    return ok(res, page);
  } catch (e) {
    next(e);
  }
});

// GET /website/settings  (public subset for theming)
router.get('/settings', async (req, res, next) => {
  try {
    const rows = await query("SELECT `key`, `value` FROM site_settings WHERE group_name IN ('general','branding','finance')");
    const out = {};
    rows.forEach((r) => (out[r.key] = r.value));
    return ok(res, out);
  } catch (e) {
    next(e);
  }
});

// GET /website/seo/:type/:slug  (generic SEO meta)
router.get('/seo/:type/:slug', async (req, res, next) => {
  try {
    const { type, slug } = req.params;
    let meta = null;
    if (type === 'page') meta = await getOne('SELECT seo_title, seo_description, seo_keywords, title FROM pages WHERE slug=?', [slug]);
    else if (type === 'category')
      meta = await getOne('SELECT seo_title, seo_description, name AS title FROM categories WHERE slug=?', [slug]);
    else if (type === 'product')
      meta = await getOne('SELECT seo_title, seo_description, name AS title, description FROM products WHERE slug=?', [slug]);
    if (!meta) return fail(res, 'Not found', 404);
    return ok(res, {
      title: meta.seo_title || meta.title,
      description: meta.seo_description || null,
      keywords: meta.seo_keywords || null,
    });
  } catch (e) {
    next(e);
  }
});

module.exports = router;
