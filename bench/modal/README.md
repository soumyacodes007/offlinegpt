# Inference lab on Modal

The code for the benchmark plan in
[`docs/self-hosted-inference-lab.md`](../../docs/self-hosted-inference-lab.md):
eight lanes that run in parallel on Modal, a GPU manager under test
(`platform/apps/gpu-manager`), a trace recorder for our own agent sessions
(`bench/traces/record.ts`), and a chart script.

**Status:** written and checked locally. Nothing has run on Modal yet, so start
with the dry run.

**Checked locally:**
- The Modal app loads.
- Lint passes.
- The router, checksum and AIPerf-summary parsing pass smoke tests.
- Charts draw from sample results.
- The GPU manager's tests pass.

## Before the paid hour

1. **Log in to Modal once:** `pip install modal`, then `modal token new`.
2. **Optional Hugging Face token**, needed only for Prompt Guard 2 in lane H:
   - `modal secret create huggingface HF_TOKEN=hf_...`
   - then set `LAB_HF_SECRET=1` on every `modal run`.
3. **Record our own agent traces** (token counts only, no text) and upload
   them:
   ```sh
   pnpm --filter @offlinegpt/bench record-trace --out ours.jsonl
   modal volume put lab-traces ours.jsonl ours.jsonl
   ```
   Every `*.jsonl` on `lab-traces` is replayed by lane B. To add AgentX,
   upload its trace there too.
4. **Download weights** (CPU only, nearly free):
   `modal run bench/modal/app.py::download`. Add `--dry` to fetch only the
   tiny models.
5. **Dry run** every lane on L4s with Qwen3-0.6B (a few dollars):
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
6. **Pin versions.** Copy the package versions from the dry run's
   `manifest.json` into `config.py` (`LAB_PIP`) and the image definitions in
   `app.py`.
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

## What each lane runs

| Lane | GPU | Built | Not built yet |
|---|---|---|---|
| A | H100 | #1 concurrency sweep, #2 prompt length, #3 KV vs sessions, #4 prefill budget under mixed load | — |
| B | H100 | #5 prefix cache on/off on traces, #7 tool pauses (dropped / LMCache / native offload), #14 cold vs wake, S3 KV across sleep | AgentX trace download (upload it to `lab-traces`) |
| C | H100 | #9 n-gram speculative decoding vs concurrency, #10 acceptance by task, #11 BF16/FP8/AWQ speed and memory, #20 quality heatmap (lm-eval: gsm8k, ifeval) | Draft-model (EAGLE) speculative decoding |
| D | L40S | GPU manager with 3 sleepable models: S1, S2, #16/S5 effort routing, S4/S11 routing per team, #13 compressed day (manager vs fixed placement), #14 wake latency, S9 decision log | #18, #19 (need a graded coding set and the journey specs pointed at the lab) |
| E | 3× L4 | #6 five balancing policies, S6 per-replica heatmap, #8 scale-out 1→3, #15/S7 kill a replica | S8 burst scale-up (needs the manager to drive the router) |
| F | 2× H100 | #12/S12 prefill/decode split over NIXL vs two replicas | — |
| G | L4 | #21 OCR by scan quality, #23 keyword/vector/hybrid of the **shipped** knowledge search (plus a lab-only rerank) on BEIR SciFact, #31 filtered retrieval through the shipped permission filter, #32 `cache_salt` timing, #39 OCR throughput, #40 embedding batch, #44 rerank depth | #22 drawings (needs real DXF files) |
| H | CPU | #17 router accuracy, #24 Presidio with Indian ID recognisers, #25 Prompt Guard 2 injection detection | — |

**Not in this code:**
- the month-2 lanes (M2: the big coder model; R: knowledge base, memory and
  retrieval at 10M chunks, #33–49);
- #26 and #30 (permission red-team and revocation timing), which run locally
  against the platform.

## Stand-ins, stated on every chart

- **Main model:** Qwen3-30B-A3B instead of Inkling 2 Mini, until its Hopper
  checkpoint and vLLM support are confirmed.
- **OCR model:** Qwen2.5-VL-3B instead of a 0.9B OCR model (PaddleOCR-VL or
  GLM-OCR), until their vLLM support is checked.
- **Router:** `lab/router.py` is a rule-based stand-in for the vLLM Semantic
  Router.
  - Its #17 accuracy is measured on the same examples its rules were written
    from, so that number is not meaningful until a held-out labelled set
    exists.
- **Reranker:** `BAAI/bge-reranker-v2-m3` instead of Qwen3-Reranker, because it
  loads directly as a cross-encoder.
- **OCR test pages:** synthetic scans of known text, so the ground truth is
  exact. They are not real government documents.

## Layout

```
bench/modal/
  app.py              Modal app: images, volumes, one function per lane, download, manifest
  config.py           models, GPUs, sweeps; dry=True shrinks everything
  lab/                vllm_proc (start/sleep/wake), recorders (metrics, nvidia-smi),
                      aiperf_run, agent_client (sessions, pauses, session ids),
                      router (stand-in), results (layout + manifest)
  lanes/              a_serving b_caching c_speed d_gpu_manager e_router f_pd g_docs h_cpu
  charts/make_charts.py
bench/traces/record.ts         OpenCode sessions -> Mooncake JSONL (numbers only)
platform/apps/gpu-manager/     the GPU manager lane D runs and we ship
platform/apps/control/scripts/knowledge-lab.ts   the shipped knowledge search, driven by lane G
```

Lane G's search runs were smoke-tested locally against `pgvector/pgvector:0.8.1-pg17`
with a small synthetic corpus; the SciFact numbers (recall, latency at 5k documents,
the GPU embedding and rerank steps) need the Modal run.
