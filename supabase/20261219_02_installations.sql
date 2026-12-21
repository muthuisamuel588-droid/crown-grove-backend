-- Installations table: trial and activation state per device
CREATE TABLE IF NOT EXISTS installations (
  id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  device_id TEXT NOT NULL UNIQUE,
  installation_id TEXT NOT NULL,
  trial_start BIGINT NOT NULL,
  trial_end BIGINT NOT NULL,
  activated_until BIGINT DEFAULT 0,
  mode TEXT NOT NULL DEFAULT 'trial',
  status TEXT NOT NULL DEFAULT '7-day trial active',
  days_remaining INTEGER NOT NULL DEFAULT 7,
  hours_remaining INTEGER NOT NULL DEFAULT 168,
  last_seen_at BIGINT NOT NULL DEFAULT (EXTRACT(EPOCH FROM NOW()) * 1000),
  created_at TIMESTAMP DEFAULT NOW(),
  updated_at TIMESTAMP DEFAULT NOW()
);

ALTER TABLE installations ENABLE ROW LEVEL SECURITY;

-- Users can read their own installation (set via app.middleware device_id)
CREATE POLICY "Users can read own installation" ON installations
  FOR SELECT USING (device_id = current_setting('app.device_id'));

-- Service role (admin) has full access
CREATE POLICY "Admins manage installations" ON installations
  FOR ALL USING (auth.role() = 'service_role');