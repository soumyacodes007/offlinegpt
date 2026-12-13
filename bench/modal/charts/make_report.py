"""Writes REPORT.md for one lab run: where each lane ran, then every experiment's setup, numbers and chart,
and what did not run. Run it after make_charts.py; a FINDINGS.md in the run folder (written by hand) goes on top.

    python bench/modal/charts/make_report.py lab-results/<run-id>
"""

from __future__ import annotations

import json
import re
import sys
from pathlib import Path

LANES = {
    "a": "Serving Inkling 2 Mini",
    "b": "Caching",
    "c": "Speed: speculative decoding and weight formats",
    "d": "Several models on one GPU (the GPU manager)",
    "e": "Routing across replicas",
    "f": "Prefill / decode split",
    "g": "Documents: OCR, search and RAG",
    "h": "CPU: router, Indian IDs, prompt injection",
}
# Lanes the run has no results for, and why (kept with the code that knows).
NOT_RUN = {"f": "Needs two GPUs that reach each other over NIXL/UCX; Modal and Hugging Face Jobs containers block that transport."}
HIDDEN_META = {"experiment", "title", "lane", "gpu", "dry", "saved_at", "rows", "per_exercise"}
MAX_ROWS = 20


def _cell(value: object) -> str:
    if isinstance(value, float):
        return f"{value:.3g}"
    return str(value).replace("|", "\\|").replace("\n", " ")


def _table(rows: list[dict]) -> list[str]:
    columns = [key for key in dict.fromkeys(key for row in rows for key in row) if all(not isinstance(row.get(key), (dict, list)) for row in rows)]
    if not columns:
        return []
    lines = ["| " + " | ".join(columns) + " |", "|" + "---|" * len(columns)]
    lines += ["| " + " | ".join(_cell(row.get(key, "")) for key in columns) + " |" for row in rows[:MAX_ROWS]]
    if len(rows) > MAX_ROWS:
        lines.append(f"\nFirst {MAX_ROWS} of {len(rows)} rows; the JSON has all of them.")
    return lines


def _order(path: Path) -> tuple[int, str]:
    match = re.match(r"([es])(\d+)", path.stem)
    return (int(match.group(2)) + (0 if match.group(1) == "e" else 1000), path.stem) if match else (9999, path.stem)


def _experiment(run_dir: Path, path: Path) -> list[str]:
    result = json.loads(path.read_text(encoding="utf-8"))
    name = result["experiment"]
    if result.get("skipped"):
        return [f"### `{name}`: not run", "", result["skipped"], ""]
    lines = [f"### {result['title']} (`{name}`)", "", f"GPU: {result.get('gpu')}  ·  data: `{path.relative_to(run_dir).as_posix()}`", ""]
    for key, value in result.items():
        if key not in HIDDEN_META and not (isinstance(value, (dict, list)) and len(json.dumps(value)) > 400):
            lines.append(f"- {key}: {json.dumps(value, ensure_ascii=False) if isinstance(value, (dict, list)) else value}")
    chart = run_dir / "charts" / f"{name}.png"
    if chart.exists():
        lines += ["", f"![{name}](charts/{chart.name})"]
    lines += ["", *_table(result["rows"]), ""]
    return lines


def main(run_dir: Path) -> None:
    manifest = json.loads((run_dir / "manifest.json").read_text(encoding="utf-8"))
    lines = [f"# Inference lab results: run `{run_dir.name}`", ""]
    findings = run_dir / "FINDINGS.md"
    if findings.exists():
        lines += [findings.read_text(encoding="utf-8").strip(), ""]
    lines += ["## Setup", "", f"- vLLM image: `{manifest['vllm_image']}`",
              "- packages: " + ", ".join(f"{name} {version}" for name, version in manifest["packages"].items() if version != "not installed"),
              "- models: " + ", ".join(f"{role} `{model}`" for role, model in manifest["models"].items()), "",
              "| lane | what | GPU | minutes | notes |", "|---|---|---|---|---|"]
    for lane, title in LANES.items():
        for notes in sorted((run_dir / lane).glob("lane*.json")) if (run_dir / lane).exists() else []:
            info = json.loads(notes.read_text(encoding="utf-8"))
            parts = f" ({', '.join(info['parts'])} re-run)" if info.get("parts") else ""
            lines.append(f"| {lane}{parts} | {title} | {info['gpu']} | {info['minutes']} | {_cell('; '.join(info['notes']))} |")
        if lane in NOT_RUN and not (run_dir / lane).exists():
            lines.append(f"| {lane} | {title} | not run | | {NOT_RUN[lane]} |")
    skipped = []
    for lane, title in LANES.items():
        files = sorted((path for path in (run_dir / lane).glob("*.json") if not path.name.startswith("lane")), key=_order) if (run_dir / lane).exists() else []
        if not files:
            continue
        lines += ["", f"## Lane {lane.upper()}: {title}", ""]
        for path in files:
            section = _experiment(run_dir, path)
            (skipped if section[0].endswith("not run") else lines).extend(section)
    lines += ["## Not run", ""]
    lines += [f"- Lane {lane.upper()} ({LANES[lane]}): {reason}" for lane, reason in NOT_RUN.items() if not (run_dir / lane).exists()]
    lines += ["", *skipped]
    (run_dir / "REPORT.md").write_text("\n".join(lines) + "\n", encoding="utf-8")
    print(f"wrote {run_dir / 'REPORT.md'}")


if __name__ == "__main__":
    main(Path(sys.argv[1]))
