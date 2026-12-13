"""Draw every chart a run produced.

    python bench/modal/charts/make_charts.py ./lab-results/<run-id>

Writes <run>/charts/<experiment>.png next to the raw JSON. Every chart is stamped with
the GPU, vLLM version, model and whether it was a dry run, per the lab's rules.
"""

from __future__ import annotations

import json
import sys
from collections import defaultdict
from pathlib import Path
from typing import Any, Callable

import matplotlib

matplotlib.use("Agg")
import matplotlib.pyplot as plt  # noqa: E402

Rows = list[dict[str, Any]]


def _xy(rows: Rows, x: str, y: str) -> tuple[list[Any], list[Any]]:
    pairs = [(row[x], row[y]) for row in rows if row.get(x) is not None and row.get(y) is not None]
    return [p[0] for p in pairs], [p[1] for p in pairs]


def concurrency(ax: plt.Axes, rows: Rows) -> None:
    x, y = _xy(rows, "output_tokens_per_s", "ttft_p99_ms")
    ax.plot(x, y, marker="o")
    for row in rows:
        if row.get("output_tokens_per_s") is not None and row.get("ttft_p99_ms") is not None:
            ax.annotate(str(row["concurrency"]), (row["output_tokens_per_s"], row["ttft_p99_ms"]), fontsize=8)
    ax.set_xlabel("output tokens / s (all users)")
    ax.set_ylabel("time to first token p99 (ms)")


def prompt_length(ax: plt.Axes, rows: Rows) -> None:
    x, y = _xy(rows, "input_tokens", "ttft_p50_ms")
    ax.plot(x, y, marker="o")
    ax.set_xscale("log", base=2)
    ax.set_xlabel("prompt tokens")
    ax.set_ylabel("time to first token p50 (ms)")


def bars(label: str, value: str, ylabel: str) -> Callable[[plt.Axes, Rows], None]:
    def draw(ax: plt.Axes, rows: Rows) -> None:
        shown = [row for row in rows if row.get(value) is not None]
        ax.bar([str(row[label]) for row in shown], [row[value] for row in shown])
        ax.set_ylabel(ylabel)
        ax.tick_params(axis="x", rotation=30)
    return draw


def grouped(group: str, series: str, value: str, ylabel: str) -> Callable[[plt.Axes, Rows], None]:
    def draw(ax: plt.Axes, rows: Rows) -> None:
        groups = sorted({str(row[group]) for row in rows}, key=lambda item: (len(item), item))
        names = sorted({str(row[series]) for row in rows})
        width = 0.8 / max(1, len(names))
        for index, name in enumerate(names):
            lookup = {str(row[group]): row.get(value) for row in rows if str(row[series]) == name}
            ax.bar([g + index * width for g in range(len(groups))], [lookup.get(g) or 0 for g in groups], width, label=name)
        ax.set_xticks([g + width * (len(names) - 1) / 2 for g in range(len(groups))], groups)
        ax.set_ylabel(ylabel)
        ax.legend(fontsize=8)
    return draw


def lines(x: str, y: str, series: str, xlabel: str, ylabel: str, log_x: bool = False) -> Callable[[plt.Axes, Rows], None]:
    def draw(ax: plt.Axes, rows: Rows) -> None:
        by: dict[str, Rows] = defaultdict(list)
        for row in rows:
            by[str(row[series])].append(row)
        for name, part in sorted(by.items()):
            xs, ys = _xy(sorted(part, key=lambda row: row[x]), x, y)
            ax.plot(xs, ys, marker="o", label=name)
        if log_x:
            ax.set_xscale("log")
        ax.set_xlabel(xlabel)
        ax.set_ylabel(ylabel)
        ax.legend(fontsize=8)
    return draw


def day(ax: plt.Axes, rows: Rows) -> None:
    by: dict[str, Rows] = defaultdict(list)
    for row in rows:
        by[str(row.get("role"))].append(row)
    for role, part in sorted(by.items()):
        xs, ys = _xy(part, "hour", "ttft")
        ax.scatter(xs, ys, s=6, label=role)
    ax.set_xlabel("hour of the compressed day")
    ax.set_ylabel("time to first token (s)")
    ax.legend(fontsize=8)


def timeline(ax: plt.Axes, rows: Rows) -> None:
    ok = [row for row in rows if row.get("status") == "ok"]
    bad = [row for row in rows if row.get("status") != "ok"]
    ax.scatter([row["started"] for row in ok], [row.get("ttft") or 0 for row in ok], s=6, label="ok")
    ax.scatter([row["started"] for row in bad], [0 for _ in bad], s=12, color="red", label="error")
    if rows and rows[0].get("killed_at_s") is not None:
        ax.axvline(rows[0]["killed_at_s"], color="gray", linestyle="--", label="replica killed")
    ax.set_xlabel("seconds into the run")
    ax.set_ylabel("time to first token (s)")
    ax.legend(fontsize=8)


def confusion(ax: plt.Axes, rows: Rows) -> None:
    roles = sorted({row["expected_role"] for row in rows} | {row["routed_role"] for row in rows})
    grid = [[sum(1 for row in rows if row["expected_role"] == want and row["routed_role"] == got) for got in roles] for want in roles]
    ax.imshow(grid, cmap="Blues")
    ax.set_xticks(range(len(roles)), roles)
    ax.set_yticks(range(len(roles)), roles)
    for i, line in enumerate(grid):
        for j, count in enumerate(line):
            ax.text(j, i, str(count), ha="center", va="center")
    ax.set_xlabel("routed to")
    ax.set_ylabel("should go to")


def cache_salt(ax: plt.Axes, rows: Rows) -> None:
    measures = {"cold_s": "cold", "same_salt_warm_s": "same salt (cached)", "other_salt_s": "another salt"}
    ax.bar(list(measures.values()), [sum(row[key] for row in rows) / len(rows) * 1000 for key in measures])
    ax.set_ylabel(f"time to first token, mean of {len(rows)} (ms)")


def heatmap(row_key: str, col_key: str, value: str) -> Callable[[plt.Axes, Rows], None]:
    def draw(ax: plt.Axes, rows: Rows) -> None:
        row_names = sorted({str(row[row_key]) for row in rows})
        col_names = sorted({str(row[col_key]) for row in rows})
        lookup = {(str(row[row_key]), str(row[col_key])): row.get(value) for row in rows}
        grid = [[lookup.get((r, c)) or 0 for c in col_names] for r in row_names]
        image = ax.imshow(grid, cmap="viridis", aspect="auto")
        # The colour scale stretches to the data's range, so print each value: small gaps can look large.
        for i, line in enumerate(grid):
            for j, cell in enumerate(line):
                ax.text(j, i, f"{cell:.3g}", ha="center", va="center", color="white", fontsize=9)
        ax.set_xticks(range(len(col_names)), col_names, rotation=30)
        ax.set_yticks(range(len(row_names)), row_names)
        plt.colorbar(image, ax=ax)
    return draw


CHARTS: dict[str, Callable[[plt.Axes, Rows], None]] = {
    "e01_concurrency": concurrency,
    "e02_prompt_length": prompt_length,
    "e03_kv_sessions": bars("context_tokens", "sessions_that_fit", "sessions that fit in KV memory"),
    "e04_prefill_budget": bars("max_num_batched_tokens", "chat_itl_p99_ms", "chat time between tokens p99 (ms)"),
    "e05_prefix_cache": grouped("trace", "prefix_cache", "ttft_p50_ms", "time to first token p50 (ms)"),
    "e06_router_policies": bars("policy", "cache_hit_rate", "prefix cache hit rate"),
    "s06_replica_heatmap": heatmap("policy", "replica", "hit_rate"),
    "e07_tool_pause": lines("pause_s", "after_pause_ttft_s", "setup", "tool pause (s)", "time to first token after the pause (s)"),
    "e08_scale_out": lines("replicas", "cache_hit_rate", "policy", "replicas", "prefix cache hit rate"),
    "e09_spec_decode": lines("concurrency", "output_tokens_per_s", "speculative", "concurrency", "output tokens / s", log_x=True),
    "e10_draft_acceptance": bars("task", "acceptance_rate", "draft tokens accepted"),
    "e11_formats_speed": bars("format", "output_tokens_per_s", "output tokens / s"),
    "e12_pd_split": bars("setup", "chat_time_between_tokens_p99_ms", "chat time between tokens p99 (ms)"),
    "e13_day_manager": day,
    "e13_day_fixed": day,
    "e14_wake_times": bars("start", "seconds", "seconds"),
    "e14_wake_latency": bars("role", "mean_wake_seconds", "mean wake (s)"),
    "e15_kill_replica": timeline,
    "e16_effort_routing": bars("policy", "accuracy", "accuracy (gpu-seconds in the JSON)"),
    "e17_router_accuracy": confusion,
    "e18_main_vs_coder": bars("policy", "solved", "coding tasks solved (gpu-seconds in the JSON)"),
    "e19_model_comparison": bars("role", "pass_2", "solved within two tries"),
    "e20_formats_quality": heatmap("task", "format", "score"),
    "e21_ocr_quality": grouped("slice", "engine", "accuracy", "1 - character error rate"),
    "e24_presidio": grouped("id_type", "dataset", "recall", "recall (precision in the JSON)"),
    "e25_injection_detection": bars("model", "detection_rate", "injections caught"),
    "e32_cache_salt": cache_salt,
    "e39_ingestion_ocr": bars("engine", "pages_per_minute", "pages / minute"),
    "e22_drawings": grouped("slice", "method", "all_found", "sheets read exactly right (recall in the JSON)"),
    "e23_search": lines("k", "recall", "method", "k", "recall@k", log_x=True),
    "e31_filtered_retrieval": lines("allowed_share_percent", "p95_ms", "allowed_share_percent", "documents the user may see (%)", "p95 (ms)", log_x=True),
    "e40_embedding_batch": bars("batch_size", "chunks_per_second", "chunks / s"),
    "e44_rerank_depth": bars("depth", "recall_at_10", "recall@10 after reranking"),
    "e45_rag_hindi": bars("measure", "value", "share of questions"),
    "e46_rag_circulars": bars("measure", "value", "share of questions"),
    "s03_kv_survives_sleep": bars("setup", "ttft_after_wake_s", "time to first token after wake (s)"),
}


def main(run_dir: Path) -> None:
    manifest = json.loads((run_dir / "manifest.json").read_text()) if (run_dir / "manifest.json").exists() else {}
    out = run_dir / "charts"
    out.mkdir(exist_ok=True)
    drawn, skipped = [], []
    for path in sorted(run_dir.glob("*/*.json")):
        if path.name.startswith("lane"):  # lane.json, or lane-<parts>.json from a partial re-run
            continue
        result = json.loads(path.read_text())
        name = result["experiment"]
        # "e23_search_scifact" uses the "e23_search" chart.
        draw = next((chart for key, chart in CHARTS.items() if name == key or name.startswith(f"{key}_")), None)
        if result.get("skipped") or not result.get("rows") or draw is None:
            skipped.append(f"{name}: {result.get('skipped') or 'no rows or no chart'}")
            continue
        figure, ax = plt.subplots(figsize=(8, 4.8))
        draw(ax, result["rows"])
        ax.set_title(result["title"], fontsize=11)
        stamp = (f"{result.get('gpu')} | vLLM {manifest.get('packages', {}).get('vllm', '?')} | "
                 f"{result.get('model') or result.get('reranker') or ''}{' | DRY RUN' if result.get('dry') else ''}")
        figure.text(0.01, 0.01, stamp, fontsize=7, color="gray")
        figure.tight_layout(rect=(0, 0.03, 1, 1))
        figure.savefig(out / f"{name}.png", dpi=150)
        plt.close(figure)
        drawn.append(name)
    print(f"drew {len(drawn)} charts in {out}")
    for line in skipped:
        print(f"  not drawn: {line}")


if __name__ == "__main__":
    if len(sys.argv) != 2:
        raise SystemExit("usage: make_charts.py <downloaded run directory>")
    main(Path(sys.argv[1]))
