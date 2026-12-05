-- Database tables. Run once (see README step 4).

-- Orders you imported from Shopee Seller Centre
CREATE TABLE IF NOT EXISTS orders (
  order_id          TEXT PRIMARY KEY,
  status            TEXT NOT NULL DEFAULT '',
  product_name      TEXT NOT NULL DEFAULT '',
  redeem_count      INTEGER NOT NULL DEFAULT 0,
  first_redeemed_at TEXT,
  imported_at       TEXT NOT NULL DEFAULT (datetime('now'))
);

-- Your notes files. "keyword" links a note to a Shopee product:
-- if the product name contains the keyword, the buyer gets this note.
CREATE TABLE IF NOT EXISTS notes (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  title      TEXT NOT NULL,
  keyword    TEXT NOT NULL,
  file_key   TEXT NOT NULL,
  file_name  TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- Short-lived download links given to buyers after redeeming
CREATE TABLE IF NOT EXISTS download_tokens (
  token      TEXT PRIMARY KEY,
  order_id   TEXT NOT NULL,
  note_id    INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_tokens_expiry ON download_tokens(expires_at);
