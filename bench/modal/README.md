# Inference lab on Modal

The code for the benchmark plan in
[`docs/self-hosted-inference-lab.md`](../../docs/self-hosted-inference-lab.md):
eight lanes that run in parallel on Modal, a GPU manager under test
(`platform/apps/gpu-manager`), a trace recorder for our own agent sessions
(`bench/traces/record.ts`), and a chart script.

**Status:** the full run finished on Hugging Face Jobs (run `20261213-031958-hf`).
Its report, charts and data are in
[`bench/results/20261213-031958-hf/`](../results/20261213-031958-hf/REPORT.md).
Lane F did not run: neither Modal nor HF Jobs lets two GPUs reach each other.

**Main model:** Inkling 2 Mini (`thinkingmachines/Inkling-2-Mini`), served from
vLLM's nightly image as its recipe requires. Every dataset is public and is
fetched inside Modal at run time; none is committed (see `DATASETS` in
`config.py`).

**Checked locally:**
- The Modal app loads.
- Lint passes.
- The router, checksum and AIPerf-summary parsing pass smoke tests.
- Charts draw from sample results.
- The GPU manager's tests pass.

## Before the paid hour

1. **Log in to Modal once:** `pip install modal`, then `modal token new`.
   If Modal says image builder 2024.10 is no longer supported, set
   `MODAL_IMAGE_BUILDER_VERSION=2025.06` on every `modal run` (or raise the
   workspace default in Modal's settings).
2. **Optional Hugging Face token**, needed only for Prompt Guard 2 in lane H:
   - `modal secret create huggingface HF_TOKEN=hf_...`
   - then set `LAB_HF_SECRET=1` on every `modal run`.
   - Prompt Guard is gated: accept Meta's license on its Hugging Face page with
     the same account, or `download` skips it (403) and lane H reports only
     the public detector.
3. **Optional: record our own agent traces** (token counts only, no text) and
   upload them. Lane B always replays Moonshot's public tool-agent trace
   (Mooncake); our own traces are added next to it.
   ```sh
   pnpm --filter @offlinegpt/bench record-trace --out ours.jsonl
   modal volume put lab-traces ours.jsonl ours.jsonl
   ```
4. **Download weights** (CPU only, nearly free):
   `modal run bench/modal/app.py::download`. Add `--dry` to fetch only the
   tiny models.
5. **Dry run** every lane with small sweeps and data (about $4: L40S for the
   lanes that load Inkling 2 Mini, which a dry run keeps because its
   architecture is new; Qwen3-0.6B stands in for every other model):
   ```sh
   modal run bench/modal/app.py --dry
   ```
   Fix whatever breaks. The dry run is where these first-time checks happen:
   - AIPerf flag names;
   - vLLM metric names;
   - the LMCache, offload and NIXL connector names;
   - vllm-router's CLI and session-header handling;
   - the `/sleep` and `/wake_up` endpoints;
   - Postgres start-up in lane G.
   - Inkling 2 Mini on the nightly image: its `inkling` reasoning and tool-call
     parsers (lane A's #0 checks tool calls), DSpark drafting, sleep mode, and
     LMCache and NIXL with its looped layers.
6. **Pin versions.** Copy the package versions from the dry run's
   `manifest.json` into `config.py` (`LAB_PIP`), and pin `VLLM_IMAGE` to the
   nightly image's digest.
7. **Check Modal limits:** confirm your workspace's GPU concurrency limit
   (the plan assumes 10) and current prices.

## The paid run

```sh
modal run bench/modal/app.py                    # all lanes in parallel
modal run bench/modal/app.py --lanes a,b,e      # or a subset
modal volume get lab-results <run-id> ./lab-results/<run-id>
python bench/modal/charts/make_charts.py ./lab-results/<run-id>
```

If money runs short, drop lane F first, then the quality half of lane C.

## Or on Hugging Face Jobs (paid with HF credits)

`bench/hf/launch.py` runs the same lanes, one job per lane, in the same vLLM image.
HF has no H100, so an H200 runs in its place. Each job saves to a private bucket
on your account every five minutes, so a job that times out still keeps what it
measured.

```sh
export HF_TOKEN=hf_...                                   # job.write + repo.write
python bench/hf/launch.py --lanes a,b,c,d,e,g            # lane H needs no GPU: run it on Modal
python bench/hf/launch.py --status <run-id>
python bench/hf/launch.py --lanes g --parts search --run-id <run-id>   # re-run part of a lane
python bench/hf/launch.py --collect <run-id>             # -> lab-results/<run-id>
python bench/modal/charts/make_charts.py lab-results/<run-id>
python bench/modal/charts/make_report.py lab-results/<run-id>          # REPORT.md (+ FINDINGS.md on top)
```

Lanes with parts: C has `spec`, `speed` and `quality`; D has `manager` and
`coding`; G has `ocr` and `search` (search reads the OCR text that `ocr` saved).
To publish a run, copy its folder without `raw/` to `bench/results/<run-id>/`.

## What each lane runs

| Lane | GPU | Built | Data | Not built yet |
|---|---|---|---|---|
| A | H100 | #0 tool calls through vLLM's parser, #1 concurrency sweep, #2 prompt length up to 250K, #3 KV vs sessions, #4 prefill budget under mixed load | Generated prompts | — |
| B | H100 | #5 prefix cache on/off on traces, #7 tool pauses (dropped / LMCache / native offload), #14 cold vs wake, S3 KV across sleep | `valeriol29/mooncake-traces` (tool-agent), plus our own traces if uploaded | — |
| C | H100 | #9 DSpark speculative decoding vs concurrency, #10 acceptance by task, #11 BF16/FP8/AWQ speed and memory (Qwen3-8B: Inkling ships one format), #20 quality heatmap (lm-eval: gsm8k, ifeval) | ShareGPT (AIPerf), GSM8K, IFEval | — |
| D | L40S | GPU manager with 3 sleepable models (Qwen3-0.6B, Inkling 2 Mini as coder, Qwen3-VL-8B): S1, S2, #16/S5 effort routing, S4/S11 routing per team, #13 compressed day, #14 wake latency, S9 decision log, **#18 cost per solved coding task, #19 model comparison** | GSM8K; Aider polyglot (34 Python exercises, pinned commit, graded by their tests) | — |
| E | 3× L4 | #6 five balancing policies, S6 per-replica heatmap, #8 scale-out 1→3, #15/S7 kill a replica | Generated agent sessions | S8 burst scale-up |
| F | 2× H100 | #12/S12 prefill/decode split over NIXL vs two replicas | Generated prompts | — |
| G | L40S | #21 OCR, **Tesseract (shipped) vs Inkling 2 Mini**, on real Hindi and English scans, #23 the **shipped** search end to end on Hindi government page scans (scan → OCR → search) and on SciFact, #31 filtered retrieval, #32 `cache_salt`, #39 OCR throughput, #40 embedding batch, #44 rerank depth, **#45 Hindi RAG answers** (right answer, right passage, NOT FOUND when there is none), **#46 circulars RAG** (refuses off-topic questions, names the right circular, never relies on a replaced one) | `sarvamai/indic-ocr-bench`, `hyperbots-inc/synthetic-hindi-business-documents`, `jinaai/hindi-gov-vqa_beir`, `BeIR/scifact`, `ai4bharat/IndicQA` (Hindi), `opnsrcntrbtrian/sebi-circulars` | #22 drawings (needs real DXF files) |
| H | CPU | #17 router accuracy on held-out prompts, #24 Indian ID detection (precision, recall, hard negatives), #25 injection detection | `vllm-sr/router-signal-suite` (held-out domain sets), `Pranshurs/ylemis-india-pii-benchmark`, `somukandula/maskara-indian-pii-200k`, `deepset/prompt-injections` | — |

**Not in this code:**
- the month-2 lanes (M2: the big coder model; R: knowledge base, memory and
  retrieval at 10M chunks, #33–49);
- #26 and #30 (permission red-team and revocation timing), which run locally
  against the platform.

## Stand-ins, stated on every chart

- **Router:** `lab/router.py` is a rule-based stand-in for the vLLM Semantic
  Router. #17 now scores it on the router suite's held-out domain sets
  (computer science → coder, everything else → small). Checked locally on
  2026-12-12: 100% on the 20 examples its rules were written from, about 60% on
  held-out prompts (50% is a coin flip).
- **Reranker:** `BAAI/bge-reranker-v2-m3` instead of Qwen3-Reranker, because it
  loads directly as a cross-encoder.
- **Injection detector:** `protectai/deberta-v3-base-prompt-injection-v2` (public).
  Prompt Guard 2 is gated, so it runs only with an HF token that has access.
- **Business-document OCR truth** is in the generator's reading order; #21 also
  reports word recall, which ignores order.
- **RAG answers (#45, #46):** the shipped hybrid search picks the top 5 passages,
  shown to Inkling the way the MCP `search_knowledge` tool prints them (replaced
  documents last and labelled). The lab loads each document as one section and
  cuts long circulars at 4,000 characters. The circulars set's labels are seeded,
  not yet reviewed by people, so #46 is indicative. Loaders and scoring were
  checked locally on 2026-12-13 against the real files with perfect and wrong
  replies; the model's answers need the Modal run.

## Layout

```
bench/modal/
  app.py              Modal app: images, volumes, one function per lane, download, manifest
  config.py           models, GPUs, sweeps; dry=True shrinks everything
  lab/                vllm_proc (start/sleep/wake), recorders (metrics, nvidia-smi),
                      aiperf_run, agent_client (sessions, pauses, session ids),
                      router (stand-in), rag (RAG loaders and scoring), results (layout + manifest)
  lanes/              a_serving b_caching c_speed d_gpu_manager e_router f_pd g_docs h_cpu
  charts/make_charts.py   one PNG per experiment
  charts/make_report.py   REPORT.md: setup, every experiment's numbers and chart, what did not run
bench/hf/                      launch.py (HF Jobs launcher, status, collect) and job.sh (one lane in a job)
bench/results/<run-id>/        published runs: REPORT.md, FINDINGS.md, charts/, one JSON per experiment
bench/traces/record.ts         OpenCode sessions -> Mooncake JSONL (numbers only)
platform/apps/gpu-manager/     the GPU manager lane D runs and we ship
platform/apps/control/scripts/knowledge-lab.ts   the shipped knowledge search, driven by lane G
```

Lane G's search runs were smoke-tested locally against `pgvector/pgvector:0.8.1-pg17`
with a small synthetic corpus before the full run.
