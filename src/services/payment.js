// Mock payment gateway — same interface as Razorpay-style: create -> verify
const crypto = require('crypto');

function createOrder(amount, receipt, meta = {}) {
  const id = `mockpay_${crypto.randomBytes(8).toString('hex')}`;
  return {
    id,
    amount: Math.round(Number(amount) * 100), // paise
    currency: 'INR',
    receipt,
    status: 'created',
    meta,
    created_at: Date.now(),
  };
}

function sign(payload) {
  return crypto.createHmac('sha256', 'mock_secret').update(JSON.stringify(payload)).digest('hex');
}

function verify(orderId, paymentId, signature, expectedPayload) {
  // Mock verify: signature must match HMAC of orderId|paymentId
  const expected = crypto
    .createHmac('sha256', 'mock_secret')
    .update(`${orderId}|${paymentId}`)
    .digest('hex');
  return expected === signature;
}

module.exports = { createOrder, sign, verify };
