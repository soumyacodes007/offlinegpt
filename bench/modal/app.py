"""OfflineGPT inference lab on Modal (plan: docs/self-hosted-inference-lab.md).

    modal run bench/modal/app.py::download                 # weights -> volume (CPU, nearly free)
    modal run bench/modal/app.py --dry                     # every lane on cheap GPUs, small models and data
    modal run bench/modal/app.py --lanes a,b               # the real thing, some lanes
    modal run bench/modal/app.py                           # the real thing, all lanes in parallel

Results land on the `lab-results` volume under /<run-id>/; fetch them with
`modal volume get lab-results <run-id> ./lab-results` and draw charts with charts/make_charts.py.
"""

from __future__ import annotations

import importlib
import json
import os
import time
from pathlib import Path

import modal

from config import DATASETS, DRY_GPU, LAB_PIP, LANE_GPU, LANE_MINUTES, POLYGLOT_COMMIT, POLYGLOT_REPO, VLLM_IMAGE

HERE = Path(__file__).parent
PLATFORM = HERE.parent.parent / "platform"
GPU_MANAGER = PLATFORM / "apps" / "gpu-manager"

app = modal.App("offlinegpt-inference-lab")

hf_cache = modal.Volume.from_name("lab-hf-cache", create_if_missing=True)
vllm_cache = modal.Volume.from_name("lab-vllm-cache", create_if_missing=True)
results_volume = modal.Volume.from_name("lab-results", create_if_missing=True)
traces_volume = modal.Volume.from_name("lab-traces", create_if_missing=True)
VOLUMES = {"/root/.cache/huggingface": hf_cache, "/root/.cache/vllm": vllm_cache, "/results": results_volume, "/traces": traces_volume}

# Gated models (Prompt Guard 2) need a Hugging Face token: `modal secret create huggingface HF_TOKEN=...`
# then run with LAB_HF_SECRET=1.
# Decided the same way on the laptop (LAB_HF_SECRET=1) and in the container (the secret's HF_TOKEN is present),
# or Modal refuses to start the function: it must see the same dependencies on both sides.
_HF_SECRET = os.environ.get("LAB_HF_SECRET") == "1" if modal.is_local() else "HF_TOKEN" in os.environ
SECRETS = [modal.Secret.from_name("huggingface")] if _HF_SECRET else []

# vLLM's own image (CUDA, torch and vLLM built together); Inkling 2 Mini needs its nightly build.
_base = (
    modal.Image.from_registry(VLLM_IMAGE)
    .entrypoint([])
    .apt_install("curl", "unzip", "git", "ca-certificates", "gnupg")
    # The image ships only `python3`; Modal's install steps and the lanes call `python`.
    .run_commands("ln -sf \"$(command -v python3)\" /usr/local/bin/python")
    .uv_pip_install("huggingface_hub[hf_transfer]", "datasets", "aiperf", "httpx", "numpy")
    .env({"HF_HUB_ENABLE_HF_TRANSFER": "1", "VLLM_SERVER_DEV_MODE": "1"})
)


def _with_source(image: modal.Image) -> modal.Image:
    return image.add_local_python_source("config", "lab", "lanes")


gpu_image = _with_source(_base)
caching_image = _with_source(_base.uv_pip_install("lmcache"))
speed_image = _with_source(_base.uv_pip_install("lm-eval[api,ifeval]"))
router_image = _with_source(_base.uv_pip_install("vllm-router"))
manager_image = _with_source(
    _base.run_commands("curl -fsSL https://bun.sh/install | bash", "ln -sf /root/.bun/bin/bun /usr/local/bin/bun")
    .add_local_dir(GPU_MANAGER, "/lab/gpu-manager", copy=True, ignore=["node_modules", "test"])
    .run_commands("cd /lab/gpu-manager && bun install --production")
    # #18 / #19: Aider's polyglot exercises at a pinned commit, graded with pytest.
    .run_commands(f"git clone {POLYGLOT_REPO} /lab/polyglot && cd /lab/polyglot && git checkout {POLYGLOT_COMMIT}")
    .uv_pip_install("pytest")
)
docs_image = _with_source(
    _base.run_commands(
        "install -d /usr/share/postgresql-common/pgdg",
        "curl -fsSL -o /usr/share/postgresql-common/pgdg/apt.postgresql.org.asc https://www.postgresql.org/media/keys/ACCC4CF8.asc",
        "echo \"deb [signed-by=/usr/share/postgresql-common/pgdg/apt.postgresql.org.asc] https://apt.postgresql.org/pub/repos/apt $(. /etc/os-release && echo $VERSION_CODENAME)-pgdg main\" > /etc/apt/sources.list.d/pgdg.list",
        # The deployment's Postgres major version, with pgvector 0.8+ (iterative index scans), and the
        # OCR the control service ships (OCR_ENGINE=tesseract: poppler + Tesseract, English and Hindi).
        "apt-get update && DEBIAN_FRONTEND=noninteractive apt-get install -y postgresql-17 postgresql-17-pgvector "
        "poppler-utils tesseract-ocr tesseract-ocr-eng tesseract-ocr-hin",
        "curl -fsSL https://bun.sh/install | bash", "ln -sf /root/.bun/bin/bun /usr/local/bin/bun",
    ).uv_pip_install("sentence-transformers", "rapidfuzz", "pillow")
    # Lane G runs the platform's own knowledge search (control service + db/policy/access packages).
    .add_local_dir(PLATFORM, "/lab/platform", copy=True,
                   ignore=["**/node_modules", "**/test", "apps/console", "apps/model-gateway", "apps/gpu-manager"])
    .run_commands(
        """echo '{"name":"lab-platform","private":true,"workspaces":["packages/*","apps/control"]}' > /lab/platform/package.json""",
        "cd /lab/platform && bun install --production",
    )
)
cpu_image = _with_source(
    modal.Image.debian_slim(python_version="3.12")
    .uv_pip_install("presidio-analyzer", "transformers", "datasets", "huggingface_hub", "numpy", "httpx", "torch",
                    extra_index_url="https://download.pytorch.org/whl/cpu")
    .run_commands("python -m spacy download en_core_web_lg")
)

MODULES = {"a": "lanes.a_serving", "b": "lanes.b_caching", "c": "lanes.c_speed", "d": "lanes.d_gpu_manager",
           "e": "lanes.e_router", "f": "lanes.f_pd", "g": "lanes.g_docs", "h": "lanes.h_cpu"}


def _traces(dry: bool) -> dict[str, Path]:
    """Every *.jsonl on the traces volume, plus Moonshot's public tool-agent trace; a dry run replays only the first calls."""
    from config import lab as make_lab

    lab = make_lab(dry)
    found: dict[str, Path] = {}
    for path in sorted(Path("/traces").glob("*.jsonl")):
        short = Path("/tmp") / path.name
        short.write_text("\n".join(path.read_text().splitlines()[: lab.trace_requests]) + "\n")
        found[path.stem] = short
    found["mooncake-toolagent"] = _mooncake(lab.trace_requests, lab.max_model_len)
    return found


def _mooncake(requests: int, max_model_len: int) -> Path:
    """The first `requests` calls of the public Mooncake tool-agent trace that fit the context window, as AIPerf reads them."""
    from datasets import load_dataset

    repo, config = DATASETS["traces"]
    path = Path("/tmp/mooncake-toolagent.jsonl")
    rows = []
    for row in load_dataset(repo, config, split="train"):
        if row["input_length"] + row["output_length"] > max_model_len:
            continue
        rows.append(json.dumps({"timestamp": row["timestamp"], "input_length": row["input_length"],
                                "output_length": row["output_length"], "hash_ids": row["hash_ids"]}))
        if len(rows) == requests:
            break
    path.write_text("\n".join(rows) + "\n")
    return path


def _run_lane(name: str, run_id: str, dry: bool) -> dict[str, object]:
    from config import lab as make_lab
    from lab.recorders import gpu_name
    from lab.results import LaneResults

    started = time.monotonic()
    lab = make_lab(dry)
    results = LaneResults(run_id, name, gpu_name(), dry)
    module = importlib.import_module(MODULES[name])
    try:
        if name == "b":
            module.run(lab, results, _traces(dry))
        else:
            module.run(lab, results)
    finally:
        results.finish(started)
        results_volume.commit()
        vllm_cache.commit()
    return {"lane": name, "minutes": round((time.monotonic() - started) / 60, 1), "notes": results.notes}


def _options(name: str, memory_gb: int = 64) -> dict[str, object]:
    # Host RAM matters: sleep level 1 and LMCache keep weights and KV in CPU memory.
    return {"gpu": LANE_GPU[name], "volumes": VOLUMES, "secrets": SECRETS, "timeout": (LANE_MINUTES[name] + 15) * 60,
            "memory": memory_gb * 1024, "cpu": 8}


@app.function(image=gpu_image, **_options("a"))
def lane_a(run_id: str, dry: bool) -> dict[str, object]:
    return _run_lane("a", run_id, dry)


@app.function(image=caching_image, **_options("b", memory_gb=160))
def lane_b(run_id: str, dry: bool) -> dict[str, object]:
    return _run_lane("b", run_id, dry)


@app.function(image=speed_image, **_options("c"))
def lane_c(run_id: str, dry: bool) -> dict[str, object]:
    return _run_lane("c", run_id, dry)


@app.function(image=manager_image, **_options("d", memory_gb=96))
def lane_d(run_id: str, dry: bool) -> dict[str, object]:
    return _run_lane("d", run_id, dry)


@app.function(image=router_image, **_options("e"))
def lane_e(run_id: str, dry: bool) -> dict[str, object]:
    return _run_lane("e", run_id, dry)


@app.function(image=gpu_image, **_options("f", memory_gb=128))
def lane_f(run_id: str, dry: bool) -> dict[str, object]:
    return _run_lane("f", run_id, dry)


@app.function(image=docs_image, **_options("g"))
def lane_g(run_id: str, dry: bool) -> dict[str, object]:
    return _run_lane("g", run_id, dry)


@app.function(image=cpu_image, **_options("h", memory_gb=16))
def lane_h(run_id: str, dry: bool) -> dict[str, object]:
    return _run_lane("h", run_id, dry)


LANES = {"a": lane_a, "b": lane_b, "c": lane_c, "d": lane_d, "e": lane_e, "f": lane_f, "g": lane_g, "h": lane_h}


@app.function(image=gpu_image, volumes=VOLUMES, secrets=SECRETS, timeout=3 * 60 * 60, cpu=4, memory=8 * 1024)
def download(dry: bool = False) -> list[str]:
    """Fetch every model the run needs into the shared Hugging Face cache volume."""
    from huggingface_hub import snapshot_download

    from config import lab as make_lab

    models = make_lab(dry).models.all()
    done = []
    for model in models:
        try:
            snapshot_download(model, ignore_patterns=["*.pth", "original/*"])
            done.append(model)
            print(f"downloaded {model}", flush=True)
        except Exception as error:  # a gated model without a token shouldn't stop the rest
            print(f"skipped {model}: {error}", flush=True)
    hf_cache.commit()
    return done


@app.function(image=gpu_image, volumes=VOLUMES, timeout=600)
def write_manifest(run_id: str, dry: bool, lanes: list[str]) -> dict[str, object]:
    from config import lab as make_lab
    from lab.results import ROOT, installed_versions

    lab = make_lab(dry)
    manifest = {
        "run": run_id, "dry": dry, "lanes": lanes, "vllm_image": VLLM_IMAGE, "datasets": DATASETS,
        "polyglot": f"{POLYGLOT_REPO}@{POLYGLOT_COMMIT}",
        "packages": installed_versions(["vllm", "aiperf", "torch", "transformers", "datasets", *LAB_PIP]),
        "models": lab.models.__dict__, "gpus": {lane: (DRY_GPU.get(lane, "L4") if dry else LANE_GPU[lane]) for lane in lanes},
        "expected_minutes": {lane: LANE_MINUTES[lane] for lane in lanes},
        "settings": {key: value for key, value in lab.__dict__.items() if key != "models"},
    }
    (ROOT / run_id).mkdir(parents=True, exist_ok=True)
    (ROOT / run_id / "manifest.json").write_text(json.dumps(manifest, indent=2))
    results_volume.commit()
    return manifest


@app.local_entrypoint()
def main(lanes: str = "a,b,c,d,e,f,g,h", dry: bool = False) -> None:
    chosen = [lane.strip() for lane in lanes.split(",") if lane.strip()]
    unknown = [lane for lane in chosen if lane not in LANES]
    if unknown:
        raise SystemExit(f"Unknown lanes: {unknown}. Choose from {sorted(LANES)}.")
    run_id = time.strftime("%Y%m%d-%H%M%S") + ("-dry" if dry else "")
    print(f"run {run_id}: lanes {chosen}{' (dry)' if dry else ''}")
    write_manifest.remote(run_id, dry, chosen)
    calls = {}
    for lane in chosen:
        function = LANES[lane]
        if dry:
            function = function.with_options(gpu=DRY_GPU.get(lane, "L4"))
        calls[lane] = function.spawn(run_id, dry)
    failed = []
    for lane, call in calls.items():
        try:
            outcome = call.get()
            print(f"lane {lane}: done in {outcome['minutes']} min")
            for note in outcome["notes"]:
                print(f"  - {note}")
        except Exception as error:
            failed.append(lane)
            print(f"lane {lane}: FAILED: {error}")
    print(f"\nresults: modal volume get lab-results {run_id} ./lab-results/{run_id}")
    if failed:
        raise SystemExit(f"Lanes failed: {failed}. Re-run them with --lanes {','.join(failed)}.")
