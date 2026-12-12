"""Everything a lane needs to know: models, GPUs, sweeps, datasets. One place to change for a run.

`dry=True` keeps Inkling 2 Mini (a new architecture, so the dry run has to load it) but
swaps every other model for Qwen3-0.6B and shrinks every sweep and dataset, so all lanes
can be checked end to end on cheap GPUs before the paid hour.
"""

from __future__ import annotations

from dataclasses import dataclass, field

# Inkling 2 Mini needs vLLM >= 0.35, which is only on the nightly image so far
# (recipes.vllm.ai/thinkingmachines/Inkling-2-Mini). The manifest records the exact
# vLLM version the image had; pin the image digest here after the dry run.
VLLM_IMAGE = "vllm/vllm-openai:nightly"
# Installed unpinned on purpose until the dry run: the manifest records the exact
# versions that ran, then pin them here (see README, "Before the paid hour").
LAB_PIP = ["aiperf", "lmcache", "vllm-router", "lm-eval[api,ifeval]", "httpx", "numpy"]

TINY = "Qwen/Qwen3-0.6B"
INKLING_MINI = "thinkingmachines/Inkling-2-Mini"

# Extra `vllm serve` flags a model always needs, from its vLLM recipe.
MODEL_ARGS: dict[str, list[str]] = {
    INKLING_MINI: ["--reasoning-parser", "inkling"],
}
# Inkling 2 Mini's own draft head (DSpark), as its recipe serves it.
INKLING_SPEC = {"method": "dspark", "num_speculative_tokens": 7, "draft_sample_method": "probabilistic"}

# Public data, fetched inside Modal at run time and never committed (some of it may not be redistributed).
DATASETS = {
    # Lane B #5: Moonshot's production traces (token counts and prefix hashes only), the tool-agent slice.
    "traces": ("valeriol29/mooncake-traces", "toolagent"),
    # Lane G #21: human-checked OCR crops in 23 Indian languages; English and Hindi are used.
    "ocr_blocks": ("sarvamai/indic-ocr-bench", "small_representative"),
    # Lane G #21: Hindi and bilingual invoices, bills and receipts, clean and as carbon copies and photocopies.
    "ocr_documents": ("hyperbots-inc/synthetic-hindi-business-documents", "test"),
    # Lane G #23: page images of public Hindi government documents with Hindi questions (scan -> OCR -> search).
    "hindi_gov": ("jinaai/hindi-gov-vqa_beir", "test"),
    # Lane G #23, #31, #40, #44: English baseline.
    "scifact": ("BeIR/scifact", "test"),
    # Lane G #45: expert-written Hindi reading questions, about a third with no answer in the passage (CC BY 4.0).
    "rag_hindi": ("ai4bharat/IndicQA", "data/indicqa.hi.json"),
    # Lane G #46: Indian market-regulator circulars with replacement links, and questions incl. ones to refuse (CC BY 4.0).
    "rag_circulars": ("opnsrcntrbtrian/sebi-circulars", "eval/eval.jsonl,corpus/corpus.parquet"),
    # Lane H #17: held-out domain sets of the vLLM Semantic Router's signal suite (rows it never trains on).
    "router": ("vllm-sr/router-signal-suite", "text/arena-expert/domain/hold-arena-expert.jsonl,text/mmlu-pro/domain/hold-mmlu-pro.jsonl"),
    # Lane H #24: Indian PII with hard negatives (ID-like numbers that are not IDs).
    "pii": ("Pranshurs/ylemis-india-pii-benchmark", "test"),
    # Lane H #24: hand-curated real-world Indian text.
    "pii_real": ("somukandula/maskara-indian-pii-200k", "real_world_eval"),
    # Lane H #25.
    "injections": ("deepset/prompt-injections", "test"),
    # Lane D #16 and lane C #20.
    "gsm8k": ("openai/gsm8k", "test"),
}
# Lane D #18, #19: the 34 Python exercises of Aider's polyglot benchmark, graded by their unit tests.
POLYGLOT_REPO = "https://github.com/Aider-AI/polyglot-benchmark"
POLYGLOT_COMMIT = "7e0611e77b54e2dea774cdc0aa00cf9f7ed6144f"


@dataclass(frozen=True)
class Models:
    main: str = INKLING_MINI
    small: str = "Qwen/Qwen3-0.6B"
    # One Inkling 2 Mini serves both chat-heavy and coding work in a deployment; lane D still
    # needs a second large model to swap with, so vision stays a separate model.
    coder: str = INKLING_MINI
    vision: str = "Qwen/Qwen3-VL-8B-Instruct-FP8"
    # Lane E measures the balancer, not the model: three copies of a 4B fit the cheap L4s.
    replica: str = "Qwen/Qwen3-4B-Instruct-2507"
    # #11 / #20 compare weight formats; Inkling 2 Mini ships in one format only.
    quant_bf16: str = "Qwen/Qwen3-8B"
    quant_fp8: str = "Qwen/Qwen3-8B-FP8"
    quant_awq: str = "Qwen/Qwen3-8B-AWQ"
    ocr: str = INKLING_MINI
    embedding: str = "Qwen/Qwen3-Embedding-0.6B"
    reranker: str = "BAAI/bge-reranker-v2-m3"
    # Public prompt-injection classifier; Prompt Guard 2 also runs when an HF token with access is set.
    injection: str = "protectai/deberta-v3-base-prompt-injection-v2"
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
    rag_questions: int
    ocr_pages: int
    gov_pages: int
    trace_requests: int
    polyglot_exercises: int
    router_examples: int
    pii_examples: int
    kill_after_seconds: int
    router_policies: list[str] = field(default_factory=lambda: ["round_robin", "random", "power_of_two", "cache_aware", "consistent_hash"])


def lab(dry: bool) -> Lab:
    if dry:
        tiny = Models(small=TINY, vision=TINY, replica=TINY, quant_bf16=TINY, quant_fp8=TINY, quant_awq=TINY)
        return Lab(dry=True, models=tiny, max_model_len=8192, concurrency_sweep=[1, 4], prompt_lengths=[512, 2048],
                   requests_per_point=8, pauses_seconds=[2], spec_concurrency=[1, 4], quality_tasks=["gsm8k"], quality_limit=10,
                   sessions=3, turns=3, day_minutes=2, effort_questions=5, retrieval_queries=20, rag_questions=20, ocr_pages=4, gov_pages=12,
                   trace_requests=30, polyglot_exercises=3, router_examples=40, pii_examples=200, kill_after_seconds=10,
                   router_policies=["round_robin", "consistent_hash"])
    # On H100 the Inkling recipe caps context at 262,144 tokens.
    return Lab(dry=False, models=Models(), max_model_len=262144, concurrency_sweep=[1, 2, 4, 8, 16, 32, 64, 128, 256],
               prompt_lengths=[1024, 4096, 16384, 32768, 65536, 131072, 250000], requests_per_point=32, pauses_seconds=[5, 30, 120],
               spec_concurrency=[1, 4, 16, 64], quality_tasks=["gsm8k", "ifeval"], quality_limit=250, sessions=20, turns=8,
               day_minutes=30, effort_questions=100, retrieval_queries=300, rag_questions=300, ocr_pages=60, gov_pages=337, trace_requests=600,
               polyglot_exercises=34, router_examples=1000, pii_examples=10000, kill_after_seconds=60)


# Modal GPU per lane. Lanes that load Inkling 2 Mini (about 20 GB of weights) need more than an L4's 24 GB.
LANE_GPU = {
    "a": "H100",
    "b": "H100",
    "c": "H100",
    "d": "H100",  # Inkling 2 Mini as the coder needs about 30 GB with its KV cache, beside two other models
    "e": "L4:3",
    "f": "H100:2",
    "g": "L40S",
    "h": None,  # CPU only
}
DRY_GPU = {"a": "L40S", "b": "L40S", "c": "L40S", "d": "H100", "e": "L4:3", "f": "L40S:2", "g": "L40S", "h": None}
LANE_MINUTES = {"a": 60, "b": 55, "c": 55, "d": 70, "e": 55, "f": 25, "g": 70, "h": 40}
