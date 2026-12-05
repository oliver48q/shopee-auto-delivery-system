-- OTP numbers: more codes on the same number ("Get a new code"). Only ADDS columns, so existing data is kept.
-- Run with: npx wrangler d1 migrations apply notes-redeem-db --remote

-- ms when the buyer asked for another code on this number; NULL = not waiting for one
ALTER TABLE otp_rentals ADD COLUMN retry_since INTEGER;
-- Earlier codes of this number, oldest first, e.g. "483921,559102," (code = the latest one)
ALTER TABLE otp_rentals ADD COLUMN old_codes TEXT NOT NULL DEFAULT '';
