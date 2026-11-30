"""Where results go and what every result file carries.

Layout on the `lab-results` volume:
  /results/<run>/manifest.json          versions, models, GPUs, flags
  /results/<run>/<lane>/<exp>.json      one experiment's rows (what the charts read)
  /results/<run>/<lane>/raw/...         AIPerf artifacts, server logs, metrics JSONL, GPU CSV
"""

from __future__ import annotations

import json
import subprocess
import time
from pathlib import Path
from typing import Any

ROOT = Path("/results")


class LaneResults:
    def __init__(self, run: str, lane: str, gpu: str, dry: bool) -> None:
        self.dir = ROOT / run / lane
        self.raw = self.dir / "raw"
        self.raw.mkdir(parents=True, exist_ok=True)
        self.lane = lane
        self.gpu = gpu
        self.dry = dry
        self.notes: list[str] = []

    def save(self, experiment: str, title: str, rows: list[dict[str, Any]], **meta: Any) -> Path:
        path = self.dir / f"{experiment}.json"
        payload = {"experiment": experiment, "title": title, "lane": self.lane, "gpu": self.gpu, "dry": self.dry,
                   "saved_at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()), **meta, "rows": rows}
        path.write_text(json.dumps(payload, indent=2))
        print(f"[{self.lane}] saved {experiment}: {title} ({len(rows)} rows)", flush=True)
        return path

    def skip(self, experiment: str, reason: str) -> None:
        """Record why an experiment didn't run instead of silently leaving a hole."""
        self.save(experiment, "skipped", [], skipped=reason)

    def note(self, text: str) -> None:
        self.notes.append(text)
        print(f"[{self.lane}] {text}", flush=True)

    def finish(self, started: float) -> None:
        (self.dir / "lane.json").write_text(json.dumps({"lane": self.lane, "gpu": self.gpu, "dry": self.dry,
                                                        "minutes": round((time.monotonic() - started) / 60, 2), "notes": self.notes}, indent=2))


def installed_versions(packages: list[str]) -> dict[str, str]:
    versions: dict[str, str] = {}
    for package in packages:
        name = package.split("[")[0].split("=")[0]
        result = subprocess.run(["pip", "show", name], capture_output=True, text=True, check=False)
        line = next((row for row in result.stdout.splitlines() if row.startswith("Version:")), None)
        versions[name] = line.split(":", 1)[1].strip() if line else "not installed"
    return versions
