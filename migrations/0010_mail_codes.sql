-- Microsoft security codes sent to your recovery Gmail (pushed by the Google Apps Script in tools/)
CREATE TABLE IF NOT EXISTS mail_codes (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  msg_id      TEXT NOT NULL UNIQUE,          -- Gmail message id (the same email is never stored twice)
  gmail       TEXT NOT NULL DEFAULT '',      -- which Gmail received it
  masked      TEXT NOT NULL,                 -- account as Microsoft hides it, e.g. "da**5@outlook.com"
  code        TEXT NOT NULL,
  received_at INTEGER NOT NULL,              -- ms, when Gmail received it
  seen_order  TEXT,                          -- first order whose buyer was shown this code
  seen_at     TEXT
);
CREATE INDEX IF NOT EXISTS idx_mail_codes_time ON mail_codes (received_at);
