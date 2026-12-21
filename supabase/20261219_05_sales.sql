-- Sales table: every completed or refunded transaction
CREATE TABLE IF NOT EXISTS sales (
  id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  receipt_no TEXT NOT NULL,
  date BIGINT NOT NULL,
  date_label TEXT,
  category_id INTEGER NOT NULL REFERENCES categories(id),
  category_name TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'completed',
  cashier TEXT NOT NULL,
  items JSONB NOT NULL DEFAULT '[]',
  subtotal INTEGER NOT NULL DEFAULT 0,   -- cents * 100
  vat INTEGER NOT NULL DEFAULT 0,       -- cents * 100
  total INTEGER NOT NULL DEFAULT 0,     -- cents * 100
  payment TEXT NOT NULL DEFAULT 'Cash', -- 'Cash'|'M-Pesa'|'Card'|'Credit'
  cash_received INTEGER NOT NULL DEFAULT 0,
  change INTEGER NOT NULL DEFAULT 0,    -- cents * 100
  customer_phone TEXT DEFAULT '',       -- E.164: "254712345678"
  created_at TIMESTAMP DEFAULT NOW()
);

ALTER TABLE sales ENABLE ROW LEVEL SECURITY;

-- Users can read sales based on permissions / cashier association
CREATE POLICY "Users can read sales" ON sales
  FOR SELECT USING (
    auth.role() = 'service_role' OR
    (cashier = current_setting('app.username') AND auth.role() != 'anonymous')
  );

-- Admins have full control
CREATE POLICY "Admins manage sales" ON sales
  FOR ALL USING (auth.role() = 'service_role');