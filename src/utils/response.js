function ok(res, data = null, message = 'OK', status = 200) {
  return res.status(status).json({ success: true, message, data });
}

function fail(res, message = 'Error', status = 400, errors = null) {
  return res.status(status).json({ success: false, message, errors });
}

function paginated(res, { items, total, page, limit }, message = 'OK') {
  return res.status(200).json({
    success: true,
    message,
    data: { items, total, page, limit, pages: Math.ceil(total / limit) || 1 },
  });
}

module.exports = { ok, fail, paginated };
