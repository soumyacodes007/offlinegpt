#!/bin/sh
# Restores the platform's database from a backup made by backup.sh. Run it on
# the Docker host, from this directory:
#
#   ./restore.sh backups/offlinegpt-20261201T020000Z.dump
#
# It stops the services that use the database, replaces the database's contents
# with the backup, and starts them again. Employees' files come back separately:
# copy backups/workspaces/*.tgz into the `offlinegpt-checkpoints` volume, then
# use Restore on each person in the console.
#
# The backup must come from the same deployment, or one with the same
# SECRETS_KEY: stored connection credentials are encrypted with it.
set -eu

dump="${1:-}"
if [ -z "$dump" ] || [ ! -f "$dump" ]; then
  echo "Usage: ./restore.sh <path to a .dump file in BACKUP_DIR>" >&2
  exit 2
fi
case "$dump" in
  *.dump) ;;
  *) echo "Not a backup file: $dump" >&2; exit 2 ;;
esac

compose="docker compose -f docker-compose.yml --env-file .env"
name="$(basename "$dump")"

echo "Restoring $name. Every change since that backup will be lost."
printf "Type RESTORE to continue: "
read -r answer
[ "$answer" = "RESTORE" ] || { echo "Cancelled."; exit 1; }

$compose stop control model-gateway
# Empty the database first, so tables added after the backup (by an upgrade's
# migrations) don't survive and clash when the services migrate again. The
# emptying and the restore run as one transaction: if anything fails, nothing changes.
$compose run --rm --no-deps -v "$(cd "$(dirname "$dump")" && pwd)/$name:/restore/$name:ro" --entrypoint sh backup -c '
  set -eu
  { echo "DROP SCHEMA IF EXISTS drizzle CASCADE; DROP SCHEMA public CASCADE; CREATE SCHEMA public;"
    pg_restore --no-owner --file=- "$0"; } | psql -v ON_ERROR_STOP=1 --single-transaction --quiet' "/restore/$name"
$compose start model-gateway control
echo "Restored $name."
