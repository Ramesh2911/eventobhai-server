function maskPhone(phone) {
  if (!phone || phone.length < 4) return '****';
  return phone.slice(0, 2) + '****' + phone.slice(-3);
}

function maskEmail(email) {
  if (!email || !email.includes('@')) return '***';
  const [u, d] = email.split('@');
  const head = u.slice(0, Math.min(2, u.length));
  return `${head}***@${d}`;
}

function maskDocNumber(doc) {
  if (!doc || doc.length < 4) return '****';
  return doc.slice(0, 3) + '****' + doc.slice(-1);
}

module.exports = { maskPhone, maskEmail, maskDocNumber };
