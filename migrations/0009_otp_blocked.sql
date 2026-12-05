-- Orders the seller blocked from the OTP page (no numbers, no codes)
CREATE TABLE IF NOT EXISTS otp_blocked (
  order_sn   TEXT PRIMARY KEY,
  note       TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
