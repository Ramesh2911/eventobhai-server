# EventoBhai — API Server

Node.js + Express + MySQL REST API for the EventoBhai platform.

## Stack

- Express 4, `mysql2` pool, Zod validation, JWT (access + refresh)
- Helmet, CORS allow-list, express-rate-limit
- Mock SMS/email adapters (swap for Twilio/SendGrid later)

## Setup

```bash
npm install
cp .env.example .env    # fill DB_PASSWORD, JWT_SECRET, JWT_REFRESH_SECRET
# create DB
mysql -u root -p -e "CREATE DATABASE eventobhai CHARACTER SET utf8mb4;"
mysql -u root -p eventobhai < src/db/schema.sql
node src/db/seed.js
npm run dev             # http://localhost:5000
```

### Environment (`.env`)

| Key | Purpose |
| --- | --- |
| `PORT` | default 5000 |
| `DB_HOST/DB_USER/DB_PASSWORD/DB_NAME` | MySQL connection |
| `JWT_SECRET` / `JWT_REFRESH_SECRET` | token signing |
| `CORS_ORIGINS` | comma allow-list (website + admin) |
| `OTP_RATE_LIMIT` | OTP send limit |

## Scripts

| Command | Description |
| --- | --- |
| `npm run dev` | nodemon dev server |
| `npm start` | production node |
| `node src/db/seed.js` | seed demo data (idempotent-ish) |

## API surface (v1 prefix: `/api/v1`)

| Area | Routes |
| --- | --- |
| Auth | `POST /auth/send-otp`, `/auth/verify-otp`, `/auth/login`, `/auth/refresh`, `/auth/logout`, `GET /auth/me` |
| Catalog | `GET /catalog/categories`, `/categories/:slug`, `/products`, `/products/:slug`, `/featured`, `/brands`, `/units` |
| Customer | `/customer/addresses`, `/customer/orders`, cancel/replace/rate, notifications, complaints, referral |
| Vendor | `/vendor/me`, register, products CRUD, orders accept/reject/pack, earnings, settlements, coupons |
| Admin | `/admin/dashboard`, orders, customers, vendors, products, categories, CMS pages/menus, coupons, campaigns, finance, reports, settings, templates, subadmins |
| Website | `GET /website/menus`, `/pages`, `/pages/:slug`, `/settings`, `/seo/:type/:slug` |
| Payment | `POST /payment/create`, `/payment/verify`, `/payment/webhook` (mock) |

All responses: `{ success, message, data }` (paginated: `{ items, total, page, pages }`).

## Roles

`customer` · `vendor` · `admin` · `subadmin` — enforced by `middleware/role.js`.

## Security notes

- OTP: 3 attempts, rate-limited; passwords bcrypt-hashed
- All SQL parameterized
- PII masked in admin lists (`utils/mask.js`)
- Never commit `.env`

## Seed logins

Admin `9999999999 / Admin@123` · Customer `9000000001 / Cust@123` · Vendor `9000000002 / Vend@123`
