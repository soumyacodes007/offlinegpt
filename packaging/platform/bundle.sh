#!/usr/bin/env bash
# Builds the one-click install bundle on a machine WITH internet access.
# Carry the output folder (USB disk, internal file share) to the server inside
# the customer's network and run its install.sh there. Nothing in the bundle
# downloads anything when it is installed or run.
#
#   packaging/platform/bundle.sh [--model inkling-2-mini|qwen2.5-7b|none] [--out DIR] [--skip-build]
#
# Needs: bash, Docker (with buildx) and about 60 GB free for Inkling 2 Mini.
# Output:
#   images/*.tar        every image the platform runs (docker save)
#   models/<name>/      the model weights, and model.env (how vLLM serves them)
#   docker-compose.yml, docker-compose.psu.yml, Caddyfile, .env.example,
#   backup.sh, restore.sh, install.sh, offlinegpt.sh
#   VERSION, SHA256SUMS
set -euo pipefail

model="inkling-2-mini"
out=""
skip_build=0
while [ $# -gt 0 ]; do
  case "$1" in
    --model) model="$2"; shift 2 ;;
    --out) out="$2"; shift 2 ;;
    --skip-build) skip_build=1; shift ;;
    -h|--help) sed -n '2,16p' "$0"; exit 0 ;;
    *) echo "Unknown option: $1 (see --help)" >&2; exit 2 ;;
  esac
done

here="$(cd "$(dirname "$0")" && pwd)"
root="$(cd "$here/../.." && pwd)"
version="$(git -C "$root" describe --tags --always --dirty 2>/dev/null || date -u +%Y%m%d)"
out="${out:-$PWD/offlinegpt-platform-$version}"

# Every model the bundle knows: weights repo, vLLM image, and how vLLM serves it.
case "$model" in
  inkling-2-mini)
    repo="thinkingmachines/Inkling-2-Mini"; dir="Inkling-2-Mini"; display="Inkling 2 Mini"
    # Inkling 2 Mini needs vLLM >= 0.35, which is only on the nightly image so far.
    vllm_image="vllm/vllm-openai:nightly"; parser="inkling"; extra="--reasoning-parser inkling"
    context=65536; min_gpu_gb=32 ;;
  qwen2.5-7b)
    repo="Qwen/Qwen2.5-7B-Instruct"; dir="Qwen2.5-7B-Instruct"; display="Qwen 2.5 7B"
    vllm_image="vllm/vllm-openai:v0.11.0"; parser="hermes"; extra=""
    context=16384; min_gpu_gb=24 ;;
  none)
    repo=""; dir=""; vllm_image="vllm/vllm-openai:v0.11.0" ;;
  *) echo "Unknown model: $model (inkling-2-mini, qwen2.5-7b or none)" >&2; exit 2 ;;
esac

caddy_image="caddy:2.10-alpine"
postgres_image="pgvector/pgvector:0.8.1-pg17"
built=(
  "offlinegpt-platform-control:local packaging/platform/Dockerfile.control"
  "offlinegpt-platform-model-gateway:local packaging/platform/Dockerfile.model-gateway"
  "offlinegpt-workspace:local packaging/docker/Dockerfile.workspace-airgapped"
)

echo "Bundle $version, model: $model -> $out"
mkdir -p "$out/images" "$out/models"

if [ "$skip_build" = 0 ]; then
  for entry in "${built[@]}"; do
    tag="${entry%% *}"; dockerfile="${entry#* }"
    build_args=()
    [ "$tag" = "offlinegpt-workspace:local" ] && build_args=(--build-arg WEB_REQUIRE_SIGNIN=0)
    docker build -f "$root/$dockerfile" -t "$tag" ${build_args[@]+"${build_args[@]}"} "$root"
  done
fi
for image in "$postgres_image" "$caddy_image" "$vllm_image"; do
  docker pull "$image"
done

# A moving tag (the vLLM nightly) gets a fixed local name, so the server runs exactly the
# image that was bundled; VERSION records which upstream image that was.
vllm_digest="$(docker image inspect --format '{{index .RepoDigests 0}}' "$vllm_image")"
caddy_digest="$(docker image inspect --format '{{index .RepoDigests 0}}' "$caddy_image")"
bundled_vllm="offlinegpt-vllm:$version"
docker tag "$vllm_image" "$bundled_vllm"

save() {
  local image="$1" file
  file="$out/images/$(echo "$image" | tr '/:@' '___').tar"
  echo "Saving $image"
  docker save -o "$file" "$image"
}
for entry in "${built[@]}"; do save "${entry%% *}"; done
save "$postgres_image"
save "$caddy_image"
save "$bundled_vllm"

if [ -n "$repo" ]; then
  if [ -f "$out/models/$dir/config.json" ]; then
    echo "Weights for $repo are already in the bundle"
  else
    echo "Downloading $repo (set HF_TOKEN for gated models)"
    docker run --rm -e HF_TOKEN="${HF_TOKEN:-}" -v "$out/models:/models" python:3.12-slim \
      sh -c "pip install -q 'huggingface_hub[hf_transfer]' && HF_HUB_ENABLE_HF_TRANSFER=1 hf download '$repo' --local-dir '/models/$dir'"
  fi
  cat > "$out/models/model.env" <<EOF
MODEL_DIR=$dir
MODEL_ALIAS=main
MODEL_DISPLAY_NAME=$display
MODEL_CONTEXT_LENGTH=$context
MODEL_TOOL_PARSER=$parser
VLLM_EXTRA_ARGS=$extra
VLLM_IMAGE=$bundled_vllm
MIN_GPU_GB=$min_gpu_gb
EOF
fi

cp "$here/docker-compose.yml" "$here/docker-compose.psu.yml" "$here/Caddyfile" "$here/.env.example" \
   "$here/backup.sh" "$here/restore.sh" "$here/install.sh" "$here/offlinegpt.sh" "$out/"
chmod +x "$out"/*.sh
cat > "$out/VERSION" <<EOF
version=$version
built=$(date -u +%Y-%m-%dT%H:%M:%SZ)
model=$model
vllm_image=$bundled_vllm ($vllm_digest)
caddy_image=$caddy_digest
EOF

echo "Writing checksums"
(cd "$out" && find . -type f ! -name SHA256SUMS -print0 | sort -z | xargs -0 sha256sum > SHA256SUMS)
du -sh "$out"
echo
echo "Done. Copy $out to the server and run:  sudo ./install.sh"
