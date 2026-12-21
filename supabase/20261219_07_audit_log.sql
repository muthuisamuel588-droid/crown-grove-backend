-- Audit log table: immutable log of all significant events
CREATE TABLE IF NOT EXISTS audit_log (
  id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  created_at BIGINT NOT NULL DEFAULT (EXTRACT(EPOCH FROM NOW()) * 1000),
  username TEXT NOT NULL,
  action TEXT NOT NULL,              -- e.g. 'Sale completed', 'License activated', 'Password changed'
  details TEXT                       -- free-form description
);

ALTER TABLE audit_log ENABLE ROW LEVEL SECURITY;

-- Read-based
CREATE POLICY "Audit log is readable" ON audit_log
  FOR SELECT USING (auth.role() != 'anonymous');

-- App can insert via API or trigger
CREATE POLICY "App can insert audit log" ON audit_log
  FOR INSERT WITH CHECK (true);