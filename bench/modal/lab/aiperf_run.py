"""One call = one labelled AIPerf run, with its raw artifacts kept and a summary returned.

AIPerf is the only source of load-test latency numbers (see the lab doc). Flag names
follow the AIPerf CLI; the dry run is where a renamed flag would show up.
"""

from __future__ import annotations

import json
import os
import subprocess
from pathlib import Path
from typing import Any

STATS = ("avg", "p50", "p90", "p95", "p99", "min", "max")


def run(label: str, *, url: str, model: str, out_dir: Path, args: list[str], tokenizer: str | None = None,
        headers: dict[str, str] | None = None, timeout: float = 3600) -> dict[str, Any]:
    artifact_dir = out_dir / label
    artifact_dir.mkdir(parents=True, exist_ok=True)
    command = ["aiperf", "profile", "--model", model, "--url", url, "--endpoint-type", "chat", "--streaming",
               "--artifact-dir", str(artifact_dir), "--tokenizer", tokenizer or model, *args]
    for key, value in (headers or {}).items():
        command += ["--header", f"{key}:{value}"]
    log = artifact_dir / "aiperf.log"
    with log.open("w") as out:
        out.write("$ " + " ".join(command) + "\n")
        out.flush()
        # LAB_MP_FORK: see bench/hf/job.sh (AIPerf's process pool under HF Jobs); no effect elsewhere.
        result = subprocess.run(command, stdout=out, stderr=subprocess.STDOUT, timeout=timeout, check=False,
                                env={**os.environ, "LAB_MP_FORK": "1"})
    if result.returncode != 0:
        tail = "\n".join(log.read_text(errors="replace").splitlines()[-30:])
        raise RuntimeError(f"AIPerf run {label} failed with code {result.returncode}:\n{tail}")
    return {"label": label, **summary(artifact_dir)}


def synthetic(input_tokens: int, output_tokens: int, *, concurrency: int, requests: int, warmup: int = 2) -> list[str]:
    """Fixed-size prompts; `ignore_eos` makes every answer exactly `output_tokens` long."""
    return ["--synthetic-input-tokens-mean", str(input_tokens), "--synthetic-input-tokens-stddev", "0",
            "--output-tokens-mean", str(output_tokens), "--output-tokens-stddev", "0",
            "--extra-inputs", "ignore_eos:true", "--concurrency", str(concurrency),
            "--request-count", str(requests), "--warmup-request-count", str(warmup)]


def sharegpt(*, concurrency: int, requests: int, warmup: int = 2) -> list[str]:
    """Real conversation text (AIPerf's built-in ShareGPT set), for anything that depends on the words, like drafting."""
    return ["--public-dataset", "sharegpt", "--concurrency", str(concurrency),
            "--request-count", str(requests), "--warmup-request-count", str(warmup)]


def trace(path: str, *, concurrency: int | None = None) -> list[str]:
    """Replay a Mooncake-style trace: on its own schedule, or as fast as `concurrency` allows."""
    base = ["--input-file", path, "--custom-dataset-type", "mooncake_trace"]
    return base + (["--concurrency", str(concurrency)] if concurrency else ["--fixed-schedule"])


def summary(artifact_dir: Path) -> dict[str, Any]:
    """Pull the headline numbers out of AIPerf's JSON export, whatever it is called this version."""
    # AIPerf's own summary first; the biggest other file is usually inputs.json, which holds prompts, not metrics.
    exports = sorted(artifact_dir.rglob("*.json"), key=lambda path: (path.name != "profile_export_aiperf.json", -path.stat().st_size))
    for path in exports:
        try:
            data = json.loads(path.read_text())
        except (json.JSONDecodeError, UnicodeDecodeError):
            continue
        found = _find_metrics(data)
        if found:
            return {"export": str(path), "metrics": found}
    return {"export": None, "metrics": {}}


def _find_metrics(data: Any) -> dict[str, dict[str, float]]:
    """Collect every object that looks like {avg/p50/p99...} keyed by its metric name."""
    found: dict[str, dict[str, float]] = {}

    def visit(node: Any, name: str) -> None:
        if isinstance(node, dict):
            stats = {key: float(value) for key, value in node.items() if key in STATS and isinstance(value, (int, float))}
            if stats:
                found.setdefault(name, stats)  # the first (top-level) object wins
            for key, value in node.items():
                if "warmup" in key:  # AIPerf repeats every metric for the warm-up requests
                    continue
                visit(value, str(node.get("tag", key)) if isinstance(value, dict) else key)
        elif isinstance(node, list):
            for item in node:
                visit(item, str(item.get("tag", name)) if isinstance(item, dict) else name)

    visit(data, "root")
    return found


def headline(result: dict[str, Any]) -> dict[str, float | None]:
    """The numbers most charts need from one run."""
    return {
        "ttft_p50_ms": stat(result, "time_to_first_token", "p50"),
        "ttft_p99_ms": stat(result, "time_to_first_token", "p99"),
        "itl_p50_ms": stat(result, "inter_token_latency", "p50"),
        "itl_p99_ms": stat(result, "inter_token_latency", "p99"),
        "output_tokens_per_s": stat(result, "output_token_throughput", "avg"),
        "requests_per_s": stat(result, "request_throughput", "avg"),
    }


def stat(result: dict[str, Any], metric: str, which: str = "p50") -> float | None:
    """`metric` is matched loosely: "time_to_first_token", "inter_token_latency", "output_token_throughput"..."""
    for name, stats in result.get("metrics", {}).items():
        if metric in name and which in stats:
            return stats[which]
    return None
