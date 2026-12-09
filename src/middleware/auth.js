const { verifyAccess } = require('../utils/jwt');
const { fail } = require('../utils/response');

function auth(required = true) {
  return (req, res, next) => {
    const header = req.headers.authorization || '';
    const token = header.startsWith('Bearer ') ? header.slice(7) : null;
    if (!token) {
      if (!required) return next();
      return fail(res, 'Authentication required', 401);
    }
    try {
      const payload = verifyAccess(token);
      req.user = { id: Number(payload.sub), role: payload.role, name: payload.name, phone: payload.phone };
      next();
    } catch (e) {
      if (!required) return next();
      return fail(res, 'Invalid or expired token', 401);
    }
  };
}

module.exports = auth;
