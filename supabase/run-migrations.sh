#!/bin/bash
# Run Supabase migrations in order
set -euo pipefail

PROJECT_DIR="/storage/emulated/0/My_project/crown-grove-backend"
SUPABASE_DIR="$PROJECT_DIR/supabase"
PSQL="psql"

# If running against a local Supabase instance, the connection string is:
# postgres://postgres:postgres@localhost:54322/postgres
# If using Supabase cloud, replace the connection string accordingly.

CONNECTION_STRING="postgres://postgres:postgres@localhost:54322/postgres"

echo "=== Crown & Grove POS — Supabase Migration Runner ==="
echo ""

# Verify psql is available
if ! command -v $PSQL &>/dev/null; then
  echo "ERROR: psql is not installed or not in PATH."
  echo "Install: brew install postgresql (macOS) or apt-get install postgresql (Ubuntu)"
  exit 1
fi

# Verify connection
if ! $PSQL -c "SELECT 1" "$CONNECTION_STRING" &>/dev/null; then
  echo "ERROR: Cannot connect to PostgreSQL at $CONNECTION_STRING"
  echo "Start Supabase local: supabase start"
  exit 1
fi

echo "Connected to PostgreSQL successfully."
echo ""

# Define migration files in order
MIGRATIONS=(
  "20261219_01_extensions.sql"
  "20261219_02_installations.sql"
  "20261219_03_profiles.sql"
  "20261219_04_categories.sql"
  "20261219_05_sales.sql"
  "20261219_06_stock_movements.sql"
  "20261219_07_audit_log.sql"
  "20261219_08_view_current_state.sql"
)

for migration in "${MIGRATIONS[@]}"; do
  FILE="$SUPABASE_DIR/$migration"
  if [ ! -f "$FILE" ]; then
    echo "WARNING: Migration file not found: $FILE — skipping."
    continue
  fi

  echo "Running migration: $migration"
  if $PSQL -f "$FILE" "$CONNECTION_STRING"; then
    echo "  ✅ SUCCESS"
  else
    echo "  ❌ FAILED — aborting."
    exit 1
  fi
  echo ""
done

echo "=== All migrations completed successfully ==="
echo ""
echo "Next steps:"
echo "1. Enable the Sync feature flag in the app (Settings → Sync)."
echo "2. Run the app and navigate to Settings → Sync to trigger initial sync."
echo "3. Verify the app downloads state from Supabase and replaces localStorage."
echo "4. Begin incremental sync as users make sales, adjust stock, etc."
echo ""
echo "Supabase project URLs:"
echo "  Console:   https://supabase.io"
echo "  API:       https://<ref>.supabase.co/rest/v1/"
echo "  anon key:  available in Supabase Console → Settings → API"
echo "  service_role: available in Supabase Console → Settings → API (keep secret!)"