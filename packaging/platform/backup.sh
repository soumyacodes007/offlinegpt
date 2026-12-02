#!/bin/sh
# Backs up the platform on a schedule, inside the `backup` service:
#   - the database, as a pg_dump custom-format file, every BACKUP_HOURS hours,
#     keeping the newest BACKUP_KEEP;
#   - a copy of the workspace checkpoints (employees' files), mirrored.
# Everything lands in /backups (BACKUP_DIR on the host). Copy that directory
# off this host, onto encrypted storage: it holds personal data.
#
#   sh backup.sh          run forever on the schedule
#   sh backup.sh once     take one backup now and exit
set -eu

hours="${BACKUP_HOURS:-24}"
keep="${BACKUP_KEEP:-14}"

backup_once() {
  stamp="$(date -u +%Y%m%dT%H%M%SZ)"
  target="/backups/offlinegpt-$stamp.dump"
  # Write under a temporary name so a half-written dump is never mistaken for a good one.
  pg_dump --format=custom --file="$target.partial"
  mv "$target.partial" "$target"
  ls -1t /backups/offlinegpt-*.dump | tail -n +"$((keep + 1))" | while read -r old; do rm -f "$old"; done

  if [ -d /checkpoints ]; then
    mkdir -p /backups/workspaces
    for file in /checkpoints/*.tgz; do
      [ -e "$file" ] || continue
      name="${file##*/}"
      # A checkpoint never changes once written, so one copy is enough.
      [ -e "/backups/workspaces/$name" ] && continue
      cp "$file" "/backups/workspaces/$name.partial"
      mv "/backups/workspaces/$name.partial" "/backups/workspaces/$name"
    done
    # Checkpoints the platform pruned are pruned here too.
    for file in /backups/workspaces/*.tgz; do
      [ -e "$file" ] || continue
      [ -e "/checkpoints/${file##*/}" ] || rm -f "$file"
    done
  fi
  echo "{\"level\":\"info\",\"service\":\"backup\",\"message\":\"backup written\",\"file\":\"${target##*/}\"}"
}

if [ "${1:-}" = "once" ]; then
  backup_once
  exit 0
fi

while true; do
  if ! backup_once; then
    echo "{\"level\":\"error\",\"service\":\"backup\",\"message\":\"backup failed; retrying in 10 minutes\"}" >&2
    sleep 600
    continue
  fi
  sleep "$((hours * 3600))"
done
