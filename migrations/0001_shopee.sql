-- Shopee Open Platform connection (live order check, push, auto chat, auto ship).
-- Only ADDS columns/tables, so existing orders and notes are kept.
-- Run with: npx wrangler d1 migrations apply notes-redeem-db --remote

-- Notes: which Shopee Item IDs give this note, stored like ",12345678901,10987654321,"
ALTER TABLE notes ADD COLUMN item_ids TEXT NOT NULL DEFAULT '';

-- Orders: extra info for orders that come from Shopee directly
ALTER TABLE orders ADD COLUMN source        TEXT NOT NULL DEFAULT 'import'; -- 'import' (export file) or 'shopee'
ALTER TABLE orders ADD COLUMN item_ids      TEXT NOT NULL DEFAULT '';       -- ",123,456," items in the order
ALTER TABLE orders ADD COLUMN buyer_user_id INTEGER;
ALTER TABLE orders ADD COLUMN ship_by_date  INTEGER;                        -- unix seconds, from Shopee
ALTER TABLE orders ADD COLUMN chat_status   TEXT NOT NULL DEFAULT '';       -- '', sending, sent, failed
ALTER TABLE orders ADD COLUMN ship_status   TEXT NOT NULL DEFAULT '';       -- '', shipping, shipped, manual, needs_tracking, not_notes, skipped, failed
ALTER TABLE orders ADD COLUMN shipped_at    TEXT;
ALTER TABLE orders ADD COLUMN last_error    TEXT NOT NULL DEFAULT '';
ALTER TABLE orders ADD COLUMN updated_at    TEXT;

CREATE INDEX IF NOT EXISTS idx_orders_ship ON orders(ship_status, ship_by_date);

-- Shopee shop login tokens (never shown in full anywhere)
CREATE TABLE IF NOT EXISTS shopee_auth (
  shop_id            INTEGER PRIMARY KEY,
  access_token       TEXT NOT NULL,
  refresh_token      TEXT NOT NULL,
  expires_at         INTEGER NOT NULL, -- ms
  refresh_expires_at INTEGER NOT NULL, -- ms
  updated_at         TEXT NOT NULL DEFAULT (datetime('now'))
);

-- One-time random values for the "Connect Shopee shop" link (stops fake callbacks)
CREATE TABLE IF NOT EXISTS shopee_auth_state (
  state      TEXT PRIMARY KEY,
  expires_at INTEGER NOT NULL -- ms
);
