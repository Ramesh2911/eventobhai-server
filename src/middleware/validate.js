const { fail } = require('../utils/response');

function validate(schema, where = 'body') {
  return (req, res, next) => {
    const result = schema.safeParse(req[where]);
    if (!result.success) {
      const errors = result.error.issues.map((i) => ({ field: i.path.join('.'), message: i.message }));
      return fail(res, 'Validation failed', 422, errors);
    }
    req[where] = result.data;
    next();
  };
}

module.exports = validate;
