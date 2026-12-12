"""Lane F (2x H100): prefill on one GPU, decode on the other (NIXL KV transfer).

#12 / S12 time between tokens for chat users while long prompts arrive:
    split prefill/decode vs two ordinary replicas on the same two GPUs.

The two-step call follows vLLM's disaggregated-serving example: ask the prefill server
for one token with `do_remote_decode`, then send its `kv_transfer_params` to the decode
server, which pulls the KV over NIXL and streams the answer.
"""

from __future__ import annotations

import asyncio
import itertools
import json
import threading
from typing import Any

import httpx

from config import Lab
from lab import agent_client
from lab.recorders import GpuSampler
from lab.results import LaneResults
from lab.vllm_proc import VllmServer

NIXL = ["--kv-transfer-config", json.dumps({"kv_connector": "NixlConnector", "kv_role": "kv_both"})]
# Modal's sandbox blocks UCX's default GPU-to-GPU paths ("Destination is unreachable"), so the KV moves over
# loopback TCP with CUDA copies. On a real server with NVLink or InfiniBand the split would transfer faster.
NIXL_ENV = {"UCX_TLS": "self,tcp,cuda_copy", "UCX_NET_DEVICES": "lo"}


def run(lab: Lab, results: LaneResults) -> None:
    model = lab.models.main
    max_len = min(lab.max_model_len, 32768)
    args = ["--max-model-len", str(max_len), "--gpu-memory-utilization", "0.9"]
    rows = []
    with GpuSampler(results.raw / "gpu.csv"):
        # Baseline: two ordinary replicas, requests alternate between them.
        pair = _start_pair(model, args, {}, results, "replica")
        try:
            cycle = itertools.cycle([server.url for server in pair])
            rows.append(_mixed_load("two_replicas", lambda: _plain(next(cycle)), model, max_len, lab))
        finally:
            for server in pair:
                server.stop()
        # Split: GPU0 prefills, GPU1 decodes.
        try:
            prefill, decode = _start_pair(model, [*args, *NIXL], NIXL_ENV, results, "pd", side_ports=(5600, 5601))
        except (RuntimeError, TimeoutError) as error:
            results.note(f"P/D servers did not start: {str(error).splitlines()[0]}")
            results.save("e12_pd_split", "Chat smoothness under long prompts: split vs replicas", rows, model=model)
            return
        try:
            rows.append(_mixed_load("prefill_decode_split", lambda: _two_step(prefill.url, decode.url), model, max_len, lab))
        finally:
            prefill.stop()
            decode.stop()
    results.save("e12_pd_split", "Chat smoothness under long prompts: split vs replicas", rows, model=model,
                 transport="NIXL over loopback TCP (Modal blocks UCX GPU paths); NVLink would be faster")


def _start_pair(model: str, args: list[str], env: dict[str, str], results: LaneResults, name: str,
                side_ports: tuple[int, int] | None = None) -> list[VllmServer]:
    servers = []
    for index in range(2):
        server_env = {**env, **({"VLLM_NIXL_SIDE_CHANNEL_PORT": str(side_ports[index])} if side_ports else {})}
        servers.append(VllmServer(model, port=8100 + index, gpus=str(index), args=args, env=server_env, log_dir=results.raw, name=f"{name}-{index}"))
    threads = [threading.Thread(target=server.start) for server in servers]
    for thread in threads:
        thread.start()
    for thread in threads:
        thread.join()
    for server in servers:
        if server.startup_seconds is None:
            raise RuntimeError(f"{server.name} did not start:\n{server.tail()}")
    return servers


def _plain(url: str) -> agent_client.Send:
    return agent_client.to_url(url)


def _two_step(prefill_url: str, decode_url: str) -> agent_client.Send:
    async def send(client: httpx.AsyncClient, body: dict[str, Any], headers: dict[str, str], record: agent_client.Record) -> str:
        first = {**body, "stream": False, "max_tokens": 1, "kv_transfer_params": {
            "do_remote_decode": True, "do_remote_prefill": False, "remote_engine_id": None,
            "remote_block_ids": None, "remote_host": None, "remote_port": None}}
        first.pop("stream_options", None)
        response = await client.post(f"{prefill_url}/v1/chat/completions", json=first, headers=headers, timeout=600)
        if response.status_code != 200:
            record.status = f"prefill http {response.status_code}"
            return ""
        params = response.json().get("kv_transfer_params")
        return await agent_client.stream_chat(client, decode_url, {**body, "kv_transfer_params": params}, headers, record)
    return send


def _mixed_load(setup: str, sender: Any, model: str, max_len: int, lab: Lab) -> dict[str, Any]:
    """Chat users stream answers while long prompts keep arriving; report chat smoothness."""

    async def main() -> tuple[list[agent_client.Record], list[agent_client.Record]]:
        chats = [{"model": model, "max_tokens": 200, "ignore_eos": True,
                  "messages": [{"role": "user", "content": agent_client.filler(400, index)}]} for index in range(lab.requests_per_point * 4)]
        longs = [{"model": model, "max_tokens": 8, "messages": [{"role": "user", "content": agent_client.filler(max_len - 1024, 50_000 + index)}]}
                 for index in range(4 if not lab.dry else 1)]

        async def dispatch(client: httpx.AsyncClient, body: dict[str, Any], _headers: dict[str, str], record: agent_client.Record) -> str:
            return await sender()(client, body, {}, record)

        chat_task = asyncio.create_task(agent_client.run_flat(dispatch, chats, concurrency=16 if not lab.dry else 4))
        long_task = asyncio.create_task(agent_client.run_flat(dispatch, longs, concurrency=1))
        return await chat_task, await long_task

    chats, longs = asyncio.run(main())
    gaps = [(record.total - record.ttft) / max(1, (record.completion_tokens or 1) - 1)
            for record in chats if record.total is not None and record.ttft is not None]
    return {
        "setup": setup,
        "chat_time_between_tokens_p50_ms": _ms(agent_client.percentile(gaps, 50)),
        "chat_time_between_tokens_p99_ms": _ms(agent_client.percentile(gaps, 99)),
        "chat_ttft_p99_ms": _ms(agent_client.percentile([record.ttft for record in chats if record.ttft is not None], 99)),
        "long_prompt_ttft_p50_s": agent_client.percentile([record.ttft for record in longs if record.ttft is not None], 50),
        "errors": sum(1 for record in [*chats, *longs] if record.status != "ok"),
    }


def _ms(seconds: float | None) -> float | None:
    return None if seconds is None else seconds * 1000
