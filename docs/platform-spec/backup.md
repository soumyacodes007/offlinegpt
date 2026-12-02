# Platform spec: backup and restore

## What is backed up

The `backup` service (in `packaging/platform/docker-compose.yml`) writes to
`BACKUP_DIR` on the Docker host:

- **The database**, every `BACKUP_HOURS` hours (default 24), as a `pg_dump`
  custom-format file named `offlinegpt-<UTC time>.dump`. The newest
  `BACKUP_KEEP` (default 14) are kept. A dump is written under a temporary name
  and renamed when complete, so a half-written file is never mistaken for a
  backup.
- **Employees' files**: a copy of every workspace checkpoint
  (`backups/workspaces/*.tgz`). Checkpoints the platform prunes are pruned from
  the copy too.

A failed backup is logged and retried after 10 minutes.

Not included: `.env` (it holds `SECRETS_KEY`, which encrypts stored connection
credentials) and the model weights. Keep `.env` in your secrets store; a
backup restored with a different `SECRETS_KEY` loses its stored connections.

`BACKUP_DIR` holds personal data. Put it on encrypted storage and copy it off
the host.

## Restoring

`./restore.sh <file>.dump`, run on the Docker host from `packaging/platform`:

1. asks the operator to type `RESTORE`;
2. stops `control` and `model-gateway`;
3. empties the database and loads the backup, **in one transaction**: if
   anything fails, the database is left as it was. Emptying first means tables
   added by a later upgrade don't survive and clash with migrations;
4. starts both services again, which apply any newer migrations.

Employees' files are restored per person: copy the `.tgz` files back into the
`offlinegpt-checkpoints` volume, then use **Restore** for that person in the
console.

## Verified

A backup → damage the data (delete a row, add a table, add a migration row)
→ restore cycle on `pgvector/pgvector:0.8.1-pg17` returns the original rows,
migration history and indexes (including the HNSW vector index), and the added
table is gone. Retention keeps exactly `BACKUP_KEEP` dumps.
