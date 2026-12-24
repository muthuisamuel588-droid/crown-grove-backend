-- Explicit release marker for Device ID ↔ Shop Code binding.
-- installations.shop_code is authoritative. binding_released distinguishes a
-- device that was explicitly released by Owner/System (shop_code NULL,
-- binding_released TRUE) from a legacy row that was never bound yet
-- (shop_code NULL, binding_released FALSE), so upgrades keep their local lock.
ALTER TABLE public.installations ADD COLUMN IF NOT EXISTS binding_released BOOLEAN NOT NULL DEFAULT FALSE;
