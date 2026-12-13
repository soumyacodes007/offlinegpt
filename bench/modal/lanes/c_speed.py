"""Lane C (1x H100): what speculative decoding and quantization buy, and where they stop.

#9  speculative decoding (Inkling 2 Mini's own DSpark draft head) vs concurrency, on real ShareGPT
    text: random tokens are accepted almost never (speedup crossing 1.0x; S10 reads the switch point off it)
#10 draft acceptance by task type (code, prose, JSON)
#11 BF16 / FP8 / AWQ: throughput and memory
#20 the same three formats on quality tasks (lm-eval-harness), as a task x format heatmap
"""

from __future__ import annotations

import json
import shutil
import subprocess

from config import INKLING_SPEC, Lab
from lab import aiperf_run
from lab.recorders import GpuSampler, metric_sum, read_metrics
from lab.results import LaneResults
from lab.vllm_proc import VllmServer, chat

# The draft method Inkling 2 Mini's recipe serves with; other models fall back to n-gram drafting.
def _spec(model: str) -> list[str]:
    config = INKLING_SPEC if "Inkling" in model else {"method": "ngram", "num_speculative_tokens": 4, "prompt_lookup_max": 4}
    return ["--speculative-config", json.dumps(config)]

# #20 grades the format models (Qwen3) with thinking off: left on, it used lm-eval's whole answer budget
# (256 tokens for GSM8K) thinking, and the scores measured the cut-off, not the weights.
THINKING_OFF = ["--default-chat-template-kwargs", json.dumps({"enable_thinking": False})]
# The headline metric of each lm-eval task (its results also hold counts such as sample_len).
QUALITY_METRIC = {"gsm8k": "exact_match,flexible-extract", "ifeval": "prompt_level_strict_acc,none"}

TASK_PROMPTS = {
    "code": ["Rewrite this function with type hints and docstrings:\n\ndef total(items):\n    s = 0\n    for i in items:\n        s += i['price'] * i['qty']\n    return s\n",
             "Write a Python function that parses 'key=value;key=value' strings into a dict, then show three tests."],
    "prose": ["Write a short note to staff explaining the new leave policy in plain language.",
              "Summarise why regular pump maintenance matters for a water utility."],
    "json": ["Return a JSON array of 15 objects with fields id, name, department, clearance for fictional employees.",
             "Return JSON describing a purchase order with 10 line items: sku, description, qty, unit_price, total."],
}


def run(lab: Lab, results: LaneResults) -> None:
    base = ["--max-model-len", str(min(lab.max_model_len, 16384)), "--gpu-memory-utilization", "0.9"]
    with GpuSampler(results.raw / "gpu.csv"):
        if results.wants("spec"):
            _speculative(lab, results, base)
        if results.wants("speed") or results.wants("quality"):
            _formats(lab, results, base)


def _speculative(lab: Lab, results: LaneResults, base: list[str]) -> None:
    model = lab.models.main
    rows = []
    acceptance = []
    method = "dspark" if "Inkling" in model else "ngram"
    for setting, args in (("off", base), (method, [*base, *_spec(model)])):
        with VllmServer(model, args=args, log_dir=results.raw, name=f"vllm-spec-{setting}") as server:
            for concurrency in lab.spec_concurrency:
                result = aiperf_run.run(f"spec-{setting}-c{concurrency}", url=server.url, model=model, out_dir=results.raw / "e9",
                                        args=aiperf_run.sharegpt(concurrency=concurrency, requests=max(lab.requests_per_point, concurrency * 2)))
                rows.append({"speculative": setting, "concurrency": concurrency, **aiperf_run.headline(result)})
            if setting != "off":
                for task, prompts in TASK_PROMPTS.items():
                    before = read_metrics(server.url)
                    for prompt in prompts:
                        chat(server.url, model, [{"role": "user", "content": prompt}], max_tokens=400)
                    after = read_metrics(server.url)
                    accepted = metric_sum(after, "vllm:spec_decode_num_accepted_tokens_total") - metric_sum(before, "vllm:spec_decode_num_accepted_tokens_total")
                    drafted = metric_sum(after, "vllm:spec_decode_num_draft_tokens_total") - metric_sum(before, "vllm:spec_decode_num_draft_tokens_total")
                    acceptance.append({"task": task, "accepted": accepted, "drafted": drafted, "acceptance_rate": accepted / drafted if drafted else None})
    results.save("e09_spec_decode", "Speculative decoding speedup by concurrency", rows, model=model, method=method, data="ShareGPT (AIPerf public dataset)")
    results.save("e10_draft_acceptance", "Draft tokens accepted, by kind of task", acceptance, model=model, method=method)


def _formats(lab: Lab, results: LaneResults, base: list[str]) -> None:
    formats = {"bf16": lab.models.quant_bf16, "fp8": lab.models.quant_fp8, "awq": lab.models.quant_awq}
    speed = []
    quality = []
    for name, model in formats.items():
        try:
            server = VllmServer(model, args=[*base, *THINKING_OFF], log_dir=results.raw, name=f"vllm-format-{name}").start()
        except (RuntimeError, TimeoutError) as error:
            results.note(f"#11 {name} could not start: {str(error).splitlines()[0]}")
            continue
        try:
            if results.wants("speed"):
                result = aiperf_run.run(f"format-{name}", url=server.url, model=model, out_dir=results.raw / "e11",
                                        args=aiperf_run.synthetic(1000, 256, concurrency=32 if not lab.dry else 4, requests=lab.requests_per_point * 2))
                speed.append({"format": name, "model": model, **server.kv_capacity(), **aiperf_run.headline(result)})
            if results.wants("quality"):
                for task in lab.quality_tasks:
                    quality.append({"format": name, "model": model, "task": task, "score": _lm_eval(server.url, model, task, lab, results)})
        finally:
            server.stop()
    if results.wants("speed"):
        results.save("e11_formats_speed", "Throughput and memory by weight format", speed)
    if results.wants("quality"):
        results.save("e20_formats_quality", "Accuracy by task and weight format", quality, limit_per_task=lab.quality_limit,
                     metrics=QUALITY_METRIC, thinking="off")


def _lm_eval(url: str, model: str, task: str, lab: Lab, results: LaneResults) -> float | None:
    out = results.raw / "e20" / f"{model.replace('/', '_')}-{task}"
    shutil.rmtree(out, ignore_errors=True)  # a re-run must not read an earlier run's results file
    out.mkdir(parents=True)
    command = ["lm_eval", "--model", "local-chat-completions", "--tasks", task, "--limit", str(lab.quality_limit),
               "--apply_chat_template", "--output_path", str(out),
               "--model_args", f"model={model},base_url={url}/v1/chat/completions,num_concurrent=32,max_retries=3,tokenized_requests=False"]
    log = out / "lm_eval.log"
    with log.open("w") as handle:
        completed = subprocess.run(command, stdout=handle, stderr=subprocess.STDOUT, check=False, timeout=3600)
    if completed.returncode != 0:
        results.note(f"lm_eval {task} on {model} failed; see {log}")
        return None
    for path in out.rglob("results*.json"):
        score = json.loads(path.read_text()).get("results", {}).get(task, {}).get(QUALITY_METRIC[task])
        if isinstance(score, (int, float)):
            return float(score)
    return None
