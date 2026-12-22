-- Device management columns for system owner controls
ALTER TABLE installations ADD COLUMN IF NOT EXISTS hidden BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE installations ADD COLUMN IF NOT EXISTS storage_bytes BIGINT NOT NULL DEFAULT 0;
ALTER TABLE installations ADD COLUMN IF NOT EXISTS storage_limit_bytes BIGINT NOT NULL DEFAULT 0;

-- Feedback table (if not created by server auto-create)
CREATE TABLE IF NOT EXISTS pos_feedback (
  id TEXT PRIMARY KEY,
  device_id TEXT,
  shop_code TEXT,
  business_name TEXT,
  username TEXT,
  phone TEXT,
  type TEXT,
  message TEXT,
  created_at TIMESTAMPTZ DEFAULT NOW()
);
