-- Account sales. Only ADDS a table and columns, so existing data is kept.
-- Run with: npx wrangler d1 migrations apply notes-redeem-db --remote

-- One row per account you can sell. Passwords are AES-GCM encrypted (secret ACCOUNTS_ENC_KEY).
CREATE TABLE IF NOT EXISTS account_stock (
  id                 INTEGER PRIMARY KEY AUTOINCREMENT,
  item_id            TEXT NOT NULL,                     -- Shopee Item ID
  model_id           TEXT,                              -- variation; NULL = any variation of the item
  model_label        TEXT NOT NULL DEFAULT '',          -- variation name for the admin page
  email              TEXT NOT NULL,
  password_encrypted TEXT NOT NULL,
  status             TEXT NOT NULL DEFAULT 'available', -- available, delivered, problem
  order_sn           TEXT,                              -- order it was given to
  order_line         TEXT,                              -- "item:model" line of that order
  delivered_at       TEXT,
  created_at         TEXT NOT NULL DEFAULT (datetime('now'))
);
-- The same login can't be added twice for one item
CREATE UNIQUE INDEX IF NOT EXISTS idx_account_item_email ON account_stock(item_id, lower(email));
CREATE INDEX IF NOT EXISTS idx_account_pick ON account_stock(status, item_id, model_id);
CREATE INDEX IF NOT EXISTS idx_account_order ON account_stock(order_sn, order_line);

-- How many of each "item:model" the buyer bought, e.g. {"66666666666:0":2}
ALTER TABLE orders ADD COLUMN line_qty  TEXT NOT NULL DEFAULT '{}';
-- How many PDFs the order received (for the order log)
ALTER TABLE orders ADD COLUMN pdf_count INTEGER NOT NULL DEFAULT 0;
