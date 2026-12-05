-- Variation (Shopee model_id) support. Only ADDS columns, so existing data is kept.
-- Existing notes get no model IDs = they keep applying to ALL variations of their items.
-- Run with: npx wrangler d1 migrations apply notes-redeem-db --remote

-- Notes: optional specific variations, stored like ",12345678901:123,12345678901:456," (item:model).
-- An item with no entries here means "every variation of that item".
ALTER TABLE notes ADD COLUMN model_ids    TEXT NOT NULL DEFAULT '';
-- Variation names for the admin page, e.g. {"12345678901:123":"Questions only"}
ALTER TABLE notes ADD COLUMN model_labels TEXT NOT NULL DEFAULT '{}';

-- Orders: which variation of each item was bought, stored like ",12345678901:123,"
ALTER TABLE orders ADD COLUMN models TEXT NOT NULL DEFAULT '';
