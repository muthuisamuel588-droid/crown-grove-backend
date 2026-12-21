-- Fix: the Phase 7 server stores the derived shop code on installations so the
-- owner dashboard can group devices by shop. The original Phase 2 table has no
-- such column, which made every Mode A registration fail with "column does not exist".
ALTER TABLE installations ADD COLUMN IF NOT EXISTS shop_code TEXT;

CREATE INDEX IF NOT EXISTS installations_shop_code_idx ON installations (shop_code);
