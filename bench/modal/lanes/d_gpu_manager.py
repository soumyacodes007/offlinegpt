"""Lane D (1x L40S 48 GB): several models share one GPU through our GPU manager.

Three vLLM servers start one after another with sleep mode; the always-on small model
stays awake, the coder and vision models can't both be awake, and the GPU manager
(platform/apps/gpu-manager) wakes and sleeps them.

#13 a compressed working day: fixed placement vs the GPU manager (hero chart)
#14 wake latency per role (from the manager's metrics)
#16 / S5 reasoning effort: always high vs always low vs routed
S1  vision arrives after the coder went idle: coder sleeps, vision wakes
S2  the coder is mid-session: the manager refuses to sleep it and falls back
S4  mixed traffic through the stand-in semantic router
S9  the night batch gives the GPU back when users arrive (from the #13 decision log)
S11 a team without the coder role never gets it
#18 which model a coding task is worth: always small vs always the coder vs small first, coder on failure
#19 the three models on the same graded coding set (Aider polyglot, Python)
"""

from __future__ import annotations

import asyncio
import json
import os
import random
import re
import secrets
import subprocess
import time
from pathlib import Path

import httpx

from config import Lab
from lab import agent_client, polyglot, router
from lab.recorders import GpuSampler, MetricsScraper, parse_prometheus
from lab.results import LaneResults
from lab.vllm_proc import VllmServer

MANAGER_PORT = 8795
MANAGER = f"http://127.0.0.1:{MANAGER_PORT}"
# The manager refuses callers without its service token, as it does in a deployment.
MANAGER_TOKEN = secrets.token_urlsafe(32)
AUTH = {"authorization": f"Bearer {MANAGER_TOKEN}"}
GPU_MANAGER_DIR = Path("/lab/gpu-manager")
# #18 / #19: room for a whole file after a short think. Left to think freely, Inkling spent every one of
# 8,192 (and 32,768) tokens reasoning and wrote no code, so each model is asked to keep its reasoning short.
# Greedy decoding also made Inkling loop until the cap on some exercises; sampled at 1.0 it finished every one.
CODING_TOKENS = 16384
CODING_SETTINGS: dict[str, dict[str, object]] = {
    "small": {"temperature": 0, "chat_template_kwargs": {"enable_thinking": False}},  # Qwen3 switches thinking off this way
    "coder": {"temperature": 1.0, "reasoning_effort": "low"},  # Inkling
    "vision": {"temperature": 0},  # an Instruct model: no reasoning phase
}


def run(lab: Lab, results: LaneResults) -> None:
    memory_gb = _gpu_memory_gb()
    # The coder is Inkling 2 Mini (about 20 GB of weights plus a large KV cache) even in a dry run: 0.55 of an 80 GB H100.
    shares = {"small": 0.12, "coder": 0.55, "vision": 0.55}
    models = {"small": lab.models.small, "coder": lab.models.coder, "vision": lab.models.vision}
    ports = {"small": 8001, "coder": 8002, "vision": 8003}
    max_len = min(lab.max_model_len, 32768)
    with GpuSampler(results.raw / "gpu.csv"):
        servers = _start_sleepable(models, ports, shares, max_len, results)
        manager = _start_manager(servers, models, shares, memory_gb, lab, results)
        try:
            with MetricsScraper({"manager": MANAGER, **{role: server.url for role, server in servers.items()}}, results.raw / "metrics.jsonl"):
                if results.wants("manager"):
                    _s1_s2(lab, results)
                    _effort(lab, results)
                    _routing(lab, results)
                if results.wants("coding"):
                    _coding(lab, results, models)
                if not results.wants("manager"):
                    return
                day_manager = asyncio.run(_day(lab, mode="manager", targets={role: MANAGER for role in models}, models=None))
                results.save("e13_day_manager", "Compressed day through the GPU manager", day_manager, minutes=lab.day_minutes)
                results.save("e14_wake_latency", "Wake latency per role (GPU manager)", _wake_rows())
                decisions = httpx.get(f"{MANAGER}/decisions", headers=AUTH, timeout=10).json()["decisions"]
                results.save("s09_decisions", "Every GPU manager decision during the lane", decisions)
        finally:
            manager.terminate()
            for server in servers.values():
                server.stop()
        # Fixed placement: every model always awake with its own fixed slice of memory.
        fixed_shares = {"small": 0.08, "coder": 0.5, "vision": 0.35}
        fixed = {}
        try:
            for role in ("small", "coder", "vision"):
                fixed[role] = VllmServer(models[role], port=ports[role], log_dir=results.raw, name=f"fixed-{role}",
                                         args=["--max-model-len", str(max_len), "--gpu-memory-utilization", str(fixed_shares[role])]).start()
            day_fixed = asyncio.run(_day(lab, mode="fixed", targets={role: server.url for role, server in fixed.items()}, models=models))
            results.save("e13_day_fixed", "Compressed day with fixed placement", day_fixed, minutes=lab.day_minutes, shares=fixed_shares)
        finally:
            for server in fixed.values():
                server.stop()


def _gpu_memory_gb() -> float:
    output = subprocess.run(["nvidia-smi", "--query-gpu=memory.total", "--format=csv,noheader,nounits"], capture_output=True, text=True, check=True).stdout
    return float(output.splitlines()[0]) / 1024


def _start_sleepable(models: dict[str, str], ports: dict[str, int], shares: dict[str, float], max_len: int, results: LaneResults) -> dict[str, VllmServer]:
    servers: dict[str, VllmServer] = {}
    for role in ("small", "coder", "vision"):
        server = VllmServer(models[role], port=ports[role], log_dir=results.raw, name=f"sleepable-{role}",
                            args=["--max-model-len", str(max_len), "--gpu-memory-utilization", str(shares[role]), "--enable-sleep-mode"]).start()
        servers[role] = server
        results.note(f"{role} loaded in {server.startup_seconds:.0f}s")
        if role != "small":
            server.sleep(1)  # make room for the next one
    return servers


def _start_manager(servers: dict[str, VllmServer], models: dict[str, str], shares: dict[str, float], memory_gb: float, lab: Lab,
                   results: LaneResults) -> subprocess.Popen[bytes]:
    idle = 5 if lab.dry else 20
    config = {
        "gpus": [{"id": "gpu0", "memGb": memory_gb}],
        "leaseSeconds": 8 if lab.dry else 30,
        "roles": [
            {"role": "small", "url": servers["small"].url, "model": models["small"], "gpu": "gpu0", "memGb": shares["small"] * memory_gb, "minHot": True},
            {"role": "coder", "url": servers["coder"].url, "model": models["coder"], "gpu": "gpu0", "memGb": shares["coder"] * memory_gb,
             "priority": 1, "idleSeconds": idle, "fallback": ["small"]},
            {"role": "vision", "url": servers["vision"].url, "model": models["vision"], "gpu": "gpu0", "memGb": shares["vision"] * memory_gb,
             "priority": 0, "idleSeconds": idle, "fallback": ["small"]},
        ],
    }
    (results.raw / "gpu-manager-config.json").write_text(json.dumps(config, indent=2))
    env = {**os.environ, "PORT": str(MANAGER_PORT), "GPU_MANAGER_CONFIG": json.dumps(config), "GPU_MANAGER_TOKEN": MANAGER_TOKEN}
    process = subprocess.Popen(["bun", "src/main.ts"], cwd=GPU_MANAGER_DIR, env=env,
                               stdout=(results.raw / "gpu-manager.log").open("wb"), stderr=subprocess.STDOUT)
    for _ in range(60):
        try:
            if httpx.get(f"{MANAGER}/health", timeout=2).status_code == 200:
                return process
        except httpx.HTTPError:
            time.sleep(1)
    process.terminate()
    raise RuntimeError("The GPU manager did not start; see raw/gpu-manager.log")


def _ask(role: str, prompt: str, session: str | None = None, max_tokens: int = 64, extra: dict[str, object] | None = None) -> dict[str, object]:
    began = time.monotonic()
    response = httpx.post(f"{MANAGER}/v1/chat/completions", timeout=600, headers={**AUTH, **({"x-session-id": session} if session else {})},
                          json={"model": role, "max_tokens": max_tokens, "messages": [{"role": "user", "content": prompt}], **(extra or {})})
    return {"requested": role, "status": response.status_code, "served": response.headers.get("x-gpu-manager-role"),
            "woke": response.headers.get("x-gpu-manager-woke") == "true", "manager_wait_ms": float(response.headers.get("x-gpu-manager-waited-ms") or 0),
            "seconds": time.monotonic() - began, "body": response.json() if response.status_code == 200 else response.text}


def _s1_s2(lab: Lab, results: LaneResults) -> None:
    lease = 8 if lab.dry else 30
    idle = 5 if lab.dry else 20
    rows = []
    rows.append({"step": "coder session works", **_strip(_ask("coder", "Write a function that adds two numbers.", session="s1"))})
    time.sleep(lease + idle + 5)  # the session goes quiet; its lease runs out and the coder becomes idle
    rows.append({"step": "image request after the coder went idle", **_strip(_ask("vision", "Describe a red square."))})
    results.save("s01_vision_arrives", "Coder idle, vision arrives: the manager swaps them", rows)

    rows = [{"step": "coder session mid-run", **_strip(_ask("coder", "Start refactoring the parser.", session="s2"))}]
    rows.append({"step": "image request while the coder session holds its lease", **_strip(_ask("vision", "Describe a blue circle."))})
    results.save("s02_lease_protects", "An active coder session is never interrupted; vision falls back", rows)
    httpx.post(f"{MANAGER}/release", json={"session": "s2"}, headers=AUTH, timeout=10)


def _strip(row: dict[str, object]) -> dict[str, object]:
    return {key: value for key, value in row.items() if key != "body"}


def _gsm8k(count: int) -> list[tuple[str, str]]:
    from datasets import load_dataset

    data = load_dataset("openai/gsm8k", "main", split="test").select(range(count))
    return [(row["question"], row["answer"].split("####")[-1].strip().replace(",", "")) for row in data]


def _number(value: str) -> str:
    """"42.50" and "42.5" compare equal; "40" keeps its zero."""
    return value.rstrip("0").rstrip(".") if "." in value else value


def _final_number(text: str) -> str | None:
    numbers = re.findall(r"-?\d+(?:\.\d+)?", text.replace(",", ""))
    return _number(numbers[-1]) if numbers else None


def _effort(lab: Lab, results: LaneResults) -> None:
    """Same model, reasoning high vs low vs chosen per question (`reasoning_effort`; Qwen3 reads `enable_thinking`)."""
    questions = _gsm8k(lab.effort_questions)
    rows = []
    for policy in ("always_high", "always_low", "routed"):
        correct = 0
        seconds = 0.0
        tokens = 0
        for question, answer in questions:
            high = policy == "always_high" or (policy == "routed" and router.route(question).effort == "high")
            reply = _ask("coder", question + "\nGive the final answer as a number on the last line.", session="effort",
                         max_tokens=4096 if high else 1024,
                         extra={"reasoning_effort": "high" if high else "low", "chat_template_kwargs": {"enable_thinking": high}})
            body = reply["body"]
            if not isinstance(body, dict):
                continue
            text = str(body["choices"][0]["message"].get("content") or "")
            correct += int(_final_number(text) == _number(answer))
            seconds += float(reply["seconds"])
            tokens += int(body.get("usage", {}).get("completion_tokens", 0))
        rows.append({"policy": policy, "accuracy": correct / len(questions), "gpu_seconds": seconds, "completion_tokens": tokens, "questions": len(questions)})
    httpx.post(f"{MANAGER}/release", json={"session": "effort"}, headers=AUTH, timeout=10)
    results.save("e16_effort_routing", "Task success vs GPU time for reasoning-effort policies (stand-in router)", rows,
                 dataset="gsm8k test", model_role="coder")


def _routing(lab: Lab, results: LaneResults) -> None:
    """S4 mixed traffic and S11 a team that may not use the coder."""
    rows = []
    for team, allowed in (("engineering", frozenset({"small", "coder", "vision"})), ("interns", frozenset({"small", "vision"}))):
        for prompt, has_image, expected_role, _ in router.LABELLED:
            chosen = router.route(prompt, has_image=has_image, allowed=allowed)
            # The lab's vision model gets a text stand-in for the image; routing is what is measured here.
            reply = _ask(chosen.role, prompt, max_tokens=32)
            rows.append({"team": team, "prompt_kind": expected_role, "routed_to": chosen.role, "effort": chosen.effort, "reason": chosen.reason,
                         "served": reply["served"], "status": reply["status"], "forbidden": chosen.role not in allowed})
    forbidden = sum(1 for row in rows if row["forbidden"])
    results.save("s04_s11_routing", "Mixed traffic through the stand-in router, per team", rows, forbidden_routes=forbidden)


def _coding(lab: Lab, results: LaneResults, models: dict[str, str]) -> None:
    """#19 every model on the same graded exercises; #18 the routing policies priced from those runs."""
    chosen = polyglot.exercises(lab.polyglot_exercises)
    by_role: dict[str, list[dict[str, object]]] = {}
    capped: dict[str, list[bool]] = {role: [] for role in ("small", "coder", "vision")}
    for role in ("small", "coder", "vision"):
        def send(messages: list[dict[str, str]], role: str = role) -> tuple[str, float, int]:
            began = time.monotonic()
            response = httpx.post(f"{MANAGER}/v1/chat/completions", timeout=1800, headers={**AUTH, "x-session-id": f"coding-{role}"},
                                  json={"model": role, "max_tokens": CODING_TOKENS, "messages": messages, **CODING_SETTINGS[role]})
            response.raise_for_status()
            body = response.json()
            choice = body["choices"][0]
            capped[role].append(choice.get("finish_reason") == "length")
            return str(choice["message"].get("content") or ""), time.monotonic() - began, int(body.get("usage", {}).get("completion_tokens", 0))

        by_role[role] = polyglot.run_all(send, chosen, concurrency=4 if lab.dry else 8)
        httpx.post(f"{MANAGER}/release", json={"session": f"coding-{role}"}, headers=AUTH, timeout=10)
    comparison = []
    for role, rows in by_role.items():
        comparison.append({"role": role, "model": models[role], "exercises": len(rows),
                           "pass_1": sum(bool(row["pass_1"]) for row in rows) / len(rows),
                           "pass_2": sum(bool(row["pass_2"]) for row in rows) / len(rows),
                           "gpu_seconds": sum(float(row["seconds"]) for row in rows),
                           "completion_tokens": sum(int(row["completion_tokens"]) for row in rows),
                           "replies_cut_at_cap": sum(capped[role]) / max(1, len(capped[role]))})
    results.save("e19_model_comparison", "Aider polyglot (Python): solved within two tries, by model", comparison,
                 dataset="Aider-AI/polyglot-benchmark python", max_tokens=CODING_TOKENS, settings=CODING_SETTINGS, per_exercise=by_role)
    small = {str(row["exercise"]): row for row in by_role["small"]}
    coder = {str(row["exercise"]): row for row in by_role["coder"]}
    policies = []
    for policy in ("always_small", "always_coder", "small_then_coder"):
        solved, seconds = 0, 0.0
        for name in small:
            if policy == "always_small":
                solved += bool(small[name]["pass_2"])
                seconds += float(small[name]["seconds"])
            elif policy == "always_coder":
                solved += bool(coder[name]["pass_2"])
                seconds += float(coder[name]["seconds"])
            else:
                seconds += float(small[name]["seconds"])
                if small[name]["pass_2"]:
                    solved += 1
                else:
                    solved += bool(coder[name]["pass_2"])
                    seconds += float(coder[name]["seconds"])
        policies.append({"policy": policy, "solved": solved / len(small), "gpu_seconds": seconds,
                         "gpu_seconds_per_solved": seconds / solved if solved else None})
    results.save("e18_main_vs_coder", "Cost per solved coding task: small, coder, or small first", policies,
                 dataset="Aider-AI/polyglot-benchmark python", small=models["small"], coder=models["coder"])


def _wake_rows() -> list[dict[str, object]]:
    metrics = parse_prometheus(httpx.get(f"{MANAGER}/metrics", timeout=10).text)
    rows = []
    for role in ("small", "coder", "vision"):
        total = metrics.get(f'gpu_manager_wake_seconds_sum{{role="{role}"}}', 0.0)
        count = metrics.get(f'gpu_manager_wake_seconds_count{{role="{role}"}}', 0.0)
        rows.append({"role": role, "wakes": count, "mean_wake_seconds": total / count if count else None,
                     "swaps": metrics.get(f'gpu_manager_swaps_total{{role="{role}"}}')})
    return rows


def _rate(hour: float, kind: str) -> float:
    """Requests per real-time second at a given hour of the compressed day."""
    if kind == "batch":
        return 1.5 if hour >= 22 or hour < 6 else 0.0
    peak = max(0.0, 1 - abs(hour - 10) / 2.5) + max(0.0, 1 - abs(hour - 15) / 2.5)
    working = 0.15 if 8 <= hour < 19 else 0.0
    return (working + peak) * (2.0 if kind == "chat" else 0.6)


async def _day(lab: Lab, *, mode: str, targets: dict[str, str], models: dict[str, str] | None) -> list[dict[str, object]]:
    """Replay 24 hours in `day_minutes`: chat on small, coding on coder, OCR batch on vision at night."""
    seconds = lab.day_minutes * 60
    rng = random.Random(42)
    records: list[agent_client.Record] = []
    tasks: list[asyncio.Task[None]] = []
    began = time.monotonic()

    async def send(role: str, client: httpx.AsyncClient, hour: float) -> None:
        record = agent_client.Record(session=role, turn=0, started=time.monotonic() - began, extra={"role": role, "hour": round(hour, 2), "mode": mode})
        model = models[role] if models else role
        body = {"model": model, "max_tokens": 64, "messages": [{"role": "user", "content": agent_client.filler(300 if role != "coder" else 1500, rng.randint(0, 10**6))}]}
        await agent_client.stream_chat(client, targets[role], body, AUTH if mode == "manager" else {}, record)
        records.append(record)

    async with httpx.AsyncClient(limits=httpx.Limits(max_connections=500)) as client:
        step = 0.5
        elapsed = 0.0
        while elapsed < seconds:
            hour = elapsed / seconds * 24
            for role, kind in (("small", "chat"), ("coder", "code"), ("vision", "batch")):
                if rng.random() < _rate(hour, kind) * step:
                    tasks.append(asyncio.create_task(send(role, client, hour)))
            await asyncio.sleep(step)
            elapsed = time.monotonic() - began
        await asyncio.gather(*tasks)
    return agent_client.rows(records)
