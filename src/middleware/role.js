const { fail } = require('../utils/response');

function role(...roles) {
  return (req, res, next) => {
    if (!req.user) return fail(res, 'Authentication required', 401);
    if (!roles.includes(req.user.role)) return fail(res, 'Forbidden: insufficient role', 403);
    next();
  };
}

module.exports = role;
