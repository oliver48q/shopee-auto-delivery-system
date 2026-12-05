-- Per-product settings for the account stock table. Only ADDS a table, so existing data is kept.
-- Run with: npx wrangler d1 migrations apply notes-redeem-db --remote
CREATE TABLE IF NOT EXISTS account_items (
  item_id    TEXT PRIMARY KEY,               -- Shopee Item ID
  remark     TEXT NOT NULL DEFAULT '',       -- your own note, shown on the admin page only
  hidden     INTEGER NOT NULL DEFAULT 0,     -- 1 = deleted from the stock table (delivered accounts are kept)
  updated_at TEXT
);
