#!/bin/sh
# Docker entrypoint for the fs-enrs backend container.
#
# Runs database migrations (idempotent) before starting the application.
# This resolves the bootstrap deadlock: the backend's validateSchema() call
# would exit(1) on a fresh database; running migrate.js here ensures tables
# exist before server.js is ever executed.
#
# Migration behaviour:
#   Fresh database  — applies schema.sql then all numbered migration files.
#   Existing database — skips already-applied migrations; applies only new ones.
#
# If migrate.js exits non-zero (SQL error, connection failure) this script
# also exits non-zero and the container does NOT start. Docker's restart
# policy will retry the whole sequence — correct behaviour for a transient
# DB connection failure at startup.
set -e

echo "[entrypoint] Running database migrations ..."
if ! node src/db/migrate.js; then
  echo "[entrypoint] =================================================================="
  echo "[entrypoint] DATABASE UPDATE FAILED. The ENRS backend did not start."
  echo "[entrypoint] Updates that finished before the failing one stay applied."
  echo "[entrypoint] In the Docker release a backup taken just before this start is in"
  echo "[entrypoint]   deploy/backups/postgres/auto/<date>-${DB_NAME:-fs_enrs}.dump"
  echo "[entrypoint] (unless PRESTART_BACKUP=off). If the reason above is not a temporary"
  echo "[entrypoint] connection problem: stop the platform, go back to the previous release"
  echo "[entrypoint] (UPGRADE-EXISTING-SERVER.md 'Go back') and send this log to support."
  echo "[entrypoint] Restore steps: deploy/BACKUP_GUIDE.md."
  echo "[entrypoint] =================================================================="
  exit 1
fi

echo "[entrypoint] Running initial admin bootstrap ..."
node src/db/seed-initial-admin.js

echo "[entrypoint] Bootstrap complete. Starting server ..."
exec "$@"
