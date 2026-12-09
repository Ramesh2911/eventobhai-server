const express = require('express');
const bcrypt = require('bcryptjs');
const { z } = require('zod');
const { query, getOne } = require('../config/db');
const { signAccess, signRefresh, verifyRefresh, hashToken } = require('../utils/jwt');
const { generateOtp, otpExpiryDate } = require('../utils/otp');
const { ok, fail } = require('../utils/response');
const validate = require('../middleware/validate');
const auth = require('../middleware/auth');
const { otpLimiter, authLimiter } = require('../middleware/rateLimit');
const notify = require('../services/notify');
const env = require('../config/env');

const router = express.Router();

const phoneSchema = z.object({ phone: z.string().regex(/^\d{10}$/, 'Valid 10-digit phone required') });

const otpSchema = phoneSchema.extend({
  code: z.string().length(6, '6-digit OTP'),
  purpose: z.enum(['login', 'register', 'reset']).default('login'),
});

const passwordLoginSchema = z.object({
  phone: z.string().regex(/^\d{10}$/),
  password: z.string().min(6),
});

async function issueTokens(user, res) {
  const accessToken = signAccess(user);
  const refreshToken = signRefresh(user);
  await query(
    'INSERT INTO refresh_tokens (user_id, token_hash, expires_at) VALUES (?,?, DATE_ADD(NOW(), INTERVAL 30 DAY))',
    [user.id, hashToken(refreshToken)]
  );
  await query('UPDATE users SET last_login_at = NOW() WHERE id = ?', [user.id]);
  const safe = {
    id: user.id,
    role: user.role,
    name: user.name,
    phone: user.phone,
    email: user.email || null,
    is_verified: user.is_verified,
  };
  return ok(res, { user: safe, accessToken, refreshToken }, 'OK');
}

// POST /auth/send-otp
router.post('/send-otp', otpLimiter, validate(phoneSchema), async (req, res, next) => {
  try {
    const { phone } = req.body;
    const code = generateOtp();
    await query(
      'INSERT INTO otp_codes (phone, code, purpose, expires_at) VALUES (?,?,?,?)',
      [phone, code, req.body.purpose || 'login', otpExpiryDate()]
    );
    await notify.sms.send(phone, `${code} is your EventoBhai login OTP. Valid for ${env.otp.expiryMinutes} minutes.`);
    // In development also expose OTP for easy testing
    const data = env.nodeEnv === 'development' ? { devOtp: code } : {};
    return ok(res, data, 'OTP sent successfully');
  } catch (e) {
    next(e);
  }
});

// POST /auth/verify-otp  -> register/login
router.post('/verify-otp', authLimiter, validate(otpSchema), async (req, res, next) => {
  try {
    const { phone, code, purpose } = req.body;
    const row = await getOne(
      'SELECT * FROM otp_codes WHERE phone=? AND purpose=? AND is_used=0 ORDER BY id DESC LIMIT 1',
      [phone, purpose]
    );
    if (!row) return fail(res, 'OTP not found or expired', 400);
    if (new Date(row.expires_at) < new Date()) return fail(res, 'OTP expired', 400);
    if (row.attempts >= env.otp.maxAttempts) return fail(res, 'Too many attempts, request new OTP', 429);
    if (row.code !== code) {
      await query('UPDATE otp_codes SET attempts = attempts + 1 WHERE id = ?', [row.id]);
      return fail(res, 'Incorrect OTP', 400);
    }
    await query('UPDATE otp_codes SET is_used = 1 WHERE id = ?', [row.id]);

    let user = await getOne('SELECT * FROM users WHERE phone = ?', [phone]);
    if (!user) {
      const r = await query('INSERT INTO users (phone, role, is_verified) VALUES (?,?,1)', [phone, 'customer']);
      user = await getOne('SELECT * FROM users WHERE id = ?', [r.insertId]);
    } else if (!user.is_active) {
      return fail(res, 'Account disabled. Contact support.', 403);
    } else {
      await query('UPDATE users SET is_verified = 1 WHERE id = ?', [user.id]);
      user.is_verified = 1;
    }
    return issueTokens(user, res);
  } catch (e) {
    next(e);
  }
});

// POST /auth/login (password — admin/vendor)
router.post('/login', authLimiter, validate(passwordLoginSchema), async (req, res, next) => {
  try {
    const { phone, password } = req.body;
    const user = await getOne('SELECT * FROM users WHERE phone = ?', [phone]);
    if (!user || !user.password_hash) return fail(res, 'Invalid credentials', 401);
    if (!bcrypt.compareSync(password, user.password_hash)) return fail(res, 'Invalid credentials', 401);
    if (!user.is_active) return fail(res, 'Account disabled', 403);
    return issueTokens(user, res);
  } catch (e) {
    next(e);
  }
});

// POST /auth/refresh
router.post('/refresh', async (req, res, next) => {
  try {
    const { refreshToken } = req.body;
    if (!refreshToken) return fail(res, 'refreshToken required', 400);
    let payload;
    try {
      payload = verifyRefresh(refreshToken);
    } catch {
      return fail(res, 'Invalid refresh token', 401);
    }
    const stored = await getOne('SELECT * FROM refresh_tokens WHERE token_hash = ? AND revoked = 0', [
      hashToken(refreshToken),
    ]);
    if (!stored) return fail(res, 'Refresh token revoked', 401);
    if (new Date(stored.expires_at) < new Date()) return fail(res, 'Refresh token expired', 401);
    const user = await getOne('SELECT * FROM users WHERE id = ?', [payload.sub]);
    if (!user || !user.is_active) return fail(res, 'User not found or disabled', 401);
    // rotation: revoke old, issue new
    await query('UPDATE refresh_tokens SET revoked = 1 WHERE id = ?', [stored.id]);
    return issueTokens(user, res);
  } catch (e) {
    next(e);
  }
});

// POST /auth/logout
router.post('/logout', auth(), async (req, res, next) => {
  try {
    const { refreshToken } = req.body;
    if (refreshToken) await query('UPDATE refresh_tokens SET revoked=1 WHERE token_hash=?', [hashToken(refreshToken)]);
    return ok(res, null, 'Logged out');
  } catch (e) {
    next(e);
  }
});

// GET /auth/me
router.get('/me', auth(), async (req, res, next) => {
  try {
    const user = await getOne(
      'SELECT id, role, name, phone, email, avatar, is_verified, created_at FROM users WHERE id = ?',
      [req.user.id]
    );
    if (!user) return fail(res, 'User not found', 404);
    let vendor = null;
    if (user.role === 'vendor') {
      vendor = await getOne('SELECT id, shop_name, status, rating_avg FROM vendors WHERE user_id = ?', [user.id]);
    }
    return ok(res, { ...user, vendor });
  } catch (e) {
    next(e);
  }
});

// PUT /auth/profile
router.put(
  '/profile',
  auth(),
  validate(z.object({ name: z.string().min(2).max(100).optional(), email: z.string().email().optional().or(z.literal('')) })),
  async (req, res, next) => {
    try {
      const { name, email } = req.body;
      await query('UPDATE users SET name = COALESCE(?, name), email = COALESCE(NULLIF(?, \'\'), email) WHERE id = ?', [
        name || null,
        email || null,
        req.user.id,
      ]);
      return ok(res, null, 'Profile updated');
    } catch (e) {
      next(e);
    }
  }
);

module.exports = router;
