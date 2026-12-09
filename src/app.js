const express = require('express');
const path = require('path');
const cors = require('cors');
const helmet = require('helmet');
const env = require('./config/env');
const { globalLimiter } = require('./middleware/rateLimit');
const { notFound, errorHandler } = require('./middleware/errorHandler');
const { uploadDir } = require('./middleware/upload');

const app = express();

// Behind the Apache PHP relay (single trusted hop: our own host).
// express-rate-limit rejects permissive `true`; use the hop count instead.
app.set('trust proxy', 1);

// Security
app.use(helmet({ crossOriginResourcePolicy: { policy: 'cross-origin' } }));
app.use(
  cors({
    origin: (origin, cb) => {
      if (!origin || env.corsOrigins.includes(origin)) return cb(null, true);
      return cb(new Error('Not allowed by CORS'));
    },
    credentials: true,
  })
);
app.use(express.json({ limit: '2mb' }));
app.use(express.urlencoded({ extended: true }));
app.use(globalLimiter);

// Static uploads (images) — served read-only
app.use('/uploads', express.static(uploadDir, { maxAge: '7d', dotfiles: 'deny' }));

// Health
app.get('/', (req, res) =>
  res.json({ success: true, message: 'EventoBhai API running', env: env.nodeEnv, time: new Date().toISOString() })
);
app.get('/health', (req, res) => res.json({ success: true, status: 'ok' }));

// Routes
app.use('/api/v1/auth', require('./routes/auth.routes'));
app.use('/api/v1/catalog', require('./routes/catalog.routes'));
app.use('/api/v1/customer', require('./routes/customer.routes'));
app.use('/api/v1/vendor', require('./routes/vendor.routes'));
app.use('/api/v1/admin', require('./routes/admin.routes'));
app.use('/api/v1/website', require('./routes/website.routes'));
app.use('/api/v1/payment', require('./routes/payment.routes'));

app.use(notFound);
app.use(errorHandler);

module.exports = app;
