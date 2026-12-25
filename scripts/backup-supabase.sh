#!/usr/bin/env bash
# Dump the Supabase Postgres database (schema + data) to a timestamped file.
# Usage: DATABASE_URL="postgres://..." bash scripts/backup-supabase.sh [output-dir]
# Requires: pg_dump (postgresql-client).
set -euo pipefail

if [ -z "${DATABASE_URL:-}" ]; then
  echo "ERROR: Set DATABASE_URL to the Supabase Postgres connection string." >&2
  exit 1
fi
if ! command -v pg_dump >/dev/null 2>&1; then
  echo "ERROR: pg_dump not installed (apt-get install postgresql-client)." >&2
  exit 1
fi

OUT_DIR="${1:-backups}"
mkdir -p "$OUT_DIR"
STAMP="$(date -u +%Y%m%d-%H%M%S)"
FILE="$OUT_DIR/crown-grove-supabase-$STAMP.dump"

echo "==> Backing up Supabase database to $FILE"
pg_dump "$DATABASE_URL" --no-owner --no-privileges --format=custom --file="$FILE"
if command -v sha256sum >/dev/null 2>&1; then
  sha256sum "$FILE" > "$FILE.sha256"
fi
# Keep the last 14 days of local backups.
find "$OUT_DIR" -maxdepth 1 -name 'crown-grove-supabase-*' -mtime +14 -delete 2>/dev/null || true
ls -lh "$FILE"
echo "Backup complete."
