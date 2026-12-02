# Platform spec: workspace rules

Admins (the `access` permission) set what every member's assistant may do
inside their workspace. The workspace server enforces it with the same
controls a Den organization sets for desktops.

## Settings

- Run commands: allowed, or not at all.
- Commands that are never allowed (patterns with `*`).
- Optionally, the only sites the browser may open (origins without a path);
  setting this turns off web fetch and web search.
- Block browser uploads.

Nothing is restricted until an admin saves rules.

## Team rules

Admins can give a team extra rules on top of the organization's
(`PUT /v1/settings/workspace-policy/teams/:teamId`, `DELETE` to remove them,
`GET /v1/settings/workspace-policy/teams` to list them). A member gets the
organization's rules combined with those of every team they belong to, and the
strictest of each setting wins:

- commands are off if any of them turns commands off;
- blocked command patterns add up;
- if more than one sets allowed sites, only sites on every list are allowed;
- uploads are blocked if any of them blocks uploads.

Changing a team's rules re-delivers rules only to that team's running
workspaces. When someone joins or leaves a team (in the console or by SCIM),
their running workspace gets their new rules at once. Deleting a team removes
its rules. Every change is audited (`workspace.team_policy_changed`,
`workspace.team_policy_removed`).

## Delivery and trust

- Saving pushes the rules to every running workspace at once; any that don't
  answer get them when they next start. Every workspace start delivers the
  current rules.
- The workspace server accepts rules only over its host-token API, which only
  the platform holds. It stores that the host set them and enforces them
  without a Den sign-in.
- On a desktop, a Den-verified policy always wins: it replaces host rules, and
  the host can't remove it.
- Every change is audited with the new rules.

## Container isolation

Every workspace container, whatever the rules above say:

- runs as an unprivileged user with every kernel capability dropped and
  `no-new-privileges`;
- is limited in memory, CPUs and number of processes (`WORKSPACE_MEMORY_MB`,
  `WORKSPACE_CPUS`, `WORKSPACE_PIDS`; defaults 4096, 2, 1024);
- can run under a sandboxing runtime such as gVisor (`WORKSPACE_RUNTIME=runsc`,
  installed on the Docker host);
- reaches only the internal network: the model gateway and the control service.

Backup and restore jobs run without a network, as root with only the
file-ownership capabilities (`CHOWN`, `DAC_OVERRIDE`, `FOWNER`, `FSETID`), and
at most 64 processes.

The workspace image includes the tools an agent needs to work on files offline:
ripgrep, jq, Python 3 with pandas, openpyxl, python-docx and pypdf, poppler, Tesseract
OCR (English and Hindi), headless LibreOffice and Devanagari fonts. It runs the
OpenCode v2 engine, pinned by SHA-256; every platform-driven workspace feature
(rules, providers and MCP set over the host-token API) is tested on it.
