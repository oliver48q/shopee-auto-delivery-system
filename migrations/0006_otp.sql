-- OTP numbers from HeroSMS. Only ADDS tables, so existing data is kept.
-- Run with: npx wrangler d1 migrations apply notes-redeem-db --remote

-- Which Shopee item (and optionally which variation) gets a HeroSMS number, and for which service + country
CREATE TABLE IF NOT EXISTS otp_products (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  item_id      TEXT NOT NULL,                  -- Shopee Item ID
  model_id     TEXT NOT NULL DEFAULT '',       -- variation; '' = all variations of the item
  model_label  TEXT NOT NULL DEFAULT '',       -- variation name for the admin page
  service      TEXT NOT NULL,                  -- HeroSMS service code, e.g. "tg"
  service_name TEXT NOT NULL DEFAULT '',
  country      INTEGER NOT NULL,               -- HeroSMS country number
  country_name TEXT NOT NULL DEFAULT '',
  max_price    REAL,                           -- NULL = any price
  label        TEXT NOT NULL DEFAULT '',       -- name the buyer sees (empty = service name)
  created_at   TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_otp_product ON otp_products(item_id, model_id);

-- Every number rented for a buyer. unit = "item:model#n" (one per quantity bought)
CREATE TABLE IF NOT EXISTS otp_rentals (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  order_sn      TEXT NOT NULL,
  unit          TEXT NOT NULL,
  product_id    INTEGER,
  service       TEXT NOT NULL,
  country       INTEGER NOT NULL,
  status        TEXT NOT NULL,                 -- renting, waiting, received, cancelled, expired, failed
  activation_id TEXT,                          -- HeroSMS activation ID
  phone         TEXT,
  code          TEXT,
  cost          REAL,
  error         TEXT NOT NULL DEFAULT '',
  expires_at    INTEGER,                       -- ms
  checked_at    INTEGER,                       -- ms, last status check with HeroSMS
  received_at   TEXT,
  created_at    TEXT NOT NULL DEFAULT (datetime('now'))
);
-- Only one number at a time per unit (a double-click can't rent and pay twice)
CREATE UNIQUE INDEX IF NOT EXISTS idx_otp_active ON otp_rentals(order_sn, unit) WHERE status IN ('renting', 'waiting', 'received');
CREATE INDEX IF NOT EXISTS idx_otp_order ON otp_rentals(order_sn);

-- The buyer's OTP page: a token after the Order ID + security check passed (so polling needs no new check)
CREATE TABLE IF NOT EXISTS otp_access (
  token      TEXT PRIMARY KEY,
  order_sn   TEXT NOT NULL,
  expires_at INTEGER NOT NULL                  -- ms
);
