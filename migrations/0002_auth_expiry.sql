-- When the Shopee shop authorization ends (from push code 12, open_api_authorization_expiry).
-- Cleared when you click "Connect Shopee shop" again.
-- Run with: npx wrangler d1 migrations apply notes-redeem-db --remote
ALTER TABLE shopee_auth ADD COLUMN auth_expire_at INTEGER; -- ms, NULL = no warning
