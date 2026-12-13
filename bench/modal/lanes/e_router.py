"""Lane E (3x L4): three replicas behind vLLM Router; how the balancing policy treats agents.

#6  policies: round-robin, random, power-of-two, cache-aware, consistent-hash (hero chart)
S6  per-replica cache hits for the same runs (heatmap)
#8  1 -> 2 -> 3 replicas: does adding GPUs lower the cache hit rate?
#15 / S7 kill a replica mid-run: errors, latency and recovery
"""

from __future__ import annotations

import asyncio
import json
import subprocess
import threading
import time
from pathlib import Path
from typing import Any

import httpx

from config import Lab
from lab import agent_client
from lab.recorders import GpuSampler, MetricsScraper, metric_sum, read_metrics
from lab.results import LaneResults
from lab.vllm_proc import VllmServer

ROUTER_PORT = 8000
ROUTER = f"http://127.0.0.1:{ROUTER_PORT}"


class Router:
    """vllm-router in front of some replicas, with one policy. Restarting it takes seconds."""

    def __init__(self, workers: list[str], policy: str, log_dir: Path) -> None:
        self.workers = workers
        self.policy = policy
        self.log = log_dir / f"router-{policy}-{len(workers)}.log"
        self.process: subprocess.Popen[bytes] | None = None

    def __enter__(self) -> "Router":
        command = ["vllm-router", "--host", "127.0.0.1", "--port", str(ROUTER_PORT), "--policy", self.policy, "--worker-urls", *self.workers]
        self.process = subprocess.Popen(command, stdout=self.log.open("wb"), stderr=subprocess.STDOUT)
        for _ in range(120):
            try:
                if httpx.get(f"{ROUTER}/health", timeout=2).status_code == 200:
                    return self
            except httpx.HTTPError:
                pass
            if self.process.poll() is not None:
                raise RuntimeError(f"vllm-router exited; see {self.log}")
            time.sleep(1)
        raise TimeoutError(f"vllm-router did not become healthy; see {self.log}")

    def __exit__(self, *_: object) -> None:
        if self.process:
            self.process.terminate()
            self.process.wait(timeout=30)


def run(lab: Lab, results: LaneResults) -> None:
    model = lab.models.replica
    args = ["--max-model-len", str(min(lab.max_model_len, 16384)), "--gpu-memory-utilization", "0.9"]
    replicas = [VllmServer(model, port=8001 + index, gpus=str(index), args=args, log_dir=results.raw, name=f"replica-{index}")
                for index in range(3)]
    threads = [threading.Thread(target=replica.start) for replica in replicas]
    with GpuSampler(results.raw / "gpu.csv"):
        for thread in threads:
            thread.start()
        for thread in threads:
            thread.join()
        try:
            with MetricsScraper({f"replica-{index}": replica.url for index, replica in enumerate(replicas)}, results.raw / "metrics.jsonl"):
                workload = dict(model=model, sessions=lab.sessions, turns=lab.turns, system_tokens=2000, turn_tokens=300, answer_tokens=64)
                if results.wants("policies"):
                    policy_rows, heat_rows = [], []
                    for policy in lab.router_policies:
                        summary, per_replica = _measure(replicas, replicas, policy, workload, results, label=f"policy-{policy}")
                        policy_rows.append(summary)
                        heat_rows += per_replica
                    results.save("e06_router_policies", "Cache hits and time to first token by balancing policy", policy_rows, **workload)
                    results.save("s06_replica_heatmap", "Prefix cache hits per replica, per policy", heat_rows, model=model)

                    scale_rows = []
                    for count in (1, 2, 3):
                        for policy in ("round_robin", "consistent_hash"):
                            summary, _ = _measure(replicas[:count], replicas, policy, workload, results, label=f"scale-{count}-{policy}")
                            scale_rows.append({"replicas": count, **summary})
                    results.save("e08_scale_out", "Cache hit rate as replicas are added", scale_rows, model=model)

                if results.wants("kill"):
                    results.save("e15_kill_replica", "Killing a replica under load", _kill(replicas, lab, workload, results), model=model,
                                 killed="replica-2", kill_after_seconds=lab.kill_after_seconds)
        finally:
            for replica in replicas:
                replica.stop()


def _measure(active: list[VllmServer], every: list[VllmServer], policy: str, workload: dict[str, Any], results: LaneResults,
             label: str) -> tuple[dict[str, object], list[dict[str, object]]]:
    for replica in every:
        replica.reset_prefix_cache()
    before = {replica.name: read_metrics(replica.url) for replica in active}
    with Router([replica.url for replica in active], policy, results.raw):
        records = asyncio.run(agent_client.run_sessions(agent_client.to_url(ROUTER), label=label, **workload))
    after = {replica.name: read_metrics(replica.url) for replica in active}
    per_replica = []
    total_hits = total_queries = 0.0
    for replica in active:
        hits = metric_sum(after[replica.name], "vllm:prefix_cache_hits_total") - metric_sum(before[replica.name], "vllm:prefix_cache_hits_total")
        queries = metric_sum(after[replica.name], "vllm:prefix_cache_queries_total") - metric_sum(before[replica.name], "vllm:prefix_cache_queries_total")
        total_hits += hits
        total_queries += queries
        per_replica.append({"policy": policy, "replica": replica.name, "hit_rate": hits / queries if queries else None, "prompt_tokens_seen": queries})
    ttfts = [record.ttft for record in records if record.ttft is not None and record.turn > 0]
    summary = {
        "policy": policy,
        "cache_hit_rate": total_hits / total_queries if total_queries else None,
        "ttft_p50_s": agent_client.percentile(ttfts, 50),
        "ttft_p99_s": agent_client.percentile(ttfts, 99),
        "errors": sum(1 for record in records if record.status != "ok"),
        "requests": len(records),
    }
    (results.raw / f"{label}.jsonl").write_text("\n".join(json.dumps(row) for row in agent_client.rows(records)))
    return summary, per_replica


def _kill(replicas: list[VllmServer], lab: Lab, workload: dict[str, Any], results: LaneResults) -> list[dict[str, object]]:
    for replica in replicas:
        replica.reset_prefix_cache()
    # Long enough to straddle the kill, short enough to fit the context: at 3x (24 turns) every turn
    # after the 18th passed 16,384 tokens and was refused, which read as failover errors.
    longer = {**workload, "turns": int(workload["turns"]) * 2}
    with Router([replica.url for replica in replicas], "consistent_hash", results.raw):
        killer = threading.Timer(lab.kill_after_seconds, replicas[2].kill)
        killer.start()
        records = asyncio.run(agent_client.run_sessions(agent_client.to_url(ROUTER), label="kill", pause=lambda _: 1.0, **longer))
        killer.cancel()
    return agent_client.rows(records, killed_at_s=lab.kill_after_seconds)
