-- Stock movements table: append-only ledger of all stock changes
CREATE TABLE IF NOT EXISTS stock_movements (
  id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  product_id TEXT NOT NULL,
  product_name TEXT NOT NULL,
  before_integer NOT NULL DEFAULT 0,
  delta_integer NOT NULL,         -- positive=add, negative=remove
  after_integer NOT NULL DEFAULT 0,
  reason TEXT NOT NULL,           -- 'Sale'|'Refund'|'Adjustment'|'Product created'|...
  reference TEXT,                 -- receipt_no or 'Manual' or...
  username TEXT NOT NULL,         -- who made the change
  created_at BIGINT NOT NULL DEFAULT (EXTRACT(EPOCH FROM NOW()) * 1000)
);

ALTER TABLE stock_movements ENABLE ROW LEVEL SECURITY;

-- Read-based (non-anonymous users)
CREATE POLICY "Stock movements are readable" ON stock_movements
  FOR SELECT USING (auth.role() != 'anonymous');

-- App can insert
CREATE POLICY "App can insert stock movements" ON stock_movements
  FOR INSERT WITH CHECK (true);