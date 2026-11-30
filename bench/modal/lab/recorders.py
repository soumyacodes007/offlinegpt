"""Background recorders: Prometheus /metrics every second, and nvidia-smi every 500 ms."""

from __future__ import annotations

import json
import shutil
import subprocess
import threading
import time
from pathlib import Path

import httpx

KEEP_PREFIXES = ("vllm:", "gpu_manager_", "router_", "vllm_router_")


def parse_prometheus(text: str) -> dict[str, float]:
    values: dict[str, float] = {}
    for line in text.splitlines():
        if not line or line.startswith("#"):
            continue
        name, _, value = line.rpartition(" ")
        if name.startswith(KEEP_PREFIXES):
            try:
                values[name] = float(value)
            except ValueError:
                continue
    return values


def read_metrics(url: str) -> dict[str, float]:
    return parse_prometheus(httpx.get(f"{url}/metrics", timeout=5).text)


def metric_sum(values: dict[str, float], name: str) -> float:
    """Sum one metric across its label sets, e.g. `vllm:prefix_cache_hits_total`."""
    return sum(value for key, value in values.items() if key == name or key.startswith(name + "{"))


class MetricsScraper:
    """Writes one JSON line per second: {"t": seconds, "source": name, "metrics": {...}}."""

    def __init__(self, sources: dict[str, str], out_path: Path, interval: float = 1.0) -> None:
        self.sources = sources
        self.out_path = out_path
        self.interval = interval
        self._stop = threading.Event()
        self._thread = threading.Thread(target=self._run, daemon=True)

    def _run(self) -> None:
        began = time.monotonic()
        self.out_path.parent.mkdir(parents=True, exist_ok=True)
        with self.out_path.open("a") as out:
            while not self._stop.is_set():
                for source, url in self.sources.items():
                    try:
                        metrics = read_metrics(url)
                    except httpx.HTTPError:
                        continue
                    out.write(json.dumps({"t": round(time.monotonic() - began, 3), "source": source, "metrics": metrics}) + "\n")
                out.flush()
                self._stop.wait(self.interval)

    def __enter__(self) -> "MetricsScraper":
        self._thread.start()
        return self

    def __exit__(self, *_: object) -> None:
        self._stop.set()
        self._thread.join(timeout=10)


class GpuSampler:
    """nvidia-smi CSV: index, utilization %, memory used MiB, power W (power is approximate)."""

    def __init__(self, out_path: Path) -> None:
        self.out_path = out_path
        self.process: subprocess.Popen[bytes] | None = None

    def __enter__(self) -> "GpuSampler":
        if shutil.which("nvidia-smi"):
            self.out_path.parent.mkdir(parents=True, exist_ok=True)
            self.process = subprocess.Popen(
                ["nvidia-smi", "--query-gpu=timestamp,index,utilization.gpu,memory.used,power.draw",
                 "--format=csv,noheader,nounits", "-lms", "500"],
                stdout=self.out_path.open("wb"), stderr=subprocess.DEVNULL)
        return self

    def __exit__(self, *_: object) -> None:
        if self.process:
            self.process.terminate()
            self.process.wait(timeout=10)


def gpu_name() -> str:
    if not shutil.which("nvidia-smi"):
        return "cpu"
    result = subprocess.run(["nvidia-smi", "--query-gpu=name", "--format=csv,noheader"], capture_output=True, text=True, check=False)
    names = [line.strip() for line in result.stdout.splitlines() if line.strip()]
    return f"{len(names)}x {names[0]}" if names else "unknown"
