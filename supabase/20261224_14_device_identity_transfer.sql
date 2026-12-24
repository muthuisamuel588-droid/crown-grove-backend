-- Account ↔ device tracking and approval-time device identity transfer.
-- installations.username records the last account carried by a device;
-- pos_device_users tracks every username seen on each device (a shared phone
-- can carry several staff accounts). pos_profiles.device_id records which
-- device created/claimed a pending join account so Admin approval knows the
-- destination device for the old device's binding + activation transfer.
ALTER TABLE public.installations ADD COLUMN IF NOT EXISTS username TEXT;
ALTER TABLE public.installations ADD COLUMN IF NOT EXISTS transferred_from TEXT;
ALTER TABLE public.installations ADD COLUMN IF NOT EXISTS transferred_to TEXT;
ALTER TABLE public.pos_profiles ADD COLUMN IF NOT EXISTS device_id TEXT;

CREATE TABLE IF NOT EXISTS public.pos_device_users (
  device_id TEXT NOT NULL,
  username TEXT NOT NULL,
  shop_code TEXT,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (device_id, username)
);
CREATE INDEX IF NOT EXISTS pos_device_users_username_idx ON public.pos_device_users(username);

-- Backend accesses this table with its database connection; do not expose it
-- to the app's publishable REST key.
ALTER TABLE public.pos_device_users ENABLE ROW LEVEL SECURITY;
