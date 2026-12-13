"""Lane A (1x H100, main model): how many users, how long a prompt, what KV memory allows.

#1 concurrency sweep, #2 prompt length, #3 context size vs concurrent sessions,
#4 batched-token budget under mixed load (a long prompt stalling everyone else).
#0 tool calls through vLLM's tool-call parser, as the deployment serves the model.
"""

from __future__ import annotations

import asyncio
import threading

from config import Lab
from lab import agent_client, aiperf_run
from lab.recorders import GpuSampler, MetricsScraper
from lab.results import LaneResults
from lab.vllm_proc import VllmServer


def run(lab: Lab, results: LaneResults) -> None:
    tool_calls(lab, results)
    model = lab.models.main
    base_args = ["--max-model-len", str(lab.max_model_len), "--gpu-memory-utilization", "0.9"]
    with GpuSampler(results.raw / "gpu.csv"), VllmServer(model, args=base_args, log_dir=results.raw) as server, \
            MetricsScraper({"vllm": server.url}, results.raw / "metrics.jsonl"):
        results.note(f"main model ready in {server.startup_seconds:.0f}s")

        # #1: throughput vs latency as users are added.
        sweep = []
        for concurrency in lab.concurrency_sweep:
            result = aiperf_run.run(f"c{concurrency}", url=server.url, model=model, out_dir=results.raw / "e1",
                                    args=aiperf_run.synthetic(2000, 256, concurrency=concurrency,
                                                              requests=max(lab.requests_per_point, concurrency * 4)))
            sweep.append({"concurrency": concurrency, **aiperf_run.headline(result)})
        results.save("e01_concurrency", "Latency vs throughput as concurrency grows", sweep, model=model,
                     input_tokens=2000, output_tokens=256)

        # #2: prefill cost of long agent contexts, one user at a time.
        lengths = []
        for length in lab.prompt_lengths:
            if length + 128 > lab.max_model_len:
                continue
            result = aiperf_run.run(f"len{length}", url=server.url, model=model, out_dir=results.raw / "e2",
                                    args=aiperf_run.synthetic(length, 64, concurrency=1, requests=max(4, lab.requests_per_point // 4)))
            lengths.append({"input_tokens": length, **aiperf_run.headline(result)})
        results.save("e02_prompt_length", "Time to first token vs prompt length", lengths, model=model)

        # #3: KV memory decides how many full-length agent sessions fit at once.
        capacity = server.kv_capacity()
        kv_tokens = capacity["kv_cache_tokens"]
        rows = [{"context_tokens": context, "sessions_that_fit": (kv_tokens or 0) / context}
                for context in (4096, 8192, 16384, 32768, 65536, 131072, 262144)]
        results.save("e03_kv_sessions", "Concurrent sessions that fit in KV memory, by context size", rows, model=model, **capacity)

    # #4: a long prompt arriving during chat traffic, with a small vs large prefill budget per step.
    rows = []
    for budget in (2048, 16384):
        args = [*base_args, "--max-num-batched-tokens", str(budget)]
        with VllmServer(model, args=args, log_dir=results.raw, name=f"vllm-budget{budget}") as server:
            chat_result: dict[str, object] = {}

            def chat_load() -> None:
                chat_result.update(aiperf_run.run(f"chat-budget{budget}", url=server.url, model=model, out_dir=results.raw / "e4",
                                                  args=aiperf_run.synthetic(500, 200, concurrency=16, requests=lab.requests_per_point * 4)))

            thread = threading.Thread(target=chat_load)
            thread.start()
            long_prompts = [{"model": model, "max_tokens": 16, "messages": [{"role": "user", "content": agent_client.filler(min(lab.max_model_len - 512, 30000), seed)}]}
                            for seed in range(3)]
            long_records = asyncio.run(agent_client.run_flat(agent_client.to_url(server.url), long_prompts, concurrency=1))
            thread.join()
            rows.append({
                "max_num_batched_tokens": budget,
                "chat_itl_p50_ms": aiperf_run.stat(chat_result, "inter_token_latency", "p50"),
                "chat_itl_p99_ms": aiperf_run.stat(chat_result, "inter_token_latency", "p99"),
                "chat_ttft_p99_ms": aiperf_run.stat(chat_result, "time_to_first_token", "p99"),
                "long_prompt_ttft_s": agent_client.percentile([record.ttft for record in long_records], 50),
            })
    results.save("e04_prefill_budget", "Chat smoothness while a long prompt is prefilled", rows, model=model,
                 note="vLLM always chunks prefill; the per-step token budget is the knob that trades long-prompt speed for chat smoothness.")



# The served flags a deployment uses for tool calls (packaging/platform: MODEL_TOOL_PARSER).
TOOL_PARSER = {"thinkingmachines/Inkling-2-Mini": "inkling"}
SEARCH_TOOL = {"type": "function", "function": {
    "name": "search_knowledge", "description": "Search the organization's knowledge base.",
    "parameters": {"type": "object", "properties": {"query": {"type": "string"}}, "required": ["query"]}}}
TOOL_PROMPTS = [
    "What does our travel policy say about daily allowance? Look it up.",
    "Find the latest circular on leave encashment.",
    "हमारी नीति में चिकित्सा प्रतिपूर्ति की सीमा क्या है? ज्ञानकोष में खोजें।",
    "Search the knowledge base for the tender process for transformer oil.",
    "Look up who approves purchase orders above 10 lakh.",
]


def tool_calls(lab: Lab, results: LaneResults) -> None:
    """#0 the agent depends on tool calls: does vLLM turn the model's calls into OpenAI `tool_calls`?"""
    import json

    from lab.vllm_proc import chat

    model = lab.models.main
    parser = TOOL_PARSER.get(model, "hermes")
    args = ["--max-model-len", "32768", "--gpu-memory-utilization", "0.9", "--enable-auto-tool-choice", "--tool-call-parser", parser]
    try:
        server = VllmServer(model, args=args, log_dir=results.raw, name="vllm-tools").start()
    except (RuntimeError, TimeoutError) as error:
        results.save("e00_tool_calls", "Tool calls through vLLM's parser", [], model=model, parser=parser,
                     failed=f"vLLM did not start with --tool-call-parser {parser}: {str(error).splitlines()[0]}")
        return
    rows = []
    try:
        for prompt in TOOL_PROMPTS:
            body = chat(server.url, model, [{"role": "user", "content": prompt}], max_tokens=2048, extra={"tools": [SEARCH_TOOL]})
            message = body["choices"][0]["message"]
            calls = message.get("tool_calls") or []
            valid = False
            for call in calls:
                try:
                    valid = call["function"]["name"] == "search_knowledge" and bool(json.loads(call["function"]["arguments"]).get("query"))
                except (KeyError, ValueError):
                    valid = False
            rows.append({"prompt": prompt, "tool_calls": len(calls), "valid_call": valid, "content": str(message.get("content") or "")[:200]})
    finally:
        server.stop()
    results.save("e00_tool_calls", "Tool calls through vLLM's parser", rows, model=model, parser=parser,
                 valid_rate=sum(row["valid_call"] for row in rows) / len(rows))
