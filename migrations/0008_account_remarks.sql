-- Stock database: your own remark on each account (e.g. supplier, batch, "2FA on"). Only ADDS a column, so existing data is kept.
-- Run with: npx wrangler d1 migrations apply notes-redeem-db --remote
ALTER TABLE account_stock ADD COLUMN remark TEXT NOT NULL DEFAULT '';
