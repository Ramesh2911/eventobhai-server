const jwt = require('jsonwebtoken');
const crypto = require('crypto');
const env = require('../config/env');

function signAccess(user) {
  return jwt.sign(
    { sub: user.id, role: user.role, name: user.name, phone: user.phone },
    env.jwt.accessSecret,
    { expiresIn: env.jwt.accessExpire }
  );
}

function signRefresh(user) {
  return jwt.sign({ sub: user.id, t: crypto.randomUUID() }, env.jwt.refreshSecret, {
    expiresIn: env.jwt.refreshExpire,
  });
}

function verifyAccess(token) {
  return jwt.verify(token, env.jwt.accessSecret);
}

function verifyRefresh(token) {
  return jwt.verify(token, env.jwt.refreshSecret);
}

function hashToken(token) {
  return crypto.createHash('sha256').update(token).digest('hex');
}

module.exports = { signAccess, signRefresh, verifyAccess, verifyRefresh, hashToken };
