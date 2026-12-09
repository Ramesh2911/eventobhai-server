require('dotenv').config();
const mysql = require('mysql2/promise');
const bcrypt = require('bcryptjs');

const cat = (name, slug, sort) => ({ name, slug, sort_order: sort });

const CATEGORIES = [
  cat('Vegetables', 'vegetables', 1),
  cat('Fruits', 'fruits', 2),
  cat('Flowers', 'flowers', 3),
  cat('Grocery', 'grocery', 4),
  cat('Dairy & Bakery', 'dairy-bakery', 5),
];

const UNITS = [
  { name: 'Kilogram', shortcode: 'kg' },
  { name: 'Gram', shortcode: 'g' },
  { name: 'Piece', shortcode: 'pc' },
  { name: 'Liter', shortcode: 'ltr' },
  { name: 'Pack', shortcode: 'pack' },
  { name: 'Dozen', shortcode: 'dozen' },
];

const BRANDS = [
  { name: 'Fresh Farm', slug: 'fresh-farm' },
  { name: 'Organic India', slug: 'organic-india' },
  { name: 'Daily Basket', slug: 'daily-basket' },
];

const PRODUCTS = [
  { cat: 'vegetables', name: 'Tomato', slug: 'tomato', price: 28, mrp: 35, unit: 'kg' },
  { cat: 'vegetables', name: 'Onion', slug: 'onion', price: 35, mrp: 42, unit: 'kg' },
  { cat: 'vegetables', name: 'Potato', slug: 'potato', price: 22, mrp: 28, unit: 'kg' },
  { cat: 'vegetables', name: 'Spinach', slug: 'spinach', price: 18, mrp: 24, unit: 'bundle' },
  { cat: 'fruits', name: 'Banana', slug: 'banana', price: 55, mrp: 65, unit: 'dozen' },
  { cat: 'fruits', name: 'Apple', slug: 'apple', price: 140, mrp: 165, unit: 'kg' },
  { cat: 'fruits', name: 'Mango', slug: 'mango', price: 120, mrp: 150, unit: 'kg' },
  { cat: 'flowers', name: 'Rose Bouquet', slug: 'rose-bouquet', price: 199, mrp: 249, unit: 'pc' },
  { cat: 'flowers', name: 'Marigold Garland', slug: 'marigold-garland', price: 99, mrp: 120, unit: 'pc' },
  { cat: 'grocery', name: 'Basmati Rice', slug: 'basmati-rice', price: 120, mrp: 145, unit: 'kg' },
  { cat: 'grocery', name: 'Toor Dal', slug: 'toor-dal', price: 155, mrp: 180, unit: 'kg' },
  { cat: 'dairy-bakery', name: 'Fresh Milk', slug: 'fresh-milk', price: 64, mrp: 68, unit: 'ltr' },
];

const PAGES = [
  { title: 'About Us', slug: 'about-us', content: '<h2>About EventoBhai</h2><p>EventoBhai — आपका Event हमारी जिम्मेदारी. We deliver fresh vegetables, fruits, flowers and grocery for your events and daily needs.</p>' },
  { title: 'Contact Us', slug: 'contact-us', content: '<h2>Contact Us</h2><p>Email: support@eventobhai.com<br/>Phone: +91 98765 43210</p>' },
  { title: 'Terms & Conditions', slug: 'terms', content: '<h2>Terms & Conditions</h2><p>These terms govern your use of EventoBhai platform.</p>' },
  { title: 'Privacy Policy', slug: 'privacy-policy', content: '<h2>Privacy Policy</h2><p>We respect your privacy and protect your personal data.</p>' },
  { title: 'FAQs', slug: 'faqs', content: '<h2>FAQs</h2><p><strong>How does advance payment work?</strong><br/>Pay 20% advance online, rest on delivery.</p>' },
];

const TEMPLATES = [
  { code: 'order_placed', channel: 'whatsapp', subject: 'Order {{order_no}} placed', body: 'Hi {{customer_name}}, your order {{order_no}} of {{total}} has been placed. PDF invoice attached.' },
  { code: 'order_placed', channel: 'email', subject: 'Order {{order_no}} confirmed', body: 'Your order {{order_no}} has been received. Total: {{total}}' },
  { code: 'order_placed', channel: 'push', subject: 'Order placed', body: 'Order {{order_no}} placed successfully' },
  { code: 'vendor_new_order', channel: 'email', subject: 'New order {{order_no}}', body: 'You have a new order {{order_no}} worth {{total}}. Accept or reject from your dashboard.' },
  { code: 'vendor_new_order', channel: 'whatsapp', subject: 'New order', body: 'New order {{order_no}} received. Total {{total}}. PDF attached.' },
  { code: 'otp_login', channel: 'sms', subject: 'Login OTP', body: '{{otp}} is your EventoBhai login OTP. Valid for {{minutes}} minutes.' },
];

const SETTINGS = [
  ['site_name', 'EventoBhai', 'general'],
  ['tagline', 'आपका Event हमारी जिम्मेदारी', 'general'],
  ['contact_email', 'support@eventobhai.com', 'general'],
  ['contact_phone', '+91 98765 43210', 'general'],
  ['currency', 'INR', 'general'],
  ['advance_percent', '20', 'finance'],
  ['platform_fee_percent', '5', 'finance'],
  ['delivery_fee_default', '0', 'finance'],
  ['payment_gateway', 'mock', 'payment'],
  ['logo_light', '/uploads/logo/logo-light.png', 'branding'],
  ['logo_dark', '/uploads/logo/logo-dark.png', 'branding'],
  ['theme_primary', '#1B5E20', 'branding'],
  ['theme_secondary', '#F57C00', 'branding'],
  ['app_theme_primary', '#1B5E20', 'branding'],
  ['referral_enabled', '1', 'referral'],
  ['referral_reward_amount', '100', 'referral'],
];

const MENUS = [
  { label: 'Home', url: '/', position: 'header', sort_order: 1 },
  { label: 'Categories', url: '/categories', position: 'header', sort_order: 2 },
  { label: 'Products', url: '/products', position: 'header', sort_order: 3 },
  { label: 'About', url: '/about-us', position: 'header', sort_order: 4 },
  { label: 'Contact', url: '/contact-us', position: 'header', sort_order: 5 },
  { label: 'Terms', url: '/terms', position: 'footer', sort_order: 1 },
  { label: 'Privacy', url: '/privacy-policy', position: 'footer', sort_order: 2 },
  { label: 'FAQs', url: '/faqs', position: 'footer', sort_order: 3 },
];

(async () => {
  const conn = await mysql.createConnection({
    host: process.env.DB_HOST || 'localhost',
    port: Number(process.env.DB_PORT || 3306),
    user: process.env.DB_USER || 'root',
    password: process.env.DB_PASSWORD || '',
    database: process.env.DB_NAME || 'eventobhai',
    multipleStatements: true,
  });
  console.log('[seed] connected');

  // users
  const adminPass = await bcrypt.hash('Admin@123', 10);
  const [existingAdmin] = await conn.query('SELECT id FROM users WHERE phone = ?', ['9999999999']);
  let adminId;
  if (!existingAdmin.length) {
    const [r] = await conn.query(
      'INSERT INTO users (role,name,phone,email,password_hash,is_verified) VALUES (?,?,?,?,?,1)',
      ['admin', 'Super Admin', '9999999999', 'admin@eventobhai.com', adminPass]
    );
    adminId = r.insertId;
  } else adminId = existingAdmin[0].id;

  const custPass = await bcrypt.hash('Cust@123', 10);
  const [existingCust] = await conn.query('SELECT id FROM users WHERE phone = ?', ['9000000001']);
  let custId;
  if (!existingCust.length) {
    const [r] = await conn.query(
      'INSERT INTO users (role,name,phone,email,password_hash,is_verified) VALUES (?,?,?,?,?,1)',
      ['customer', 'Rahul Sharma', '9000000001', 'customer@eventobhai.com', custPass]
    );
    custId = r.insertId;
  } else custId = existingCust[0].id;

  const vendPass = await bcrypt.hash('Vend@123', 10);
  const [existingVend] = await conn.query('SELECT id FROM users WHERE phone = ?', ['9000000002']);
  let vendUserId;
  if (!existingVend.length) {
    const [r] = await conn.query(
      'INSERT INTO users (role,name,phone,email,password_hash,is_verified) VALUES (?,?,?,?,?,1)',
      ['vendor', 'Fresh Mart Vendor', '9000000002', 'vendor@eventobhai.com', vendPass]
    );
    vendUserId = r.insertId;
  } else vendUserId = existingVend[0].id;

  const [venRows] = await conn.query('SELECT id FROM vendors WHERE user_id = ?', [vendUserId]);
  let vendorId;
  if (!venRows.length) {
    const [r] = await conn.query(
      'INSERT INTO vendors (user_id,shop_name,shop_slug,status) VALUES (?,?,?,?)',
      [vendUserId, 'Fresh Mart', 'fresh-mart', 'approved']
    );
    vendorId = r.insertId;
  } else vendorId = venRows[0].id;

  // addresses
  const [addrCount] = await conn.query('SELECT COUNT(*) c FROM addresses WHERE user_id = ?', [custId]);
  if (!addrCount[0].c) {
    await conn.query(
      'INSERT INTO addresses (user_id,label,line1,city,pincode,is_default) VALUES (?,?,?,?,?,1)',
      [custId, 'Home', '221B Event Street, Near Market', 'Mumbai', '400001']
    );
  }

  // units
  for (const u of UNITS) {
    await conn.query('INSERT IGNORE INTO units (name,shortcode) VALUES (?,?)', [u.name, u.shortcode]);
  }
  const [unitRows] = await conn.query('SELECT id, shortcode FROM units');
  const unitMap = Object.fromEntries(unitRows.map((u) => [u.shortcode, u.id]));

  // brands
  for (const b of BRANDS) {
    await conn.query('INSERT IGNORE INTO brands (name,slug) VALUES (?,?)', [b.name, b.slug]);
  }

  // categories
  for (const c of CATEGORIES) {
    await conn.query('INSERT IGNORE INTO categories (name,slug,sort_order) VALUES (?,?,?)', [c.name, c.slug, c.sort_order]);
  }
  const [catRows] = await conn.query('SELECT id, slug FROM categories');
  const catMap = Object.fromEntries(catRows.map((c) => [c.slug, c.id]));

  // products
  for (const p of PRODUCTS) {
    const [ex] = await conn.query('SELECT id FROM products WHERE slug = ?', [p.slug]);
    if (ex.length) continue;
    const unitId = unitMap[p.unit] || unitMap['pc'] || 1;
    await conn.query(
      'INSERT INTO products (category_id,unit_id,vendor_id,name,slug,base_price,price,mrp,stock_qty,is_featured) VALUES (?,?,?,?,?,?,?,?,?,1)',
      [catMap[p.cat], unitId, vendorId, p.name, p.slug, p.price, p.price, p.mrp, 500]
    );
    const [pr] = await conn.query('SELECT id, price FROM products WHERE slug = ?', [p.slug]);
    await conn.query(
      'INSERT INTO product_prices (product_id,price,effective_date,created_by) VALUES (?,?,CURDATE(),?)',
      [pr[0].id, pr[0].price, adminId]
    );
  }

  // pages
  for (const p of PAGES) {
    await conn.query(
      'INSERT IGNORE INTO pages (title,slug,content,seo_title,seo_description) VALUES (?,?,?,?,?)',
      [p.title, p.slug, p.content, `${p.title} | EventoBhai`, `${p.title} - EventoBhai official page`]
    );
  }

  // menus
  const [menuCount] = await conn.query('SELECT COUNT(*) c FROM menus');
  if (!menuCount[0].c) {
    for (const m of MENUS) {
      await conn.query('INSERT INTO menus (label,url,position,sort_order) VALUES (?,?,?,?)', [m.label, m.url, m.position, m.sort_order]);
    }
  }

  // settings
  for (const [k, v, g] of SETTINGS) {
    await conn.query('INSERT IGNORE INTO site_settings (`key`,`value`,group_name) VALUES (?,?,?)', [k, v, g]);
  }

  // templates
  for (const t of TEMPLATES) {
    await conn.query('INSERT IGNORE INTO notification_templates (code,channel,subject,body) VALUES (?,?,?,?)', [t.code, t.channel, t.subject, t.body]);
  }

  // sample coupon
  await conn.query(
    "INSERT IGNORE INTO coupons (code,description,type,value,min_order,max_discount,usage_limit) VALUES ('WELCOME10','Welcome 10% off','percent',10,100,50,1000)"
  );

  console.log('[seed] done. Logins:');
  console.log('  admin    : 9999999999 / Admin@123');
  console.log('  customer : 9000000001 / Cust@123');
  console.log('  vendor   : 9000000002 / Vend@123');
  await conn.end();
})().catch((e) => {
  console.error('[seed] failed:', e);
  process.exit(1);
});
