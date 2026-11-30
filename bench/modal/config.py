"""Everything a lane needs to know: models, GPUs, sweeps. One place to change for a run.

`dry=True` swaps every model for Qwen3-0.6B and shrinks every sweep, so all lanes
can be checked end to end on one cheap L4 before the paid hour.
"""

from __future__ import annotations

from dataclasses import dataclass, field

# Pinned. Change only together with a fresh dry run (metric names and flags move between versions).
VLLM_VERSION = "0.11.0"
# Installed unpinned on purpose until the dry run: the manifest records the exact
# versions that ran, then pin them here (see README, "Before the paid hour").
LAB_PIP = ["aiperf", "lmcache", "vllm-router", "lm-eval[api,ifeval]", "httpx", "numpy"]

TINY = "Qwen/Qwen3-0.6B"


@dataclass(frozen=True)
class Models:
    # Stand-in for Inkling 2 Mini (also an MoE with ~3B active parameters). Swap in the
    # real main model once its Hopper checkpoint and vLLM support are confirmed.
    main: str = "Qwen/Qwen3-30B-A3B-Instruct-2507"
    small: str = "Qwen/Qwen3-0.6B"
    coder: str = "Qwen/Qwen3-8B-FP8"
    vision: str = "Qwen/Qwen3-VL-8B-Instruct-FP8"
    replica: str = "Qwen/Qwen3-4B-Instruct-2507"
    quant_bf16: str = "Qwen/Qwen3-8B"
    quant_fp8: str = "Qwen/Qwen3-8B-FP8"
    quant_awq: str = "Qwen/Qwen3-8B-AWQ"
    # Plan wants a 0.9B OCR model (PaddleOCR-VL / GLM-OCR); this one is known to run on
    # vLLM 0.11. Swap after checking the OCR model's vLLM support.
    ocr: str = "Qwen/Qwen2.5-VL-3B-Instruct"
    embedding: str = "Qwen/Qwen3-Embedding-0.6B"
    reranker: str = "BAAI/bge-reranker-v2-m3"
    prompt_guard: str = "meta-llama/Llama-Prompt-Guard-2-22M"  # gated: needs HF_TOKEN

    def all(self) -> list[str]:
        return sorted({value for value in self.__dict__.values()})


@dataclass(frozen=True)
class Lab:
    dry: bool
    models: Models
    max_model_len: int
    concurrency_sweep: list[int]
    prompt_lengths: list[int]
    requests_per_point: int
    pauses_seconds: list[int]
    spec_concurrency: list[int]
    quality_tasks: list[str]
    quality_limit: int
    sessions: int
    turns: int
    day_minutes: float
    effort_questions: int
    retrieval_queries: int
    ocr_pages: int
    kill_after_seconds: int
    router_policies: list[str] = field(default_factory=lambda: ["round_robin", "random", "power_of_two", "cache_aware", "consistent_hash"])


def lab(dry: bool) -> Lab:
    if dry:
        tiny = Models(main=TINY, small=TINY, coder=TINY, vision=TINY, replica=TINY, quant_bf16=TINY, quant_fp8=TINY, quant_awq=TINY,
                      ocr="Qwen/Qwen2.5-VL-3B-Instruct", embedding="Qwen/Qwen3-Embedding-0.6B", reranker="BAAI/bge-reranker-v2-m3")
        return Lab(dry=True, models=tiny, max_model_len=4096, concurrency_sweep=[1, 4], prompt_lengths=[512, 2048],
                   requests_per_point=8, pauses_seconds=[2], spec_concurrency=[1, 4], quality_tasks=["gsm8k"], quality_limit=10,
                   sessions=3, turns=3, day_minutes=2, effort_questions=5, retrieval_queries=20, ocr_pages=3, kill_after_seconds=10,
                   router_policies=["round_robin", "consistent_hash"])
    return Lab(dry=False, models=Models(), max_model_len=32768, concurrency_sweep=[1, 2, 4, 8, 16, 32, 64, 128, 256],
               prompt_lengths=[1024, 2048, 4096, 8192, 16384, 30000], requests_per_point=32, pauses_seconds=[5, 30, 120],
               spec_concurrency=[1, 4, 16, 64], quality_tasks=["gsm8k", "ifeval"], quality_limit=250, sessions=20, turns=8,
               day_minutes=30, effort_questions=100, retrieval_queries=300, ocr_pages=40, kill_after_seconds=60)


# Modal GPU per lane. Dry runs override every lane to "L4" (E keeps three, F two).
LANE_GPU = {
    "a": "H100",
    "b": "H100",
    "c": "H100",
    "d": "L40S",
    "e": "L4:3",
    "f": "H100:2",
    "g": "L4",
    "h": None,  # CPU only
}
DRY_GPU = {"e": "L4:3", "f": "L4:2", "h": None}
LANE_MINUTES = {"a": 55, "b": 55, "c": 55, "d": 55, "e": 55, "f": 25, "g": 35, "h": 40}
