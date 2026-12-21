-- Categories table: exact 302 business categories with 5 starter products each
CREATE TABLE IF NOT EXISTS categories (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL,
  category TEXT NOT NULL,
  benefit TEXT,
  samples JSONB NOT NULL DEFAULT '[]',
  created_at TIMESTAMP DEFAULT NOW()
);

ALTER TABLE categories ENABLE ROW LEVEL SECURITY;

-- Read-only for all authenticated users (categories are public data)
CREATE POLICY "Categories are readable" ON categories
  FOR SELECT USING (true);

-- Admin only
CREATE POLICY "Admin manages categories" ON categories
  FOR ALL USING (auth.role() = 'service_role');