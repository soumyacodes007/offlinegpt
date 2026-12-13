"""Runs one lane and writes the run manifest, wherever the lab runs: Modal (app.py) or Hugging Face Jobs
(bench/hf/). Results go under /results/<run-id>/ either way."""

from __future__ import annotations

import importlib
import json
import time
from pathlib import Path

from config import (
    DATASETS,
    LAB_PIP,
    LANE_MINUTES,
    POLYGLOT_COMMIT,
    POLYGLOT_REPO,
    VLLM_IMAGE,
)
from config import lab as make_lab

MODULES = {"a": "lanes.a_serving", "b": "lanes.b_caching", "c": "lanes.c_speed", "d": "lanes.d_gpu_manager",
           "e": "lanes.e_router", "f": "lanes.f_pd", "g": "lanes.g_docs", "h": "lanes.h_cpu"}


def traces(dry: bool) -> dict[str, Path]:
    """Every *.jsonl in /traces, plus Moonshot's public tool-agent trace; a dry run replays only the first calls."""
    lab = make_lab(dry)
    found: dict[str, Path] = {}
    for path in sorted(Path("/traces").glob("*.jsonl")):
        short = Path("/tmp") / path.name
        short.write_text("\n".join(path.read_text().splitlines()[: lab.trace_requests]) + "\n")
        found[path.stem] = short
    found["mooncake-toolagent"] = mooncake(lab.trace_requests, lab.max_model_len)
    return found


def mooncake(requests: int, max_model_len: int) -> Path:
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


def run_lane(name: str, run_id: str, dry: bool) -> dict[str, object]:
    from lab.recorders import gpu_name
    from lab.results import LaneResults

    started = time.monotonic()
    lab = make_lab(dry)
    results = LaneResults(run_id, name, gpu_name(), dry)
    module = importlib.import_module(MODULES[name])
    try:
        if name == "b":
            module.run(lab, results, traces(dry))
        else:
            module.run(lab, results)
    finally:
        results.finish(started)
    return {"lane": name, "minutes": round((time.monotonic() - started) / 60, 1), "notes": results.notes}


def write_manifest(run_id: str, dry: bool, lanes: list[str], gpus: dict[str, str | None], file: str = "manifest.json") -> dict[str, object]:
    from lab.results import ROOT, installed_versions

    lab = make_lab(dry)
    manifest = {
        "run": run_id, "dry": dry, "lanes": lanes, "vllm_image": VLLM_IMAGE, "datasets": DATASETS,
        "polyglot": f"{POLYGLOT_REPO}@{POLYGLOT_COMMIT}",
        "packages": installed_versions(["vllm", "aiperf", "torch", "transformers", "datasets", *LAB_PIP]),
        "models": lab.models.__dict__, "gpus": gpus,
        "expected_minutes": {lane: LANE_MINUTES[lane] for lane in lanes},
        "settings": {key: value for key, value in lab.__dict__.items() if key != "models"},
    }
    (ROOT / run_id).mkdir(parents=True, exist_ok=True)
    (ROOT / run_id / file).write_text(json.dumps(manifest, indent=2))
    return manifest
