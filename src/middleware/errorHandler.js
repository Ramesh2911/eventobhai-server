const { fail } = require('../utils/response');
const env = require('../config/env');

function notFound(req, res) {
  fail(res, 'Route not found', 404);
}

// eslint-disable-next-line no-unused-vars
function errorHandler(err, req, res, next) {
  console.error('[error]', req.method, req.originalUrl, err.message);
  if (err.type === 'entity.parse.large') return fail(res, 'Payload too large', 413);
  if (err.code === 'ER_DUP_ENTRY') return fail(res, 'Duplicate entry: record already exists', 409);
  const status = err.status || err.statusCode || 500;
  const message =
    env.nodeEnv === 'production' && status === 500 ? 'Internal server error' : err.message || 'Internal server error';
  fail(res, message, status);
}

module.exports = { notFound, errorHandler };
