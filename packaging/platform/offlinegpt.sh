#!/usr/bin/env bash
# Day-to-day commands for a one-click install. Run as root from the install folder:
#
#   ./offlinegpt.sh status          what is running, and its health
#   ./offlinegpt.sh logs [service]  follow the logs (control, vllm, proxy, model-gateway, postgres, backup)
#   ./offlinegpt.sh stop | start | restart
#   ./offlinegpt.sh backup          back up the database now (also runs on its own every BACKUP_HOURS)
#   ./offlinegpt.sh restore FILE    restore the database from a backup in backups/
set -euo pipefail

dir="$(cd "$(dirname "$0")" && pwd)"
compose=(docker compose --project-directory "$dir" -f "$dir/docker-compose.yml" -f "$dir/docker-compose.psu.yml" --env-file "$dir/.env")
services=(postgres control model-gateway backup proxy)
grep -q '^MODEL_DIR=none$' "$dir/.env" || services+=(vllm)

case "${1:-status}" in
  status) "${compose[@]}" ps ;;
  logs) "${compose[@]}" logs -f --tail 200 ${2:+"$2"} ;;
  stop) "${compose[@]}" stop ;;
  start) "${compose[@]}" up -d --no-build --pull never "${services[@]}" ;;
  restart) "${compose[@]}" restart ;;
  backup) "${compose[@]}" run --rm backup once && ls -lt "$dir/backups" | head -5 ;;
  restore)
    [ -n "${2:-}" ] || { echo "Usage: $0 restore backups/<file>.dump" >&2; exit 2; }
    # restore.sh stops the services that use the database; the proxy keeps running.
    (cd "$dir" && ./restore.sh "$2") ;;
  *) sed -n '2,9p' "$0"; exit 2 ;;
esac
