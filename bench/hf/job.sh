#!/usr/bin/env bash
# One lab lane on a Hugging Face Jobs GPU, inside vLLM's image (the same one the Modal lanes use).
# bench/hf/launch.py checks the repo out at /src and starts:  bash /src/bench/hf/job.sh <lane> <run-id> [--dry]
# Results are written to /results/<run-id>/<lane>/ (as on Modal) and copied every few minutes, and at the
# end, to the private bucket mounted at /bucket, so a job that times out still leaves what it measured.
set -euo pipefail

lane="$1"
run_id="$2"
dry="${3:-}"
src=/src
lab_dir="$src/bench/modal"

export DEBIAN_FRONTEND=noninteractive HF_HUB_ENABLE_HF_TRANSFER=1 VLLM_SERVER_DEV_MODE=1 PYTHONUNBUFFERED=1

echo "== setup for lane $lane"
apt-get update -qq
apt-get install -y -qq curl unzip ca-certificates gnupg >/dev/null
# The image ships only `python3`; the lanes and their tools call `python`.
ln -sf "$(command -v python3)" /usr/local/bin/python
curl -LsSf https://astral.sh/uv/install.sh | env UV_INSTALL_DIR=/usr/local/bin UV_NO_MODIFY_PATH=1 sh >/dev/null
install_py() { uv pip install --system --break-system-packages --python "$(command -v python3)" -q "$@"; }
install_bun() {
  curl -fsSL https://bun.sh/install | bash >/dev/null
  ln -sf /root/.bun/bin/bun /usr/local/bin/bun
}
config_value() { (cd "$lab_dir" && python3 -c "import config; print(config.$1)"); }

# Pinned to what the Modal dry run resolved: left free, uv picked aiperf 0.5.0, whose Pillow has no Python 3.14 build.
install_py "huggingface_hub[hf_transfer]" "datasets==5.2.0" "aiperf==0.15.0" "httpx==0.29.0" numpy
# AIPerf builds trace prompts in a process pool, and its workers die in HF Jobs containers (BrokenProcessPool,
# with forkserver or fork alike). It already decodes small batches in-process; make it do that always.
decode_py="$(python3 -c 'import aiperf.dataset.generator.parallel_decode as m; print(m.__file__)')"
grep -q "if len(token_sequences) < 10:" "$decode_py"
sed -i 's/if len(token_sequences) < 10:/if True:  # lab: in-process decode (see bench\/hf\/job.sh)/' "$decode_py"
mkdir -p /lab
case "$lane" in
  b) install_py "lmcache==0.5.8" ;;
  c) install_py "lm-eval[api,ifeval]" ;;
  d)
    install_bun
    cp -r "$src/platform/apps/gpu-manager" /lab/gpu-manager
    rm -rf /lab/gpu-manager/node_modules /lab/gpu-manager/test
    (cd /lab/gpu-manager && bun install --production)
    # #18 / #19: Aider's polyglot exercises at a pinned commit, graded with pytest.
    git clone -q "$(config_value POLYGLOT_REPO)" /lab/polyglot
    git -C /lab/polyglot checkout -q "$(config_value POLYGLOT_COMMIT)"
    install_py pytest
    ;;
  e) install_py vllm-router ;;
  g)
    # The deployment's Postgres major version with pgvector, and the OCR the control service ships.
    install -d /usr/share/postgresql-common/pgdg
    curl -fsSL -o /usr/share/postgresql-common/pgdg/apt.postgresql.org.asc https://www.postgresql.org/media/keys/ACCC4CF8.asc
    echo "deb [signed-by=/usr/share/postgresql-common/pgdg/apt.postgresql.org.asc] https://apt.postgresql.org/pub/repos/apt $(. /etc/os-release && echo "$VERSION_CODENAME")-pgdg main" \
      > /etc/apt/sources.list.d/pgdg.list
    apt-get update -qq
    apt-get install -y -qq postgresql-17 postgresql-17-pgvector poppler-utils tesseract-ocr tesseract-ocr-eng tesseract-ocr-hin >/dev/null
    install_bun
    install_py sentence-transformers rapidfuzz pillow ezdxf matplotlib
    # Lane G runs the platform's own knowledge search (control service + db/policy/access packages).
    cp -r "$src/platform" /lab/platform
    rm -rf /lab/platform/apps/console /lab/platform/apps/model-gateway /lab/platform/apps/gpu-manager
    find /lab/platform -name node_modules -prune -exec rm -rf {} +
    echo '{"name":"lab-platform","private":true,"workspaces":["packages/*","apps/control"]}' > /lab/platform/package.json
    (cd /lab/platform && bun install --production)
    ;;
  a | f) ;;
  *) echo "lane $lane does not run on HF Jobs (lane h needs no GPU: run it on Modal or locally)" >&2; exit 2 ;;
esac

if [ "${LAB_SETUP_ONLY:-}" = 1 ]; then
  (cd "$lab_dir" && python3 -c "import aiperf, datasets, httpx; from lab import runner; import importlib; importlib.import_module(runner.MODULES['$lane'])")
  echo "== setup for lane $lane OK"
  exit 0
fi

mkdir -p /results /bucket/results
# Re-running some parts of a lane (LAB_PARTS): start from what the lane already saved, which the parts may read.
if [ -n "${LAB_PARTS:-}" ] && [ -d "/bucket/results/$run_id/$lane" ]; then
  mkdir -p "/results/$run_id"
  cp -r "/bucket/results/$run_id/$lane" "/results/$run_id/"
fi
save() { cp -r /results/. /bucket/results/ 2>/dev/null || true; }
(while sleep 300; do save; done) &
saver=$!

echo "== lane $lane, run $run_id ${dry} ${LAB_PARTS:+parts $LAB_PARTS}"
status=0
(cd "$lab_dir" && python3 - "$lane" "$run_id" "$dry" <<'PY') || status=$?
import json
import sys

from lab import runner

lane, run_id, dry = sys.argv[1], sys.argv[2], sys.argv[3] == "--dry"
runner.write_manifest(run_id, dry, [lane], {lane: "hf-jobs"}, file=f"manifest-{lane}.json")
outcome = runner.run_lane(lane, run_id, dry)
print(json.dumps(outcome))
PY
kill "$saver" 2>/dev/null || true
save
echo "== lane $lane finished with status $status"
exit "$status"
