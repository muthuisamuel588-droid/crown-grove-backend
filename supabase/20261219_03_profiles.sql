-- Profiles table: administrator and cashier accounts with permissions
CREATE TABLE IF NOT EXISTS profiles (
  id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  username TEXT NOT NULL UNIQUE,
  display_name TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT 'cashier',
  active BOOLEAN NOT NULL DEFAULT TRUE,
  permissions JSONB NOT NULL DEFAULT '{"sell": true, "addProducts": false, "reports": false, "share": false, "settings": false, "refunds": false}',
  last_login_at BIGINT,
  created_at TIMESTAMP DEFAULT NOW(),
  updated_at TIMESTAMP DEFAULT NOW()
);

ALTER TABLE profiles ENABLE ROW LEVEL SECURITY;

-- Users can read their own profile (set via app.middleware username)
CREATE POLICY "Users can read own profile" ON profiles
  FOR SELECT USING (username = current_setting('app.username'));

-- Service role (admin) has full access
CREATE POLICY "Admins manage profiles" ON profiles
  FOR ALL USING (auth.role() = 'service_role');

-- App can insert profiles on behalf of admin
CREATE POLICY "App can insert profiles" ON profiles
  FOR INSERT WITH CHECK (true);