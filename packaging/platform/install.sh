#!/usr/bin/env bash
# One-click install of the OfflineGPT Workspace edition on a server without internet.
# Run it from the bundle folder made by bundle.sh:
#
#   sudo ./install.sh                                   # asks for the two answers it needs
#   sudo ./install.sh --host ai.example.gov.in --owner-email it-admin@example.gov.in --yes
#
# Options:
#   --host NAME          the name or IP address employees open (default: this server's IP)
#   --owner-email EMAIL  the first administrator, who finishes setup in the browser
#   --cert FILE --key FILE   your organization's TLS certificate and key (default: an
#                        internal certificate authority; its root goes to employees' browsers)
#   --dir DIR            where to install (default /opt/offlinegpt)
#   --no-model           start everything except the model server (no GPU needed)
#   --check              only check this server, change nothing
#   --yes                don't ask; fail if an answer is missing
#
# Running it again with a newer bundle upgrades in place: settings, data and
# certificates are kept, and the database is backed up first.
set -euo pipefail

bundle="$(cd "$(dirname "$0")" && pwd)"
dir=/opt/offlinegpt
host=""
owner_email=""
cert=""
key=""
no_model=0
check_only=0
assume_yes=0
while [ $# -gt 0 ]; do
  case "$1" in
    --host) host="$2"; shift 2 ;;
    --owner-email) owner_email="$2"; shift 2 ;;
    --cert) cert="$2"; shift 2 ;;
    --key) key="$2"; shift 2 ;;
    --dir) dir="$2"; shift 2 ;;
    --no-model) no_model=1; shift ;;
    --check) check_only=1; shift ;;
    --yes) assume_yes=1; shift ;;
    -h|--help) sed -n '2,20p' "$0"; exit 0 ;;
    *) echo "Unknown option: $1 (see --help)" >&2; exit 2 ;;
  esac
done

bold() { printf '\033[1m%s\033[0m\n' "$*"; }
ok() { printf '  \033[32mok\033[0m    %s\n' "$*"; }
warn() { printf '  \033[33mwarn\033[0m  %s\n' "$*"; }
fail() { printf '  \033[31mfail\033[0m  %s\n' "$*"; failures=$((failures + 1)); }
die() { printf '\n\033[31m%s\033[0m\n' "$*" >&2; exit 1; }
ask() {
  local prompt="$1" default="${2:-}" answer
  [ "$assume_yes" = 1 ] && { [ -n "$default" ] && { echo "$default"; return; }; die "Missing an answer for: $prompt (pass it as an option)"; }
  read -r -p "$prompt${default:+ [$default]}: " answer </dev/tty
  echo "${answer:-$default}"
}
random() { head -c 64 /dev/urandom | od -An -tx1 | tr -d ' \n' | head -c "$1"; }

[ "$(id -u)" = 0 ] || die "Run it as root: sudo $0 $*"
[ -f "$bundle/docker-compose.yml" ] || die "Run install.sh from the bundle folder made by bundle.sh."

model_env="$bundle/models/model.env"
[ -f "$model_env" ] || no_model=1
min_gpu_gb=0
if [ "$no_model" = 0 ]; then
  min_gpu_gb="$(sed -n 's/^MIN_GPU_GB=//p' "$model_env")"
fi

# ---------- 1. Check the server ----------
bold "Checking this server"
failures=0
[ "$(uname -s)" = Linux ] && ok "Linux ($(uname -r))" || fail "Linux is required"
[ "$(uname -m)" = x86_64 ] && ok "x86_64" || fail "An x86_64 server is required (found $(uname -m))"
if command -v docker >/dev/null && docker info >/dev/null 2>&1; then
  ok "Docker $(docker version --format '{{.Server.Version}}')"
  compose_version="$(docker compose version --short 2>/dev/null || true)"
  if [ -n "$compose_version" ]; then ok "Docker Compose $compose_version"; else fail "Docker Compose v2 is required (the docker-compose-plugin package)"; fi
else
  fail "Docker is not installed or not running (install Docker Engine from your offline package mirror)"
fi
if [ "$no_model" = 0 ]; then
  if command -v nvidia-smi >/dev/null && nvidia-smi >/dev/null 2>&1; then
    gpu_mb="$(nvidia-smi --query-gpu=memory.total --format=csv,noheader,nounits | sort -n | tail -1)"
    gpu_count="$(nvidia-smi -L | wc -l)"
    ok "$gpu_count NVIDIA GPU(s), largest $((gpu_mb / 1024)) GB ($(nvidia-smi --query-gpu=name --format=csv,noheader | head -1))"
    [ "$((gpu_mb / 1024))" -ge "$min_gpu_gb" ] || warn "The model wants ${min_gpu_gb} GB of GPU memory or more; it may not start"
  else
    fail "No working NVIDIA driver (nvidia-smi). Install the driver, or use --no-model"
  fi
  if docker info --format '{{json .Runtimes}}' 2>/dev/null | grep -q nvidia || [ -e /etc/cdi/nvidia.yaml ] || [ -e /var/run/cdi/nvidia.yaml ]; then
    ok "NVIDIA Container Toolkit"
  else
    fail "The NVIDIA Container Toolkit is missing (Docker can't give containers the GPU)"
  fi
fi
docker_root="$(docker info --format '{{.DockerRootDir}}' 2>/dev/null || echo /var/lib/docker)"
need_gb=$(( $(du -sk "$bundle" | cut -f1) / 1024 / 1024 + 10 ))
for path in "$docker_root" "$(dirname "$dir")"; do
  free_gb=$(( $(df -Pk "$path" | awk 'NR==2 {print $4}') / 1024 / 1024 ))
  [ "$free_gb" -ge "$need_gb" ] && ok "$free_gb GB free on $path" || fail "$path has $free_gb GB free; about $need_gb GB is needed"
done
if [ ! -f "$dir/.env" ]; then
  for port in 443 8793; do
    if command -v ss >/dev/null && ss -ltnH "( sport = :$port )" | grep -q .; then fail "Port $port is already in use"; else ok "Port $port is free"; fi
  done
fi
echo "  ..    checking the bundle's checksums"
(cd "$bundle" && sha256sum --quiet -c SHA256SUMS) && ok "Bundle is complete and unchanged" || fail "The bundle is damaged or incomplete: copy it again"
[ "$failures" = 0 ] || die "$failures check(s) failed. Fix them and run install.sh again."
[ "$check_only" = 1 ] && { echo; bold "This server is ready."; exit 0; }

# ---------- 2. Settings ----------
mkdir -p "$dir" "$dir/certs" "$dir/backups"
chmod 700 "$dir"
upgrade=0
if [ -f "$dir/.env" ]; then
  upgrade=1
  bold "Upgrading the install in $dir (settings kept)"
else
  bold "Settings"
  default_host="$(hostname -I 2>/dev/null | awk '{print $1}')"
  [ -n "$host" ] || host="$(ask "Name or IP address employees will open" "$default_host")"
  [ -n "$owner_email" ] || owner_email="$(ask "Email of the first administrator")"
  case "$owner_email" in *@*.*) ;; *) die "Not an email address: $owner_email" ;; esac
fi

compose=(docker compose --project-directory "$dir" -f "$dir/docker-compose.yml" -f "$dir/docker-compose.psu.yml" --env-file "$dir/.env")
if [ "$upgrade" = 1 ]; then
  echo "  Backing up the database first"
  "${compose[@]}" run --rm backup once >/dev/null && ok "Database backed up to $dir/backups" || warn "The backup before upgrading failed; continuing"
fi

cp "$bundle"/{docker-compose.yml,docker-compose.psu.yml,Caddyfile,.env.example,backup.sh,restore.sh,offlinegpt.sh,VERSION} "$dir/"
chmod +x "$dir"/*.sh
if [ "$no_model" = 0 ]; then
  echo "  Copying the model weights to $dir/models"
  mkdir -p "$dir/models"
  cp -a "$bundle/models/." "$dir/models/"
fi

if [ "$upgrade" = 0 ]; then
  if [ -n "$cert" ] || [ -n "$key" ]; then
    [ -f "$cert" ] && [ -f "$key" ] || die "--cert and --key must both name existing files"
    cp "$cert" "$dir/certs/server.crt"
    cp "$key" "$dir/certs/server.key"
    chmod 600 "$dir/certs/server.key"
    tls="/certs/server.crt /certs/server.key"
  else
    tls="internal"
  fi
  # Start from the documented example, then fill in what this server needs.
  cp "$dir/.env.example" "$dir/.env"
  chmod 600 "$dir/.env"
  set_env() {
    if grep -q "^$1=" "$dir/.env"; then sed -i "s|^$1=.*|$1=$2|" "$dir/.env"; else echo "$1=$2" >> "$dir/.env"; fi
  }
  set_env PUBLIC_URL "https://$host"
  set_env WORKSPACE_PUBLIC_URL "https://$host:8793"
  set_env OFFLINEGPT_HOST "$host"
  set_env TLS "$tls"
  # Control listens on this host only; the proxy serves 443 and 8793 to the network.
  set_env CONTROL_BIND 127.0.0.1
  set_env CONTROL_PORT 8790
  set_env WORKSPACE_PORT 18793
  set_env OWNER_EMAIL "$owner_email"
  set_env SETUP_CODE "$(random 24)"
  set_env SECRETS_KEY "$(random 64)"
  set_env POSTGRES_PASSWORD "$(random 40)"
  set_env BACKUP_DIR "$dir/backups"
  set_env MODELS_PATH "$dir/models"
fi
if [ "$no_model" = 0 ]; then
  # The bundle decides how its model is served, on install and on upgrade.
  while IFS='=' read -r name value; do
    [ -n "$name" ] && [ "$name" != MIN_GPU_GB ] || continue
    if grep -q "^$name=" "$dir/.env"; then sed -i "s|^$name=.*|$name=$value|" "$dir/.env"; else echo "$name=$value" >> "$dir/.env"; fi
  done < "$model_env"
elif ! grep -q '^MODEL_DIR=.\+' "$dir/.env"; then
  sed -i "s|^MODEL_DIR=.*|MODEL_DIR=none|" "$dir/.env"
fi
cp "$bundle/VERSION" "$dir/VERSION"
ok "Settings in $dir/.env (readable by root only)"

# ---------- 3. Images ----------
bold "Loading images (a few minutes)"
for image in "$bundle"/images/*.tar; do
  docker load -i "$image" | sed 's/^/  /'
done

# ---------- 4. Start ----------
bold "Starting OfflineGPT"
systemctl enable docker >/dev/null 2>&1 || true
services=(postgres control model-gateway backup proxy)
[ "$no_model" = 0 ] && services+=(vllm)
"${compose[@]}" up -d --no-build --pull never --remove-orphans "${services[@]}"

wait_for() {
  local label="$1" seconds="$2"; shift 2
  local waited=0
  printf '  ..    %s' "$label"
  until "$@" >/dev/null 2>&1; do
    sleep 5; waited=$((waited + 5)); printf '.'
    [ "$waited" -lt "$seconds" ] || { echo; return 1; }
  done
  echo; ok "$label"
}
control_healthy() { [ "$(docker inspect --format '{{.State.Health.Status}}' "$("${compose[@]}" ps -q control)")" = healthy ]; }
wait_for "control service is up" 300 control_healthy || die "The control service didn't start. See: ${compose[*]} logs control"
if [ "$no_model" = 0 ]; then
  model_ready() { "${compose[@]}" exec -T vllm python3 -c "import urllib.request; urllib.request.urlopen('http://127.0.0.1:8000/health', timeout=5)"; }
  wait_for "model loaded on the GPU (first start can take 10 minutes or more)" 2400 model_ready \
    || warn "The model is still loading or failed. Watch it with: $dir/offlinegpt.sh logs vllm"
fi

if grep -q '^TLS=internal$' "$dir/.env"; then
  "${compose[@]}" exec -T proxy cat /data/caddy/pki/authorities/local/root.crt > "$dir/offlinegpt-root-ca.crt" 2>/dev/null || true
fi

# ---------- 5. Done ----------
url="$(sed -n 's/^PUBLIC_URL=//p' "$dir/.env")"
summary="$dir/INSTALL-SUMMARY.txt"
{
  echo "OfflineGPT $(sed -n 's/^version=//p' "$dir/VERSION") installed in $dir on $(date -u +%Y-%m-%dT%H:%M:%SZ)"
  echo
  echo "Open:               $url"
  echo "First-time setup:   choose \"First-time setup\" and enter"
  echo "  email             $(sed -n 's/^OWNER_EMAIL=//p' "$dir/.env")"
  echo "  setup code        $(sed -n 's/^SETUP_CODE=//p' "$dir/.env")"
  if [ -s "$dir/offlinegpt-root-ca.crt" ]; then
    echo
    echo "HTTPS uses this server's own certificate authority. Give employees' browsers"
    echo "this root certificate (for example by group policy): $dir/offlinegpt-root-ca.crt"
  fi
  echo
  echo "Next: People -> connect your identity provider (SCIM, SSO); Knowledge -> add documents."
  echo "Manage it with $dir/offlinegpt.sh (status, logs, stop, start, backup)."
  echo "Keep $dir/.env safe: it holds the keys that encrypt stored credentials."
} > "$summary"
chmod 600 "$summary"
echo
cat "$summary"
