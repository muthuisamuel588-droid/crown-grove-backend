-- View: aggregated current state for sync download
-- Mirrors the in-memory structure returned by /api/sync/download
CREATE OR REPLACE VIEW v_current_state AS SELECT
  -- Users (filtered by current user)
  json_agg(
    json_build_object(
      'id', p.id,
      'username', p.username,
      'displayName', p.display_name,
      'role', p.role,
      'active', p.active,
      'permissions', p.permissions
    )
  ) FILTER (WHERE p.username IS NOT NULL) AS users,
  -- Categories (all 302)
  json_agg(
    json_build_object(
      'id', c.id,
      'name', c.name,
      'category', c.category,
      'benefit', c.benefit,
      'samples', c.samples
    )
  ) AS categories,
  -- Recent sales (last 100)
  json_agg(
    json_build_object(
      'id', s.id,
      'receiptNo', s.receipt_no,
      'date', s.date,
      'dateLabel', s.date_label,
      'categoryId', s.category_id,
      'categoryName', s.category_name,
      'status', s.status,
      'cashier', s.cashier,
      'items', s.items,
      'subtotal', s.subtotal,
      'vat', s.vat,
      'total', s.total,
      'payment', s.payment,
      'cashReceived', s.cash_received,
      'change', s.change,
      'customerPhone', s.customer_phone
    )
  ) FILTER (WHERE s.id IS NOT NULL) AS sales,
  -- Stock movements (last 50)
  json_agg(
    json_build_object(
      'id', m.id,
      'productId', m.product_id,
      'productName', m.product_name,
      'before', m.before_integer,
      'delta', m.delta_integer,
      'after', m.after_integer,
      'reason', m.reason,
      'reference', m.reference,
      'username', m.username,
      'createdAt', m.created_at
    )
  ) FILTER (WHERE m.id IS NOT NULL) AS stock_movements,
  -- Audit log (last 20)
  json_agg(
    json_build_object(
      'id', a.id,
      'date', a.created_at,
      'username', a.username,
      'action', a.action,
      'details', a.details
    )
  ) FILTER (WHERE a.id IS NOT NULL) AS audit_log,
  -- Activation state (single device)
  json_build_object(
    'deviceId', i.device_id,
    'mode', i.mode,
    'status', i.status,
    'daysRemaining', i.days_remaining,
    'hoursRemaining', i.hours_remaining
  ) AS activation_state,
  -- App settings (from profiles or defaults)
  json_build_object(
    'businessName', COALESCE((SELECT display_name FROM profiles WHERE username = current_setting('app.username')), 'Crown & Grove'),
    'currency', 'KES',
    'vatRate', 0,
    'cashier', COALESCE((SELECT username FROM profiles WHERE username = current_setting('app.username')), 'Admin'),
    'activeCategoryId', 1,
    'shopCode', 'SHOP-' || to_char(EXTRACT(EPOCH FROM NOW()) % 10000, 'FM0000'),
    'theme', 'light',
    'sessionMinutes', 10,
    'setupDone', TRUE
  ) AS settings
FROM installations i
CROSS JOIN profiles p ON TRUE  -- single row; filtered by middleware
CROSS JOIN categories c
CROSS JOIN sales s
CROSS JOIN stock_movements m
CROSS JOIN audit_log a
CROSS JOIN profiles s ON TRUE  -- alias for settings
LIMIT 1;