"""Lane B (1x H100, main model): agents resend their prompt, so caching decides latency.

#5  prefix cache on vs off, replaying real agent traces (hero chart)
#7  tool pauses: is the session's KV still there when the tool returns?
    dropped vs LMCache in CPU RAM vs vLLM's own CPU offload
#14 start-up from cold vs waking from sleep level 1 and 2
S3  the KV survives putting the model to sleep, with LMCache
"""

from __future__ import annotations

import asyncio
import contextlib
import json
import subprocess
import time
from collections.abc import Iterator
from pathlib import Path

import httpx

from config import Lab
from lab import agent_client, aiperf_run
from lab.recorders import GpuSampler, MetricsScraper, metric_sum, read_metrics
from lab.results import LaneResults
from lab.vllm_proc import VllmServer

# LMCache in its current form: its own server process holds the KV in CPU memory and vLLM reaches it through
# LMCache's LMCacheMPConnector (vLLM's in-process LMCache adapter targets an LMCache layout that no longer exists).
LMCACHE = ["--kv-transfer-config", json.dumps({"kv_connector": "LMCacheMPConnector", "kv_role": "kv_both"})]
LMCACHE_GB = 96
LMCACHE_START_SECONDS = 30
# vLLM's built-in CPU offload (OffloadingConnector), 96 GiB of host memory (as much as LMCache gets): #7 sends more
# than a GPU of KV through it, and a smaller CPU tier would evict the paused agent too.
NATIVE_OFFLOAD = ["--kv-transfer-config", json.dumps({"kv_connector": "OffloadingConnector", "kv_role": "kv_both",
                                                       "kv_connector_extra_config": {"cpu_bytes_to_use": 96 * 1024**3}})]


STAND_IN_SUFFIX = "_qwen3_8b"
# #7: the other users' prompts must outgrow the GPU's KV memory, or the paused agent's KV is never evicted
# (8 prompts of 20K tokens fit in an H200 many times over). Sized from what the server reports.
MAX_NOISE_PROMPTS = 120
# #7 gives the GPU a fixed 16 GiB of KV, so the other users' prompts overflow it while everything still fits in
# the 96 GiB CPU tier: the test then asks only "evicted vs kept on the CPU", whatever the GPU's size.
PAUSE_KV = ["--kv-cache-memory-bytes", str(16 * 1024**3)]
# LMCache's connector refuses --kv-cache-memory-bytes and --num-gpu-blocks-override (it sizes the cache
# from measured memory), so its setups get a GPU memory share instead: the weights the plain setup loaded,
# the same 16 GiB of KV, and room for activations. Uncapped, registering Inkling's cache timed out.
LMCACHE_KV_GIB = 16
# LMCache needs a sliding window shorter than its chunk to be a whole number of vLLM blocks, and Inkling
# has a 4-token window group that vLLM gives 16-token blocks; try blocks of 4 so the window divides.
INKLING_LMCACHE_ARGS = ["--block-size", "4"]
LMCACHE_HEADROOM_GIB = 10


def _gpu_gib() -> float:
    out = subprocess.run(["nvidia-smi", "--query-gpu=memory.total", "--format=csv,noheader,nounits", "-i", "0"],
                         capture_output=True, text=True, check=True).stdout
    return float(out.split()[0]) / 1024


def _lmcache_budget(weights_gib: float | None) -> list[str]:
    """--gpu-memory-utilization for an LMCache setup, from the weights a plain setup of the same model loaded."""
    share = ((weights_gib or 0) + LMCACHE_KV_GIB + LMCACHE_HEADROOM_GIB) / _gpu_gib()
    return ["--gpu-memory-utilization", f"{min(0.9, share):.3f}"]


def run(lab: Lab, results: LaneResults, traces: dict[str, Path]) -> None:
    model = lab.models.main
    base = ["--max-model-len", str(lab.max_model_len), "--gpu-memory-utilization", "0.9"]
    with GpuSampler(results.raw / "gpu.csv"):
        if results.wants("main"):
            _prefix_cache(lab, results, traces, model, base)
            _wake_times(lab, results, model, base)
            _kv_survives_sleep(lab, results, model, base)
        if results.wants("pauses"):
            # 32K context: the tool-pause test's fixed 16 GiB KV budget cannot hold one 262K-token request.
            short = ["--max-model-len", str(min(lab.max_model_len, 32768)), "--gpu-memory-utilization", "0.9"]
            _tool_pauses(lab, results, model, short, lmcache_args=INKLING_LMCACHE_ARGS)
            _kv_survives_sleep(lab, results, model, short, lmcache_args=INKLING_LMCACHE_ARGS)
        if results.wants("lmcache"):
            # The same two tests on a standard dense model, saved under their own names next to Inkling's.
            stand_in = lab.models.quant_bf16
            stand_base = ["--max-model-len", str(min(lab.max_model_len, 40960)), "--gpu-memory-utilization", "0.9"]
            _tool_pauses(lab, results, stand_in, stand_base, suffix=STAND_IN_SUFFIX)
            _kv_survives_sleep(lab, results, stand_in, stand_base, suffix=STAND_IN_SUFFIX)


def _prefix_cache(lab: Lab, results: LaneResults, traces: dict[str, Path], model: str, base: list[str]) -> None:
    if not traces:
        results.skip("e05_prefix_cache", "No traces on the volume; run `record-trace` and upload it (README).")
        return
    rows = []
    for setting, args in (("on", base), ("off", [*base, "--no-enable-prefix-caching"])):
        with VllmServer(model, args=args, log_dir=results.raw, name=f"vllm-prefix-{setting}") as server, \
                MetricsScraper({"vllm": server.url}, results.raw / f"metrics-prefix-{setting}.jsonl"):
            for name, path in traces.items():
                before = read_metrics(server.url)
                result = aiperf_run.run(f"{name}-cache-{setting}", url=server.url, model=model, out_dir=results.raw / "e5",
                                        args=aiperf_run.trace(str(path), concurrency=8 if not lab.dry else 2))
                after = read_metrics(server.url)
                hits = metric_sum(after, "vllm:prefix_cache_hits_total") - metric_sum(before, "vllm:prefix_cache_hits_total")
                queries = metric_sum(after, "vllm:prefix_cache_queries_total") - metric_sum(before, "vllm:prefix_cache_queries_total")
                rows.append({"trace": name, "prefix_cache": setting, "cache_hit_rate": hits / queries if queries else None,
                             **aiperf_run.headline(result)})
    results.save("e05_prefix_cache", "Agent trace replay with the prefix cache on and off", rows, model=model,
                 per_step="raw/e5/*/ per-request records give time to first token per step")


def _tool_pauses(lab: Lab, results: LaneResults, model: str, base: list[str], suffix: str = "", lmcache_args: list[str] | None = None) -> None:
    """One agent pauses for a tool while other traffic fills the GPU's KV memory; how slow is its next turn?"""
    rows = []
    setups = (("dropped", [*base, *PAUSE_KV], False), ("lmcache_cpu", [*base, *LMCACHE], True),
              ("native_offload", [*base, *PAUSE_KV, *NATIVE_OFFLOAD], False))
    context = min(20000, lab.max_model_len // 2)
    weights_gib: float | None = None
    for setup, args, lmcache in setups:
        if lmcache:
            if weights_gib is None:
                results.note(f"#7 {setup}{suffix} skipped: the dropped setup reported no weight size to budget from")
                continue
            args = [*args, *_lmcache_budget(weights_gib), *(lmcache_args or [])]
        stack = contextlib.ExitStack()
        try:
            if lmcache:
                stack.enter_context(_lmcache_server(results, f"pause{suffix}"))
            server = VllmServer(model, args=args, log_dir=results.raw, name=f"vllm-pause-{setup}{suffix}").start()
        except (RuntimeError, TimeoutError) as error:
            stack.close()
            results.note(f"#7 {setup}{suffix} could not start: {str(error).splitlines()[0]}")
            continue
        try:
            kv_tokens = server.kv_capacity()["kv_cache_tokens"] or 0
            if setup == "dropped":
                weights_gib = server.kv_capacity()["weights_gib"]
            noise = min(MAX_NOISE_PROMPTS, int(kv_tokens // context) + 2) if not lab.dry else 2
            for pause in lab.pauses_seconds:
                rows.append({"setup": setup, "pause_s": pause, "noise_prompts": noise, "gpu_kv_tokens": kv_tokens,
                             **asyncio.run(_pause_once(server.url, model, context, pause, noise))})
        finally:
            server.stop()
            stack.close()
    results.save(f"e07_tool_pause{suffix}", "Time to first token after a tool pause, by where the KV waited", rows, model=model,
                 context_tokens=context)


async def _pause_once(url: str, model: str, context: int, pause: int, noise_prompts: int) -> dict[str, float | None]:
    send = agent_client.to_url(url)
    history = [{"role": "user", "content": agent_client.filler(context, pause)}]
    first = agent_client.Record(session="agent", turn=0, started=0)
    async with httpx.AsyncClient() as client:
        answer = await send(client, {"model": model, "messages": history, "max_tokens": 32}, {}, first)
        history += [{"role": "assistant", "content": answer or "ok"}, {"role": "user", "content": "The tool finished. Continue."}]
        # Other users' long prompts push the agent's KV out of GPU memory during the pause.
        noise = [{"model": model, "max_tokens": 1, "messages": [{"role": "user", "content": agent_client.filler(context, 10_000 + pause * 1_000 + index)}]}
                 for index in range(noise_prompts)]
        filler_task = asyncio.create_task(agent_client.run_flat(send, noise, concurrency=4))
        await asyncio.sleep(pause)
        await filler_task
        second = agent_client.Record(session="agent", turn=1, started=0)
        await send(client, {"model": model, "messages": history, "max_tokens": 32}, {}, second)
    return {"first_turn_ttft_s": first.ttft, "after_pause_ttft_s": second.ttft}


def _wake_times(lab: Lab, results: LaneResults, model: str, base: list[str]) -> None:
    rows = []
    server = VllmServer(model, args=[*base, "--enable-sleep-mode"], log_dir=results.raw, name="vllm-sleep").start()
    try:
        rows.append({"start": "cold (process start to healthy)", "seconds": server.startup_seconds})
        for level in (1, 2):
            server.sleep(level)
            began = time.monotonic()
            server.wake()
            if level == 2:
                # Level 2 dropped the weights; they must be loaded again before serving.
                _reload_weights(server)
            record = asyncio.run(agent_client.run_flat(agent_client.to_url(server.url),
                                                       [{"model": model, "max_tokens": 8, "messages": [{"role": "user", "content": "hi"}]}], concurrency=1))[0]
            rows.append({"start": f"wake from sleep level {level} to first token", "seconds": time.monotonic() - began,
                         "first_request_ttft_s": record.ttft, "status": record.status})
    finally:
        server.stop()
    results.save("e14_wake_times", "Cold start vs waking from sleep", rows, model=model)


def _reload_weights(server: VllmServer) -> None:
    response = httpx.post(f"{server.url}/collective_rpc", json={"method": "reload_weights"}, timeout=1800)
    if response.status_code >= 400:
        print(f"reload_weights answered {response.status_code}; level-2 wake may fail (check the vLLM version)", flush=True)


def _kv_survives_sleep(lab: Lab, results: LaneResults, model: str, base: list[str], suffix: str = "", lmcache_args: list[str] | None = None) -> None:
    rows = []
    context = min(16000, lab.max_model_len // 2)
    weights_gib: float | None = None
    for setup, args, lmcache in (("no_lmcache", base, False), ("lmcache", [*base, *LMCACHE], True)):
        if lmcache:
            if weights_gib is None:
                results.note(f"S3 {setup}{suffix} skipped: the plain setup reported no weight size to budget from")
                continue
            args = [*args, *_lmcache_budget(weights_gib), *(lmcache_args or [])]
        stack = contextlib.ExitStack()
        try:
            if lmcache:
                stack.enter_context(_lmcache_server(results, f"s3{suffix}"))
            server = VllmServer(model, args=[*args, "--enable-sleep-mode"], log_dir=results.raw, name=f"vllm-s3-{setup}{suffix}").start()
        except (RuntimeError, TimeoutError) as error:
            stack.close()
            results.note(f"S3 {setup}{suffix} could not start: {str(error).splitlines()[0]}")
            continue
        try:
            if not lmcache:
                weights_gib = server.kv_capacity()["weights_gib"]
            body = {"model": model, "max_tokens": 16, "messages": [{"role": "user", "content": agent_client.filler(context, 7)}]}
            send = agent_client.to_url(server.url)
            before = asyncio.run(agent_client.run_flat(send, [body], concurrency=1))[0]
            server.sleep(1)
            server.wake()
            after = asyncio.run(agent_client.run_flat(send, [body], concurrency=1))[0]
            rows.append({"setup": setup, "ttft_before_sleep_s": before.ttft, "ttft_after_wake_s": after.ttft})
        finally:
            server.stop()
            stack.close()
    results.save(f"s03_kv_survives_sleep{suffix}", "Same prompt before and after a sleep/wake cycle", rows, model=model, context_tokens=context)


@contextlib.contextmanager
def _lmcache_server(results: LaneResults, name: str) -> Iterator[None]:
    """LMCache's server (default port 5555, where LMCacheMPConnector looks), with LMCACHE_GB of CPU memory."""
    with (results.raw / f"lmcache-server-{name}.log").open("wb") as log:
        process = subprocess.Popen(["lmcache", "server", "--l1-size-gb", str(LMCACHE_GB), "--eviction-policy", "LRU"], stdout=log, stderr=subprocess.STDOUT)
        try:
            time.sleep(LMCACHE_START_SECONDS)
            if process.poll() is not None:
                raise RuntimeError(f"lmcache server exited with code {process.returncode}; see {log.name}")
            yield
        finally:
            process.terminate()
            try:
                process.wait(timeout=30)
            except subprocess.TimeoutExpired:
                process.kill()
