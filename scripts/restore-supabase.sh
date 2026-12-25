#!/usr/bin/env bash
# Restore a Supabase backup produced by scripts/backup-supabase.sh.
# WARNING: destructive — --clean drops and recreates objects in the target.
# Usage: CONFIRM_RESTORE=yes DATABASE_URL="postgres://..." bash scripts/restore-supabase.sh backups/file.dump
# Requires: pg_restore + psql (postgresql-client).
set -euo pipefail

FILE="${1:-}"
if [ -z "$FILE" ] || [ ! -f "$FILE" ]; then
  echo "Usage: CONFIRM_RESTORE=yes DATABASE_URL=... bash scripts/restore-supabase.sh <backup.dump|backup.sql>" >&2
  exit 1
fi
if [ -z "${DATABASE_URL:-}" ]; then
  echo "ERROR: Set DATABASE_URL to the target Postgres connection string." >&2
  exit 1
fi
if [ "${CONFIRM_RESTORE:-}" != "yes" ]; then
  echo "This will OVERWRITE the target database with: $FILE"
  read -r -p "Type 'yes' to continue: " answer
  if [ "$answer" != "yes" ]; then
    echo "Restore cancelled."
    exit 1
  fi
fi

echo "==> Restoring $FILE into target database"
case "$FILE" in
  *.sql)
    psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f "$FILE"
    ;;
  *)
    if ! command -v pg_restore >/dev/null 2>&1; then
      echo "ERROR: pg_restore not installed (apt-get install postgresql-client)." >&2
      exit 1
    fi
    pg_restore --clean --if-exists --no-owner --no-privileges --dbname="$DATABASE_URL" "$FILE"
    ;;
esac
echo "Restore complete. Re-run supabase/20261225_15_security_hardening.sql if policies were not part of the backup."
