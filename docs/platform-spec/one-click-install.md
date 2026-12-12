# One-click install for a server without internet

The Workspace edition (sign-in, console, knowledge base, the model and one
workspace per employee) installs on one Linux GPU server with one command. A
machine with internet makes a bundle; the server inside the customer's network
installs from it and never downloads anything.

## 1. Make the bundle (a machine with internet)

```bash
packaging/platform/bundle.sh --model inkling-2-mini      # or qwen2.5-7b, or none
```

It builds the platform's images, pulls Postgres (with pgvector), Caddy and the
vLLM image the model needs, downloads the model's weights, and writes everything
to `offlinegpt-platform-<version>/` with a `SHA256SUMS` file. Inkling 2 Mini
needs about 60 GB.

| `--model` | Weights | vLLM | GPU memory |
|---|---|---|---|
| `inkling-2-mini` (default) | `thinkingmachines/Inkling-2-Mini`, about 20 GB | nightly (needs vLLM 0.35+), `inkling` tool and reasoning parsers, 64K context | 32 GB or more (L40S, A100, H100, H200) |
| `qwen2.5-7b` | `Qwen/Qwen2.5-7B-Instruct` | 0.11.0, `hermes` tool parser, 16K context | 24 GB or more |
| `none` | none: the platform without a model | | none |

The vLLM nightly image is a moving tag. The bundle saves it under a fixed local
name (`offlinegpt-vllm:<version>`) and records the upstream digest in `VERSION`,
so every server runs the exact image that was bundled and tested.

## 2. Install (the server)

Copy the folder to the server, then:

```bash
sudo ./install.sh
```

It asks for two things: the name or IP address employees will open, and the
first administrator's email. Pass them as `--host` and `--owner-email` with
`--yes` to run it unattended. It then:

1. **Checks the server.** It must be Linux x86_64 with Docker and Docker
   Compose v2. It needs a working NVIDIA driver and the NVIDIA Container Toolkit,
   enough GPU memory for the model, and enough disk. Ports 443 and 8793 must be
   free, and the bundle's checksums must match. `--check` stops here and changes
   nothing.
2. **Writes the settings** to `/opt/offlinegpt/.env` (readable by root only).
   It generates the setup code, the key that encrypts stored credentials and the
   database password.
3. **Loads the images** from the bundle and copies the model weights.
4. **Starts the stack.** Control listens on the server itself only. Caddy serves
   HTTPS on 443 (console and sign-in) and 8793 (workspaces), using the
   organization's certificate (`--cert` and `--key`) or its own internal
   certificate authority. In the second case the root certificate is saved as
   `/opt/offlinegpt/offlinegpt-root-ca.crt` for IT to give to employees' browsers.
5. **Waits** until the control service is healthy and the model has loaded on
   the GPU. The first start can take 10 minutes or more.
6. **Prints** the address, the administrator's email and the setup code. It also
   keeps them in `/opt/offlinegpt/INSTALL-SUMMARY.txt` (root only).

Then open the address, choose **First-time setup**, and continue as in
`platform/README.md` (SCIM, single sign-on, knowledge, access rules).

## Upgrades

Run `install.sh` from a newer bundle. It keeps `.env`, the data and the
certificates, backs up the database first, loads the new images, and takes the
model's serving settings from the new bundle. The services restart on the new
images and the database migrates on start.

## Day to day

`/opt/offlinegpt/offlinegpt.sh status | logs [service] | stop | start | restart | backup | restore <file>`.
Backups run on their own every `BACKUP_HOURS` into `/opt/offlinegpt/backups`
(see [backup.md](backup.md)). Copy that folder off the server.

## What it doesn't do

- **Install Docker, the NVIDIA driver or the Container Toolkit.** These come from
  the customer's own offline package mirror. The checks name what's missing.
- **Open the firewall.** Allow 443 and 8793 from the employees' network.
- **Run the embeddings server** for meaning-based search. Set `EMBEDDINGS_URL`
  in `.env` if one exists; keyword search works without it.
