const crypto = require('crypto');
const env = require('../config/env');

function generateOtp() {
  const max = Math.pow(10, env.otp.length) - 1;
  const min = Math.pow(10, env.otp.length - 1);
  const n = crypto.randomInt(min, max + 1);
  return String(n);
}

function otpExpiryDate() {
  return new Date(Date.now() + env.otp.expiryMinutes * 60 * 1000);
}

module.exports = { generateOtp, otpExpiryDate };
