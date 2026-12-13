# Inference lab results: run `20261213-031958-hf`

## Findings

Inkling 2 Mini (`thinkingmachines/Inkling-2-Mini`) on vLLM nightly, run on Hugging Face Jobs
(H200 in place of H100, L40S, 4x L4) with public data only. Every number below is in the
sections that follow, with its chart and the JSON it came from.

### Serving (lane A, H200)

- One user: first token in **102 ms**, 154 output tokens/s. At 256 users: **2,503 tokens/s** in
  total, but the slowest 1% wait 17.3 s for a first token. Past 64 users, throughput grows slowly
  and tail latency grows fast.
- Prompt length: 1K tokens -> 89 ms to first token, 32K -> 1.4 s, 131K -> 9.3 s, 250K -> **27 s**.
- KV memory holds **4.5 sessions at the full 262K context**, 36 at 32K, 286 at 4K.
- A 16,384-token prefill budget beats 2,048: chat stays as smooth (10.3 vs 11.7 ms p99 between
  tokens) and long prompts start sooner.
- Tool calls through vLLM's `inkling` parser: 5 of 5 valid, including a Hindi request.

### Caching (lane B, H200)

- Replaying the public Mooncake tool-agent trace, the prefix cache cuts median first-token time
  from **293 ms to 173 ms** (29% of prompt tokens hit the cache).
- Tool pauses: when other users push a paused agent's KV out of the GPU, its next turn recomputes
  the whole 20K-token prompt (**1.65 s**). vLLM's native CPU offload brings it back in
  **0.19 s**, 8.7x faster, after 5, 30 or 120 s pauses alike (Qwen3-8B stand-in with a 16 GiB GPU
  KV budget). Inkling with the same 16 GiB budget (33K tokens): recompute after eviction costs
  **0.79 s**; native offload brings it back in **0.15 s** after a 30 s pause and **0.10 s** after
  120 s. After a 5 s pause it is 2.2 s, because the other users' prompts are still running.
- Cold start takes **64 s**; waking from sleep level 1 takes 0.96 s and level 2 takes 3.8 s.
- LMCache, run as its own server (vLLM's in-process LMCache adapters no longer match LMCache
  0.5.8), matches native offload on the stand-in: **0.19 s** after a pause vs 1.66 s to
  recompute. It adds nothing over native offload, and it did not bring a prompt back after a
  sleep/wake cycle. With Inkling, LMCache only loads on 4-token vLLM blocks (Inkling has a
  4-token sliding-window group that must divide into blocks), and then serves nothing back: a
  0.0% LMCache hit rate for the whole run, and no gain after sleep/wake. Native offload is the
  one to ship.

### Prefill / decode split (lane F, 2x H200 in one job)

- Splitting prefill (GPU 0) from decode (GPU 1) over NIXL keeps chat smooth while 31K-token
  prompts arrive: the slowest 1% of gaps between tokens are **9.7 ms vs 18.5 ms** for two ordinary
  replicas on the same GPUs, with no errors. (First-token times are not compared: for the split
  the clock starts after the prefill step.)
- It ran on HF Jobs, not on Modal: Modal's sandbox blocks the GPU-to-GPU transport NIXL needs.

### Speed (lane C, H200)

- Inkling's own DSpark draft head speeds decoding up at every load tested: **1.8x at 1 user**
  (280 vs 156 tokens/s), 1.5x at 4, 1.3x at 16, 1.04x at 64.
- Drafts are accepted most on code (35%), then JSON (26%), then prose (16%).
- Weight formats (Qwen3-8B stand-in, since Inkling ships one format): FP8 is fastest
  (4,084 vs 3,431 tokens/s for BF16) at 58% of the weight memory; AWQ is smallest (5.8 GiB) but
  no faster than BF16.
- Quality holds in FP8: GSM8K 82.8% (BF16) vs **83.2% (FP8)** vs 82.8% (AWQ); IFEval strict
  81.6% vs 82.0% vs **78.8%**. AWQ is the only format that loses quality (3 points on following
  instructions). Graded with thinking off, 250 questions per task.

### Several models on one GPU (lane D, H200)

- A compressed 30-minute working day through the GPU manager: **2,187 requests, 0 errors**,
  median first token 28 ms (fixed placement: 26 ms). The manager woke the coder 14 times
  (0.49 s mean) and the vision model 4 times (0.31 s).
- It swaps an idle coder for an arriving vision request, and it never sleeps a coder that is
  mid-session (the vision request falls back instead).
- Reasoning effort on 100 GSM8K questions: always high 97% at 260 GPU-s, always low **97% at
  133 GPU-s**, routed per question 98% at 176 GPU-s. Low effort is enough for this task.
- Coding (Aider polyglot, 34 Python exercises, two tries with test feedback): **Inkling solves
  44%** (12% first try), Qwen3-VL-8B 9%, Qwen3-0.6B 0%. "Small model first" never pays off,
  because the small model solves nothing.
- Inkling must be asked for **low reasoning effort** to code: left free, it spent all of 8K and
  even 32K tokens thinking and wrote no code. Greedy decoding also made it loop; it is sampled
  at temperature 1.0 here.

### Routing across replicas (lane E, 4x L4, Qwen3-4B stand-in)

- Consistent hashing on the session keeps **90% of prompt tokens in cache** vs 77-79% for
  round-robin, random, power-of-two and cache-aware, and has the best tail (0.50 s p99 vs
  1.2-9.6 s).
- Killing one of three replicas mid-run: the router's circuit breaker opens at once and only
  **2 of 320 requests fail** (the ones in flight on the dead replica). But the two survivors run
  out of KV memory (about 80K tokens each on an L4, roughly five long sessions): their cache
  fills to 80-96%, requests queue, and **median first token goes from 0.3 s to about 20 s for
  four minutes** until sessions end. Failover works; capacity needs one replica's worth of
  headroom (N+1) to make it invisible. After the run the gateway learned to read each server's
  vLLM queue and answer "busy, retry in 5 s" at once when it is full, instead of a silent 20 s
  wait (same branch); it adds no capacity.

### Documents: OCR, search and RAG (lane G, L40S)

- OCR accuracy (1 - character error rate): Inkling beats Tesseract on business documents,
  most on degraded copies (**85% vs 60%** on carbon duplicates), and on English text blocks
  (97% vs 95%). On Hindi text blocks they tie (84% vs 85%). Tesseract is **25x faster** on CPU
  (386 vs 16 pages/minute on the GPU).
- Shipped knowledge search on SciFact (5,183 documents): vector and hybrid find the right
  document in the top 10 **83%** of the time; a lab-only reranker lifts it to 86%. Reranking
  the top 20 is as good as the top 100 at a quarter of the time (240 ms vs 1.1 s per query).
- On OCR'd Hindi government pages, the top 10 holds the right page 24-25% of the time (30%
  with the reranker); scan quality, not search, is the ceiling.
- **Keyword search is broken for real questions.** The shipped `websearch_to_tsquery` requires
  every word of the question to appear, so it finds 2% on SciFact and 0% on Hindi, and
  "hybrid" adds nothing over vector. **Fixed after the run** (branch
  `fix/knowledge-search-and-failover`): any shared word makes a candidate, rare words count for
  more, and keyword ranks count half in the fusion. Re-run through the same lab script on the
  same SciFact embeddings: keyword **2% -> 75%**, hybrid **83% -> 86%** in the top 10.
- The permission filter holds up: with access narrowed to 1% of documents, search still finds
  **99.8%** of what an exact search finds, at 9 ms median.
- Permission-scoped caching (`cache_salt`) isolates users: a cached prompt answers in 57 ms
  for its owner, while another permission group gets no speed-up (309 ms, same as cold).
- Hindi RAG (IndicQA, 204 answerable + 96 unanswerable questions): the right passage is in the
  top 5 for 79%; Inkling answers **83% correctly when it gets the passage** (67% overall),
  cites it 96% of the time, and says NOT FOUND for 64% of unanswerable questions.
- Regulator circulars RAG (56 questions, 728 circulars, 368 of them replaced by a newer one):
  the right circular is found 96% of the time and cited 89%; the answer has the required facts
  84% of the time; it refuses 91% of questions it should refuse; it **never cites a replaced
  circular**.
- Drawings (40 seeded synthetic plates; no public DXF set has known dimensions): parsing the DXF
  gets **every dimension in 16 ms**. Without the DXF, Inkling reading the whole sheet gets 95% of
  sheets exactly right (91% when the text prints small), about 1 s each. Cutting the sheet into
  four tiles finds every value but adds numbers cut at tile edges, so only 82.5% of sheets come
  out exactly right, at twice the time. Use the DXF when it exists; otherwise the whole sheet.

### CPU (lane H)

- Stand-in semantic router on held-out prompts: 60% routed to the expected role.
- Indian IDs with Presidio: PAN, GSTIN and Aadhaar all at 100% precision and recall on the
  benchmark set. On the curated real-world set, PAN recall is 71%. Aadhaar recall reads 8%,
  but only 108 of that set's 1,000 "Aadhaar" numbers pass the Verhoeff checksum real ones
  carry; the detector requires it and finds **78 of those 108 (72%)**. Its misses are
  formats like `UID:` prefixes.
- Prompt injection (protectai DeBERTa v3, CPU): catches 37% of attacks with no false alarms,
  123 ms median.

### What did not run, and stand-ins

- **LMCache with Inkling (#7, S3)**: the rows exist (with 4-token vLLM blocks), but LMCache
  served no tokens back, so they measure vLLM's own cache; see lane B.
- **Prompt Guard 2 (#25)**: gated by Meta's license and left out by choice; only the protectai
  classifier ran.
- Stand-ins, stated on each chart: H200 for H100; Qwen3-8B for the weight-format tests and the
  tool-pause test; Qwen3-4B for the replica tests; a stand-in router where the semantic router
  is not wired; synthetic plates for the drawings test.

### Fixed during the run

The first pass produced invalid numbers in several places, each fixed in code and re-run:
coding (Inkling spent its budget reasoning), weight-format quality (the parser read the
question count, and Qwen3 thought past lm-eval's 256-token budget), search (an 8,192-token
reranker input hit the job's time limit), the replica-kill test (sessions outgrew the context
window, so refused requests looked like failover errors), the tool-pause test (other users'
prompts never filled the GPU, so nothing was evicted), and lane F (a UCX setting written for
Modal left NIXL without a usable transport).

## Setup

- vLLM image: `vllm/vllm-openai:nightly`
- packages: vllm 0.35.0rc1.dev866+gc6a0f5563, aiperf 0.15.0, torch 2.14.0+cu132, transformers 5.24.1, datasets 5.2.0, lmcache 0.5.8, httpx 0.29.0, numpy 2.4.6
- models: main `thinkingmachines/Inkling-2-Mini`, small `Qwen/Qwen3-0.6B`, coder `thinkingmachines/Inkling-2-Mini`, vision `Qwen/Qwen3-VL-8B-Instruct-FP8`, replica `Qwen/Qwen3-4B-Instruct-2507`, quant_bf16 `Qwen/Qwen3-8B`, quant_fp8 `Qwen/Qwen3-8B-FP8`, quant_awq `Qwen/Qwen3-8B-AWQ`, ocr `thinkingmachines/Inkling-2-Mini`, embedding `Qwen/Qwen3-Embedding-0.6B`, reranker `BAAI/bge-reranker-v2-m3`, injection `protectai/deberta-v3-base-prompt-injection-v2`, prompt_guard `meta-llama/Llama-Prompt-Guard-2-22M`

| lane | what | GPU | minutes | notes |
|---|---|---|---|---|
| a | Serving Inkling 2 Mini | 1x NVIDIA H200 | 23.74 | main model ready in 64s |
| b (lmcache, pauses re-run) | Caching | 1x NVIDIA H200 | 41.19 | #7 lmcache_cpu could not start: vllm-pause-lmcache_cpu exited with code 1; see /results/20261213-031958-hf/b/raw/vllm-pause-lmcache_cpu.log:; S3 lmcache could not start: vllm-s3-lmcache exited with code 1; see /results/20261213-031958-hf/b/raw/vllm-s3-lmcache.log: |
| b (pauses re-run) | Caching | 1x NVIDIA H200 | 17.61 |  |
| b | Caching | 1x NVIDIA H200 | 27.93 | #7 lmcache_cpu could not start: vllm-pause-lmcache_cpu exited with code 1; see /results/20261213-031958-hf/b/raw/vllm-pause-lmcache_cpu.log:; S3 lmcache could not start: vllm-s3-lmcache exited with code 1; see /results/20261213-031958-hf/b/raw/vllm-s3-lmcache.log: |
| c (quality re-run) | Speed: speculative decoding and weight formats | 1x NVIDIA H200 | 10.46 |  |
| c | Speed: speculative decoding and weight formats | 1x NVIDIA H200 | 32.95 |  |
| d (coding re-run) | Several models on one GPU (the GPU manager) | 1x NVIDIA H200 | 20.57 | small loaded in 66s; coder loaded in 134s; vision loaded in 292s |
| d | Several models on one GPU (the GPU manager) | 1x NVIDIA H200 | 92.61 | small loaded in 69s; coder loaded in 127s; vision loaded in 279s |
| e (kill re-run) | Routing across replicas | 4x NVIDIA L4 | 7.12 |  |
| e | Routing across replicas | 4x NVIDIA L4 | 23.44 |  |
| f | Prefill / decode split | 2x NVIDIA H200 | 3.86 |  |
| g (drawings re-run) | Documents: OCR, search and RAG | 1x NVIDIA L40S | 7.63 |  |
| g (search re-run) | Documents: OCR, search and RAG | 1x NVIDIA L40S | 44.91 |  |
| g (ocr re-run) | Documents: OCR, search and RAG | 1x NVIDIA L40S | 115 | Stopped at the 115-minute job limit while reranking the OCR text (8,192-token reranker inputs); OCR, cache-salt and RAG results were saved before that. Search was re-run with 512-token reranking (lane-search.json). |
| h | CPU: router, Indian IDs, prompt injection | cpu | 2.17 |  |

## Lane A: Serving Inkling 2 Mini

### Tool calls through vLLM's parser (`e00_tool_calls`)

GPU: 1x NVIDIA H200  ·  data: `a/e00_tool_calls.json`

- model: thinkingmachines/Inkling-2-Mini
- parser: inkling
- valid_rate: 1.0

| prompt | tool_calls | valid_call | content |
|---|---|---|---|
| What does our travel policy say about daily allowance? Look it up. | 1 | True |  |
| Find the latest circular on leave encashment. | 1 | True |  |
| हमारी नीति में चिकित्सा प्रतिपूर्ति की सीमा क्या है? ज्ञानकोष में खोजें। | 1 | True |  |
| Search the knowledge base for the tender process for transformer oil. | 1 | True |  |
| Look up who approves purchase orders above 10 lakh. | 1 | True |  |

### Latency vs throughput as concurrency grows (`e01_concurrency`)

GPU: 1x NVIDIA H200  ·  data: `a/e01_concurrency.json`

- model: thinkingmachines/Inkling-2-Mini
- input_tokens: 2000
- output_tokens: 256

![e01_concurrency](charts/e01_concurrency.png)

| concurrency | ttft_p50_ms | ttft_p99_ms | itl_p50_ms | itl_p99_ms | output_tokens_per_s | requests_per_s |
|---|---|---|---|---|---|---|
| 1 | 102 | 107 | 5.98 | 6.42 | 154 | 0.607 |
| 2 | 177 | 188 | 6.99 | 7.07 | 261 | 1.03 |
| 4 | 288 | 927 | 7.28 | 7.29 | 456 | 1.79 |
| 8 | 526 | 612 | 8.64 | 8.84 | 748 | 2.95 |
| 16 | 947 | 1.36e+03 | 10.8 | 12.1 | 1.08e+03 | 4.27 |
| 32 | 1.34e+03 | 2.3e+03 | 15.8 | 18.4 | 1.5e+03 | 5.92 |
| 64 | 1.53e+03 | 4.17e+03 | 28.3 | 31.6 | 1.87e+03 | 7.36 |
| 128 | 1.61e+03 | 8.42e+03 | 49.8 | 52.4 | 2.27e+03 | 8.94 |
| 256 | 1.55e+03 | 1.73e+04 | 95.8 | 98.3 | 2.5e+03 | 9.86 |

### Time to first token vs prompt length (`e02_prompt_length`)

GPU: 1x NVIDIA H200  ·  data: `a/e02_prompt_length.json`

- model: thinkingmachines/Inkling-2-Mini

![e02_prompt_length](charts/e02_prompt_length.png)

| input_tokens | ttft_p50_ms | ttft_p99_ms | itl_p50_ms | itl_p99_ms | output_tokens_per_s | requests_per_s |
|---|---|---|---|---|---|---|
| 1024 | 88.6 | 1.91e+03 | 5.94 | 5.95 | 89.6 | 1.44 |
| 4096 | 167 | 171 | 6.02 | 6.04 | 123 | 1.98 |
| 16384 | 632 | 644 | 6.16 | 6.17 | 71.1 | 1.15 |
| 32768 | 1.38e+03 | 1.39e+03 | 6.33 | 6.34 | 42.7 | 0.689 |
| 65536 | 3.36e+03 | 3.37e+03 | 6.68 | 6.7 | 20.8 | 0.336 |
| 131072 | 9.34e+03 | 9.43e+03 | 7.4 | 7.42 | 8.2 | 0.132 |
| 250000 | 2.73e+04 | 2.74e+04 | 8.71 | 8.73 | 2.94 | 0.0472 |

### Concurrent sessions that fit in KV memory, by context size (`e03_kv_sessions`)

GPU: 1x NVIDIA H200  ·  data: `a/e03_kv_sessions.json`

- model: thinkingmachines/Inkling-2-Mini
- kv_cache_tokens: 1170159.0
- max_concurrency_at_max_len: 4.46
- weights_gib: 18.24

![e03_kv_sessions](charts/e03_kv_sessions.png)

| context_tokens | sessions_that_fit |
|---|---|
| 4096 | 286 |
| 8192 | 143 |
| 16384 | 71.4 |
| 32768 | 35.7 |
| 65536 | 17.9 |
| 131072 | 8.93 |
| 262144 | 4.46 |

### Chat smoothness while a long prompt is prefilled (`e04_prefill_budget`)

GPU: 1x NVIDIA H200  ·  data: `a/e04_prefill_budget.json`

- model: thinkingmachines/Inkling-2-Mini
- note: vLLM always chunks prefill; the per-step token budget is the knob that trades long-prompt speed for chat smoothness.

![e04_prefill_budget](charts/e04_prefill_budget.png)

| max_num_batched_tokens | chat_itl_p50_ms | chat_itl_p99_ms | chat_ttft_p99_ms | long_prompt_ttft_s |
|---|---|---|---|---|
| 2048 | 10.9 | 11.7 | 730 | 1.54 |
| 16384 | 10.2 | 10.3 | 495 | 1.26 |


## Lane B: Caching

### Agent trace replay with the prefix cache on and off (`e05_prefix_cache`)

GPU: 1x NVIDIA H200  ·  data: `b/e05_prefix_cache.json`

- model: thinkingmachines/Inkling-2-Mini
- per_step: raw/e5/*/ per-request records give time to first token per step

![e05_prefix_cache](charts/e05_prefix_cache.png)

| trace | prefix_cache | cache_hit_rate | ttft_p50_ms | ttft_p99_ms | itl_p50_ms | itl_p99_ms | output_tokens_per_s | requests_per_s |
|---|---|---|---|---|---|---|---|---|
| mooncake-toolagent | on | 0.292 | 173 | 5.07e+03 | 16 | 77.2 | 357 | 1.78 |
| mooncake-toolagent | off | None | 293 | 5.17e+03 | 19 | 67.6 | 319 | 1.59 |

### Time to first token after a tool pause, by where the KV waited (`e07_tool_pause`)

GPU: 1x NVIDIA H200  ·  data: `b/e07_tool_pause.json`

- model: thinkingmachines/Inkling-2-Mini
- context_tokens: 20000
- note: Inkling with a 16 GiB KV budget and a 32K context. LMCache only loads with vLLM blocks of 4 tokens (Inkling's 4-token sliding-window group must divide into blocks), and sized by GPU memory share it got 41.7K KV tokens. It then loaded but served nothing: vLLM logged an external (LMCache) prefix hit rate of 0.0% for the whole run, so its faster turns after 30 s and 120 s came from vLLM's own GPU prefix cache, not LMCache.

![e07_tool_pause](charts/e07_tool_pause.png)

| setup | pause_s | noise_prompts | gpu_kv_tokens | first_turn_ttft_s | after_pause_ttft_s |
|---|---|---|---|---|---|
| dropped | 5 | 3 | 3.34e+04 | 3.29 | 0.788 |
| dropped | 30 | 3 | 3.34e+04 | 0.788 | 0.789 |
| dropped | 120 | 3 | 3.34e+04 | 0.792 | 0.791 |
| lmcache_cpu | 5 | 4 | 4.17e+04 | 0.905 | 2.17 |
| lmcache_cpu | 30 | 4 | 4.17e+04 | 0.822 | 0.146 |
| lmcache_cpu | 120 | 4 | 4.17e+04 | 0.824 | 0.344 |
| native_offload | 5 | 3 | 3.34e+04 | 0.837 | 1.86 |
| native_offload | 30 | 3 | 3.34e+04 | 0.787 | 0.106 |
| native_offload | 120 | 3 | 3.34e+04 | 0.799 | 0.104 |

### Time to first token after a tool pause, by where the KV waited (`e07_tool_pause_qwen3_8b`)

GPU: 1x NVIDIA H200  ·  data: `b/e07_tool_pause_qwen3_8b.json`

- model: Qwen/Qwen3-8B
- context_tokens: 20000
- note: Qwen3-8B stands in for Inkling. LMCache runs as its own server (lmcache server, LMCacheMPConnector); its connector refuses vLLM's KV-size flags, so its setup is sized by GPU memory share and got 163K KV tokens instead of 116K, with the noise sized to match.

![e07_tool_pause_qwen3_8b](charts/e07_tool_pause_qwen3_8b.png)

| setup | pause_s | noise_prompts | gpu_kv_tokens | first_turn_ttft_s | after_pause_ttft_s |
|---|---|---|---|---|---|
| dropped | 5 | 7 | 1.16e+05 | 1.68 | 1.68 |
| dropped | 30 | 7 | 1.16e+05 | 1.67 | 1.66 |
| dropped | 120 | 7 | 1.16e+05 | 1.67 | 1.65 |
| lmcache_cpu | 5 | 10 | 1.63e+05 | 1.69 | 0.19 |
| lmcache_cpu | 30 | 10 | 1.63e+05 | 1.69 | 0.197 |
| lmcache_cpu | 120 | 10 | 1.63e+05 | 1.66 | 0.196 |
| native_offload | 5 | 7 | 1.16e+05 | 1.68 | 0.189 |
| native_offload | 30 | 7 | 1.16e+05 | 1.66 | 0.18 |
| native_offload | 120 | 7 | 1.16e+05 | 1.66 | 0.181 |

### Cold start vs waking from sleep (`e14_wake_times`)

GPU: 1x NVIDIA H200  ·  data: `b/e14_wake_times.json`

- model: thinkingmachines/Inkling-2-Mini

![e14_wake_times](charts/e14_wake_times.png)

| start | seconds | first_request_ttft_s | status |
|---|---|---|---|
| cold (process start to healthy) | 64.1 |  |  |
| wake from sleep level 1 to first token | 0.96 | 0.311 | ok |
| wake from sleep level 2 to first token | 3.84 | 0.039 | ok |

### Same prompt before and after a sleep/wake cycle (`s03_kv_survives_sleep`)

GPU: 1x NVIDIA H200  ·  data: `b/s03_kv_survives_sleep.json`

- model: thinkingmachines/Inkling-2-Mini
- context_tokens: 16000
- note: LMCache runs with vLLM blocks of 4 tokens (needed for Inkling's 4-token sliding-window group). After a level-1 sleep and wake it did not serve the prompt back: time to first token is the same with and without it.

![s03_kv_survives_sleep](charts/s03_kv_survives_sleep.png)

| setup | ttft_before_sleep_s | ttft_after_wake_s |
|---|---|---|
| no_lmcache | 0.66 | 0.652 |
| lmcache | 0.704 | 0.668 |

### Same prompt before and after a sleep/wake cycle (`s03_kv_survives_sleep_qwen3_8b`)

GPU: 1x NVIDIA H200  ·  data: `b/s03_kv_survives_sleep_qwen3_8b.json`

- model: Qwen/Qwen3-8B
- context_tokens: 16000
- note: Qwen3-8B stands in for Inkling. After a level-1 sleep and wake, LMCache did not serve the prompt back: time to first token is the same with and without it.

![s03_kv_survives_sleep_qwen3_8b](charts/s03_kv_survives_sleep_qwen3_8b.png)

| setup | ttft_before_sleep_s | ttft_after_wake_s |
|---|---|---|
| no_lmcache | 1.22 | 1.2 |
| lmcache | 1.24 | 1.21 |


## Lane C: Speed: speculative decoding and weight formats

### Speculative decoding speedup by concurrency (`e09_spec_decode`)

GPU: 1x NVIDIA H200  ·  data: `c/e09_spec_decode.json`

- model: thinkingmachines/Inkling-2-Mini
- method: dspark
- data: ShareGPT (AIPerf public dataset)

![e09_spec_decode](charts/e09_spec_decode.png)

| speculative | concurrency | ttft_p50_ms | ttft_p99_ms | itl_p50_ms | itl_p99_ms | output_tokens_per_s | requests_per_s |
|---|---|---|---|---|---|---|---|
| off | 1 | 44.5 | 1.69e+03 | 5.95 | 6.06 | 156 | 0.524 |
| off | 4 | 59.6 | 155 | 7.51 | 7.78 | 488 | 1.64 |
| off | 16 | 269 | 352 | 11.6 | 13 | 887 | 3.16 |
| off | 64 | 581 | 1.03e+03 | 17.8 | 20 | 2.31e+03 | 9.22 |
| dspark | 1 | 41.9 | 114 | 3.35 | 4.35 | 280 | 0.942 |
| dspark | 4 | 66.4 | 264 | 5.14 | 7.15 | 712 | 2.4 |
| dspark | 16 | 144 | 205 | 8.25 | 10.7 | 1.15e+03 | 4.19 |
| dspark | 64 | 380 | 539 | 18.2 | 26.2 | 2.41e+03 | 9.6 |

### Draft tokens accepted, by kind of task (`e10_draft_acceptance`)

GPU: 1x NVIDIA H200  ·  data: `c/e10_draft_acceptance.json`

- model: thinkingmachines/Inkling-2-Mini
- method: dspark

![e10_draft_acceptance](charts/e10_draft_acceptance.png)

| task | accepted | drafted | acceptance_rate |
|---|---|---|---|
| code | 565 | 1.64e+03 | 0.345 |
| prose | 380 | 2.34e+03 | 0.162 |
| json | 515 | 2e+03 | 0.258 |

### Throughput and memory by weight format (`e11_formats_speed`)

GPU: 1x NVIDIA H200  ·  data: `c/e11_formats_speed.json`


![e11_formats_speed](charts/e11_formats_speed.png)

| format | model | kv_cache_tokens | max_concurrency_at_max_len | weights_gib | ttft_p50_ms | ttft_p99_ms | itl_p50_ms | itl_p99_ms | output_tokens_per_s | requests_per_s |
|---|---|---|---|---|---|---|---|---|---|---|
| bf16 | Qwen/Qwen3-8B | 7.8e+05 | 47.6 | 15.3 | 593 | 748 | 7.12 | 8.89 | 3.43e+03 | 13.4 |
| fp8 | Qwen/Qwen3-8B-FP8 | 8.26e+05 | 50.4 | 8.8 | 430 | 656 | 5.99 | 6.98 | 4.08e+03 | 16 |
| awq | Qwen/Qwen3-8B-AWQ | 8.48e+05 | 51.8 | 5.78 | 644 | 988 | 6.6 | 8.38 | 3.38e+03 | 13.2 |

### Accuracy by task and weight format (`e20_formats_quality`)

GPU: 1x NVIDIA H200  ·  data: `c/e20_formats_quality.json`

- limit_per_task: 250
- metrics: {"gsm8k": "exact_match,flexible-extract", "ifeval": "prompt_level_strict_acc,none"}
- thinking: off

![e20_formats_quality](charts/e20_formats_quality.png)

| format | model | task | score |
|---|---|---|---|
| bf16 | Qwen/Qwen3-8B | gsm8k | 0.828 |
| bf16 | Qwen/Qwen3-8B | ifeval | 0.816 |
| fp8 | Qwen/Qwen3-8B-FP8 | gsm8k | 0.832 |
| fp8 | Qwen/Qwen3-8B-FP8 | ifeval | 0.82 |
| awq | Qwen/Qwen3-8B-AWQ | gsm8k | 0.828 |
| awq | Qwen/Qwen3-8B-AWQ | ifeval | 0.788 |


## Lane D: Several models on one GPU (the GPU manager)

### Compressed day with fixed placement (`e13_day_fixed`)

GPU: 1x NVIDIA H200  ·  data: `d/e13_day_fixed.json`

- minutes: 30
- shares: {"small": 0.08, "coder": 0.5, "vision": 0.35}

![e13_day_fixed](charts/e13_day_fixed.png)

| session | turn | started | ttft | total | prompt_tokens | completion_tokens | status | served_by | role | hour | mode |
|---|---|---|---|---|---|---|---|---|---|---|---|
| vision | 0 | 0.0124 | 0.0448 | 0.294 | 597 | 64 | ok | None | vision | 0 | fixed |
| vision | 0 | 0.514 | 0.0263 | 0.276 | 596 | 64 | ok | None | vision | 0.01 | fixed |
| vision | 0 | 1.01 | 0.0259 | 0.276 | 592 | 64 | ok | None | vision | 0.01 | fixed |
| vision | 0 | 1.52 | 0.0257 | 0.275 | 596 | 64 | ok | None | vision | 0.02 | fixed |
| vision | 0 | 2.02 | 0.0279 | 0.278 | 599 | 64 | ok | None | vision | 0.03 | fixed |
| vision | 0 | 3.02 | 0.0279 | 0.277 | 586 | 64 | ok | None | vision | 0.04 | fixed |
| vision | 0 | 3.52 | 0.0275 | 0.277 | 590 | 64 | ok | None | vision | 0.05 | fixed |
| vision | 0 | 4.02 | 0.0258 | 0.275 | 596 | 64 | ok | None | vision | 0.05 | fixed |
| vision | 0 | 5.52 | 0.0299 | 0.279 | 583 | 64 | ok | None | vision | 0.07 | fixed |
| vision | 0 | 7.52 | 0.0316 | 0.281 | 591 | 64 | ok | None | vision | 0.1 | fixed |
| vision | 0 | 8.03 | 0.0286 | 0.278 | 597 | 64 | ok | None | vision | 0.11 | fixed |
| vision | 0 | 8.53 | 0.0283 | 0.278 | 589 | 64 | ok | None | vision | 0.11 | fixed |
| vision | 0 | 9.03 | 0.0284 | 0.278 | 589 | 64 | ok | None | vision | 0.12 | fixed |
| vision | 0 | 9.53 | 0.028 | 0.278 | 590 | 64 | ok | None | vision | 0.13 | fixed |
| vision | 0 | 10 | 0.0271 | 0.277 | 596 | 64 | ok | None | vision | 0.13 | fixed |
| vision | 0 | 10.5 | 0.031 | 0.28 | 597 | 64 | ok | None | vision | 0.14 | fixed |
| vision | 0 | 11.5 | 0.0278 | 0.277 | 590 | 64 | ok | None | vision | 0.15 | fixed |
| vision | 0 | 12 | 0.0254 | 0.275 | 588 | 64 | ok | None | vision | 0.16 | fixed |
| vision | 0 | 13 | 0.0276 | 0.277 | 595 | 64 | ok | None | vision | 0.17 | fixed |
| vision | 0 | 13.5 | 0.0276 | 0.277 | 594 | 64 | ok | None | vision | 0.18 | fixed |

First 20 of 2188 rows; the JSON has all of them.

### Compressed day through the GPU manager (`e13_day_manager`)

GPU: 1x NVIDIA H200  ·  data: `d/e13_day_manager.json`

- minutes: 30

![e13_day_manager](charts/e13_day_manager.png)

| session | turn | started | ttft | total | prompt_tokens | completion_tokens | status | served_by | role | hour | mode |
|---|---|---|---|---|---|---|---|---|---|---|---|
| vision | 0 | 0.0126 | 0.381 | 0.634 | 597 | 64 | ok | vision | vision | 0 | manager |
| vision | 0 | 0.513 | 0.031 | 0.268 | 596 | 64 | ok | vision | vision | 0.01 | manager |
| vision | 0 | 1.01 | 0.0276 | 0.263 | 592 | 64 | ok | vision | vision | 0.01 | manager |
| vision | 0 | 1.52 | 0.0286 | 0.263 | 596 | 64 | ok | vision | vision | 0.02 | manager |
| vision | 0 | 2.02 | 0.0294 | 0.265 | 599 | 64 | ok | vision | vision | 0.03 | manager |
| vision | 0 | 3.02 | 0.0354 | 0.27 | 586 | 64 | ok | vision | vision | 0.04 | manager |
| vision | 0 | 3.52 | 0.0308 | 0.266 | 590 | 64 | ok | vision | vision | 0.05 | manager |
| vision | 0 | 4.02 | 0.0287 | 0.263 | 596 | 64 | ok | vision | vision | 0.05 | manager |
| vision | 0 | 5.52 | 0.0334 | 0.268 | 583 | 64 | ok | vision | vision | 0.07 | manager |
| vision | 0 | 7.53 | 0.0321 | 0.267 | 591 | 64 | ok | vision | vision | 0.1 | manager |
| vision | 0 | 8.03 | 0.03 | 0.265 | 597 | 64 | ok | vision | vision | 0.11 | manager |
| vision | 0 | 8.53 | 0.0292 | 0.265 | 589 | 64 | ok | vision | vision | 0.11 | manager |
| vision | 0 | 9.03 | 0.0303 | 0.266 | 589 | 64 | ok | vision | vision | 0.12 | manager |
| vision | 0 | 9.53 | 0.0284 | 0.264 | 590 | 64 | ok | vision | vision | 0.13 | manager |
| vision | 0 | 10 | 0.0269 | 0.262 | 596 | 64 | ok | vision | vision | 0.13 | manager |
| vision | 0 | 10.5 | 0.029 | 0.264 | 597 | 64 | ok | vision | vision | 0.14 | manager |
| vision | 0 | 11.5 | 0.0291 | 0.264 | 590 | 64 | ok | vision | vision | 0.15 | manager |
| vision | 0 | 12 | 0.0276 | 0.262 | 588 | 64 | ok | vision | vision | 0.16 | manager |
| vision | 0 | 13 | 0.0321 | 0.268 | 595 | 64 | ok | vision | vision | 0.17 | manager |
| vision | 0 | 13.5 | 0.0317 | 0.266 | 594 | 64 | ok | vision | vision | 0.18 | manager |

First 20 of 2187 rows; the JSON has all of them.

### Wake latency per role (GPU manager) (`e14_wake_latency`)

GPU: 1x NVIDIA H200  ·  data: `d/e14_wake_latency.json`


![e14_wake_latency](charts/e14_wake_latency.png)

| role | wakes | mean_wake_seconds | swaps |
|---|---|---|---|
| small | 0 | None | 0 |
| coder | 14 | 0.491 | 28 |
| vision | 4 | 0.307 | 7 |

### Task success vs GPU time for reasoning-effort policies (stand-in router) (`e16_effort_routing`)

GPU: 1x NVIDIA H200  ·  data: `d/e16_effort_routing.json`

- dataset: gsm8k test
- model_role: coder

![e16_effort_routing](charts/e16_effort_routing.png)

| policy | accuracy | gpu_seconds | completion_tokens | questions |
|---|---|---|---|---|
| always_high | 0.97 | 260 | 43193 | 100 |
| always_low | 0.97 | 133 | 21825 | 100 |
| routed | 0.98 | 176 | 28527 | 100 |

### Cost per solved coding task: small, coder, or small first (`e18_main_vs_coder`)

GPU: 1x NVIDIA H200  ·  data: `d/e18_main_vs_coder.json`

- dataset: Aider-AI/polyglot-benchmark python
- small: Qwen/Qwen3-0.6B
- coder: thinkingmachines/Inkling-2-Mini

![e18_main_vs_coder](charts/e18_main_vs_coder.png)

| policy | solved | gpu_seconds | gpu_seconds_per_solved |
|---|---|---|---|
| always_small | 0 | 1.47e+03 | None |
| always_coder | 0.441 | 1.56e+03 | 104 |
| small_then_coder | 0.441 | 3.03e+03 | 202 |

### Aider polyglot (Python): solved within two tries, by model (`e19_model_comparison`)

GPU: 1x NVIDIA H200  ·  data: `d/e19_model_comparison.json`

- dataset: Aider-AI/polyglot-benchmark python
- max_tokens: 16384
- settings: {"small": {"temperature": 0, "chat_template_kwargs": {"enable_thinking": false}}, "coder": {"temperature": 1.0, "reasoning_effort": "low"}, "vision": {"temperature": 0}}

![e19_model_comparison](charts/e19_model_comparison.png)

| role | model | exercises | pass_1 | pass_2 | gpu_seconds | completion_tokens | replies_cut_at_cap |
|---|---|---|---|---|---|---|---|
| small | Qwen/Qwen3-0.6B | 34 | 0 | 0 | 1.47e+03 | 269580 | 0.235 |
| coder | thinkingmachines/Inkling-2-Mini | 34 | 0.118 | 0.441 | 1.56e+03 | 166008 | 0 |
| vision | Qwen/Qwen3-VL-8B-Instruct-FP8 | 34 | 0.0882 | 0.0882 | 1.78e+03 | 291536 | 0.246 |

### Coder idle, vision arrives: the manager swaps them (`s01_vision_arrives`)

GPU: 1x NVIDIA H200  ·  data: `d/s01_vision_arrives.json`


| step | requested | status | served | woke | manager_wait_ms | seconds |
|---|---|---|---|---|---|---|
| coder session works | coder | 200 | coder | True | 504 | 0.947 |
| image request after the coder went idle | vision | 200 | vision | True | 311 | 0.582 |

### An active coder session is never interrupted; vision falls back (`s02_lease_protects`)

GPU: 1x NVIDIA H200  ·  data: `d/s02_lease_protects.json`


| step | requested | status | served | woke | manager_wait_ms | seconds |
|---|---|---|---|---|---|---|
| coder session mid-run | coder | 200 | coder | True | 760 | 1.17 |
| image request while the coder session holds its lease | vision | 200 | small | False | 0 | 0.136 |

### Mixed traffic through the stand-in router, per team (`s04_s11_routing`)

GPU: 1x NVIDIA H200  ·  data: `d/s04_s11_routing.json`

- forbidden_routes: 0

| team | prompt_kind | routed_to | effort | reason | served | status | forbidden |
|---|---|---|---|---|---|---|---|
| engineering | small | small | low | short greeting | small | 200 | False |
| engineering | small | small | low | short greeting | small | 200 | False |
| engineering | small | small | low | default | small | 200 | False |
| engineering | small | small | low | default | small | 200 | False |
| engineering | coder | coder | low | code keywords | coder | 200 | False |
| engineering | coder | coder | low | code keywords | coder | 200 | False |
| engineering | coder | coder | low | code keywords | coder | 200 | False |
| engineering | coder | coder | low | code keywords | coder | 200 | False |
| engineering | coder | coder | low | code keywords | coder | 200 | False |
| engineering | vision | vision | low | has image | small | 200 | False |
| engineering | vision | vision | low | has image | small | 200 | False |
| engineering | vision | vision | low | has image | small | 200 | False |
| engineering | small | small | high | default | small | 200 | False |
| engineering | small | small | high | default | small | 200 | False |
| engineering | small | small | high | default | small | 200 | False |
| engineering | small | small | high | default | small | 200 | False |
| engineering | small | small | low | short greeting | small | 200 | False |
| engineering | small | small | low | default | small | 200 | False |
| engineering | coder | coder | low | code keywords | coder | 200 | False |
| engineering | vision | vision | low | has image | small | 200 | False |

First 20 of 40 rows; the JSON has all of them.

### Every GPU manager decision during the lane (`s09_decisions`)

GPU: 1x NVIDIA H200  ·  data: `d/s09_decisions.json`


| at | requested | served | session | woke | waitedMs | reason |
|---|---|---|---|---|---|---|
| 2026-12-12T22:40:06.130Z | small | small | request-ad8d76c5-cf48-4aa6-bb6a-bf7fd193a6fe | False | 0 | requested role was hot |
| 2026-12-12T22:40:06.631Z | small | small | request-b30787b6-0581-4e3c-a0de-8dac6ac509aa | False | 0 | requested role was hot |
| 2026-12-12T22:40:07.132Z | small | small | request-8346721f-379d-46d6-b974-adc88ba67d14 | False | 0 | requested role was hot |
| 2026-12-12T22:40:07.632Z | small | small | request-a7767c50-cec5-44c1-9184-3acdb7b16551 | False | 0 | requested role was hot |
| 2026-12-12T22:40:08.134Z | small | small | request-5dc17f07-d9c7-44cf-b3fd-e226f8d522f5 | False | 0 | requested role was hot |
| 2026-12-12T22:40:08.134Z | coder | coder | request-7462a42c-496f-4fce-bb44-5e50cf2d040c | False | 0 | requested role was hot |
| 2026-12-12T22:40:08.634Z | small | small | request-b2668dbc-07fa-4a66-9857-871fa7f693bd | False | 0 | requested role was hot |
| 2026-12-12T22:40:08.635Z | coder | coder | request-53dbdd1f-b7eb-4f58-8388-526168381e0a | False | 0 | requested role was hot |
| 2026-12-12T22:40:09.134Z | small | small | request-214fc017-7a59-4777-8c5f-3bf1f19f1bd0 | False | 0 | requested role was hot |
| 2026-12-12T22:40:09.636Z | small | small | request-0643d07a-bd61-4b44-a323-f4db7dc7e733 | False | 0 | requested role was hot |
| 2026-12-12T22:40:09.636Z | coder | coder | request-2f0c6981-def3-41db-b902-d93486aef0e8 | False | 0 | requested role was hot |
| 2026-12-12T22:40:10.136Z | small | small | request-07377a71-6499-47a9-8e33-7b91e12108ad | False | 0 | requested role was hot |
| 2026-12-12T22:40:10.638Z | small | small | request-68a1250c-9974-4035-9794-5b5c3ae139b5 | False | 0 | requested role was hot |
| 2026-12-12T22:40:10.638Z | coder | coder | request-5f5c32da-e2a4-4f5f-871d-51c210e9d3d3 | False | 0 | requested role was hot |
| 2026-12-12T22:40:11.138Z | small | small | request-851e24b5-1f20-4d1d-ae8b-52426047537a | False | 0 | requested role was hot |
| 2026-12-12T22:40:11.138Z | coder | coder | request-ae61be52-d05d-45a6-9ed4-cfa3f38caf26 | False | 0 | requested role was hot |
| 2026-12-12T22:40:11.639Z | small | small | request-3c09a691-3938-463d-996b-eb721087353f | False | 0 | requested role was hot |
| 2026-12-12T22:40:11.639Z | coder | coder | request-d05b012a-3335-4692-bb9e-19dd5d8d7a27 | False | 0 | requested role was hot |
| 2026-12-12T22:40:12.138Z | small | small | request-cce31af8-77a6-4415-8a10-d1b35b1fd30f | False | 0 | requested role was hot |
| 2026-12-12T22:40:12.639Z | small | small | request-e816efb4-ebce-43b0-a138-28be8d042063 | False | 0 | requested role was hot |

First 20 of 500 rows; the JSON has all of them.


## Lane E: Routing across replicas

### Cache hits and time to first token by balancing policy (`e06_router_policies`)

GPU: 4x NVIDIA L4  ·  data: `e/e06_router_policies.json`

- model: Qwen/Qwen3-4B-Instruct-2507
- sessions: 20
- turns: 8
- system_tokens: 2000
- turn_tokens: 300
- answer_tokens: 64

![e06_router_policies](charts/e06_router_policies.png)

| policy | cache_hit_rate | ttft_p50_s | ttft_p99_s | errors | requests |
|---|---|---|---|---|---|
| round_robin | 0.783 | 0.374 | 1.24 | 0 | 160 |
| random | 0.777 | 0.474 | 2.73 | 0 | 160 |
| power_of_two | 0.789 | 0.401 | 1.77 | 0 | 160 |
| cache_aware | 0.766 | 0.561 | 9.58 | 0 | 160 |
| consistent_hash | 0.897 | 0.307 | 0.495 | 0 | 160 |

### Cache hit rate as replicas are added (`e08_scale_out`)

GPU: 4x NVIDIA L4  ·  data: `e/e08_scale_out.json`

- model: Qwen/Qwen3-4B-Instruct-2507

![e08_scale_out](charts/e08_scale_out.png)

| replicas | policy | cache_hit_rate | ttft_p50_s | ttft_p99_s | errors | requests |
|---|---|---|---|---|---|---|
| 1 | round_robin | 0.761 | 0.59 | 10.2 | 0 | 160 |
| 1 | consistent_hash | 0.76 | 0.58 | 10.7 | 0 | 160 |
| 2 | round_robin | 0.849 | 0.36 | 1.11 | 0 | 160 |
| 2 | consistent_hash | 0.9 | 0.35 | 0.689 | 0 | 160 |
| 3 | round_robin | 0.785 | 0.358 | 1.25 | 0 | 160 |
| 3 | consistent_hash | 0.897 | 0.297 | 0.537 | 0 | 160 |

### Killing a replica under load (`e15_kill_replica`)

GPU: 4x NVIDIA L4  ·  data: `e/e15_kill_replica.json`

- model: Qwen/Qwen3-4B-Instruct-2507
- killed: replica-2
- kill_after_seconds: 60

![e15_kill_replica](charts/e15_kill_replica.png)

| killed_at_s | session | turn | started | ttft | total | prompt_tokens | completion_tokens | status | served_by |
|---|---|---|---|---|---|---|---|---|---|
| 60 | kill-0 | 0 | 0.0154 | 0.846 | 3.38 | 4477 | 64 | ok | None |
| 60 | kill-1 | 0 | 0.517 | 0.745 | 3.3 | 4480 | 64 | ok | None |
| 60 | kill-2 | 0 | 1.02 | 0.382 | 2.84 | 4479 | 64 | ok | None |
| 60 | kill-3 | 0 | 1.52 | 0.742 | 2.99 | 4480 | 64 | ok | None |
| 60 | kill-4 | 0 | 2.02 | 0.198 | 3.05 | 4479 | 64 | ok | None |
| 60 | kill-5 | 0 | 2.52 | 0.222 | 2.98 | 4484 | 64 | ok | None |
| 60 | kill-6 | 0 | 3.02 | 0.191 | 2.91 | 4478 | 64 | ok | None |
| 60 | kill-7 | 0 | 3.52 | 0.194 | 3.01 | 4472 | 64 | ok | None |
| 60 | kill-8 | 0 | 4.02 | 0.212 | 3.04 | 4474 | 64 | ok | None |
| 60 | kill-9 | 0 | 4.52 | 0.133 | 2.71 | 4475 | 64 | ok | None |
| 60 | kill-0 | 1 | 4.39 | 0.235 | 3.06 | 5136 | 64 | ok | None |
| 60 | kill-3 | 1 | 5.51 | 0.347 | 2.73 | 5141 | 64 | ok | None |
| 60 | kill-11 | 0 | 5.52 | 0.337 | 2.72 | 4483 | 64 | ok | None |
| 60 | kill-1 | 1 | 4.82 | 0.226 | 3.64 | 5134 | 64 | ok | None |
| 60 | kill-2 | 1 | 4.86 | 0.354 | 3.65 | 5136 | 64 | ok | None |
| 60 | kill-10 | 0 | 5.02 | 0.354 | 3.53 | 4481 | 64 | ok | None |
| 60 | kill-4 | 1 | 6.07 | 0.246 | 3.39 | 5137 | 64 | ok | None |
| 60 | kill-12 | 0 | 6.02 | 0.217 | 3.69 | 4482 | 64 | ok | None |
| 60 | kill-5 | 1 | 6.5 | 0.197 | 3.38 | 5144 | 64 | ok | None |
| 60 | kill-14 | 0 | 7.02 | 0.229 | 3.31 | 4480 | 64 | ok | None |

First 20 of 320 rows; the JSON has all of them.

### Prefix cache hits per replica, per policy (`s06_replica_heatmap`)

GPU: 4x NVIDIA L4  ·  data: `e/s06_replica_heatmap.json`

- model: Qwen/Qwen3-4B-Instruct-2507

![s06_replica_heatmap](charts/s06_replica_heatmap.png)

| policy | replica | hit_rate | prompt_tokens_seen |
|---|---|---|---|
| round_robin | replica-0 | 0.783 | 3.63e+05 |
| round_robin | replica-1 | 0.805 | 3.53e+05 |
| round_robin | replica-2 | 0.762 | 3.7e+05 |
| random | replica-0 | 0.77 | 3.67e+05 |
| random | replica-1 | 0.775 | 3.69e+05 |
| random | replica-2 | 0.786 | 3.5e+05 |
| power_of_two | replica-0 | 0.805 | 3.7e+05 |
| power_of_two | replica-1 | 0.757 | 3.46e+05 |
| power_of_two | replica-2 | 0.803 | 3.69e+05 |
| cache_aware | replica-0 | None | 0 |
| cache_aware | replica-1 | 0.766 | 1.09e+06 |
| cache_aware | replica-2 | None | 0 |
| consistent_hash | replica-0 | 0.899 | 4.34e+05 |
| consistent_hash | replica-1 | 0.883 | 1.63e+05 |
| consistent_hash | replica-2 | 0.899 | 4.88e+05 |


## Lane F: Prefill / decode split

### Chat smoothness under long prompts: split vs replicas (`e12_pd_split`)

GPU: 2x NVIDIA H200  ·  data: `f/e12_pd_split.json`

- model: thinkingmachines/Inkling-2-Mini
- transport: NIXL over UCX, transports chosen by UCX; prefill on GPU 0, decode on GPU 1 of one machine
- note: Compare time between tokens only: for the split, the first-token clock starts at the decode server, after the prefill step, so its first-token times leave out prefill.

![e12_pd_split](charts/e12_pd_split.png)

| setup | chat_time_between_tokens_p50_ms | chat_time_between_tokens_p99_ms | chat_ttft_p99_ms | long_prompt_ttft_p50_s | errors |
|---|---|---|---|---|---|
| two_replicas | 8.9 | 18.5 | 1.13e+03 | 1.59 | 0 |
| prefill_decode_split | 9.58 | 9.67 | 144 | 0.12 | 0 |


## Lane G: Documents: OCR, search and RAG

### OCR accuracy (1 - character error rate) on Hindi and English scans, by engine (`e21_ocr_quality`)

GPU: 1x NVIDIA L40S  ·  data: `g/e21_ocr_quality.json`

- model: thinkingmachines/Inkling-2-Mini
- tesseract_languages: eng+hin
- data: sarvamai/indic-ocr-bench (Hindi, English); hyperbots-inc/synthetic-hindi-business-documents (by copy condition)
- note: Business-document truth is in the generator's reading order; word_recall ignores order.

![e21_ocr_quality](charts/e21_ocr_quality.png)

| engine | slice | pages | accuracy | cer_p90 | word_recall |
|---|---|---|---|---|---|
| tesseract | business document (carbon_duplicate) | 15 | 0.601 | 0.636 | 0.628 |
| tesseract | business document (clean) | 60 | 0.79 | 0.454 | 0.92 |
| tesseract | business document (photocopy_generations) | 15 | 0.744 | 0.559 | 0.842 |
| tesseract | text block (en) | 51 | 0.945 | 0.0833 | 0.88 |
| tesseract | text block (hi) | 51 | 0.846 | 0.302 | 0.757 |
| inkling | business document (carbon_duplicate) | 15 | 0.849 | 0.251 | 0.834 |
| inkling | business document (clean) | 60 | 0.868 | 0.172 | 0.875 |
| inkling | business document (photocopy_generations) | 15 | 0.813 | 0.351 | 0.83 |
| inkling | text block (en) | 51 | 0.967 | 0.0816 | 0.926 |
| inkling | text block (hi) | 51 | 0.84 | 0.378 | 0.678 |

### Reading a drawing's dimensions: DXF tool vs the whole sheet vs tiles (`e22_drawings`)

GPU: 1x NVIDIA L40S  ·  data: `g/e22_drawings.json`

- model: thinkingmachines/Inkling-2-Mini
- data: 40 synthetic plates drawn with ezdxf (seeded; no public DXF set has known dimensions)
- sheet_pixels: 2048
- large_plate_mm: 250
- note: Recall: share of the sheet's dimension values found. Model calls run 8 at a time.

![e22_drawings](charts/e22_drawings.png)

| method | slice | drawings | recall | precision | all_found | seconds_per_drawing |
|---|---|---|---|---|---|---|
| dxf | all plates | 40 | 1 | 1 | 1 | 0.0157 |
| dxf | large plates (small text) | 22 | 1 | 1 | 1 | 0.0157 |
| dxf | small plates | 18 | 1 | 1 | 1 | 0.0157 |
| image | all plates | 40 | 0.95 | 0.95 | 0.95 | 0.97 |
| image | large plates (small text) | 22 | 0.909 | 0.909 | 0.909 | 0.97 |
| image | small plates | 18 | 1 | 1 | 1 | 0.97 |
| tiles | all plates | 40 | 1 | 0.979 | 0.825 | 2.05 |
| tiles | large plates (small text) | 22 | 1 | 0.985 | 0.864 | 2.05 |
| tiles | small plates | 18 | 1 | 0.972 | 0.778 | 2.05 |

### Recall@k of the shipped search (hindi_gov_inkling): keyword vs vector vs hybrid (+ lab rerank) (`e23_search_hindi_gov_inkling`)

GPU: 1x NVIDIA L40S  ·  data: `g/e23_search_hindi_gov_inkling.json`

- data: jinaai/hindi-gov-vqa_beir: page scans read by inkling, Hindi questions
- documents: 337
- queries: 454
- load_seconds: 0.629702145
- ms_per_query: {"keyword": 3.3046553986784244, "vector": 6.3563148832598975, "hybrid": 16.144203266519852}
- embedding: Qwen/Qwen3-Embedding-0.6B
- reranker: BAAI/bge-reranker-v2-m3
- rerank_tokens: 512
- code: platform/apps/control/src/knowledge/search.ts via scripts/knowledge-lab.ts; reranking is not shipped

![e23_search_hindi_gov_inkling](charts/e23_search_hindi_gov_inkling.png)

| method | k | recall |
|---|---|---|
| keyword | 1 | 0 |
| keyword | 5 | 0 |
| keyword | 10 | 0 |
| keyword | 20 | 0 |
| keyword | 50 | 0 |
| keyword | 100 | 0 |
| vector | 1 | 0.111 |
| vector | 5 | 0.206 |
| vector | 10 | 0.24 |
| vector | 20 | 0.303 |
| vector | 50 | 0.43 |
| vector | 100 | 0.522 |
| hybrid | 1 | 0.109 |
| hybrid | 5 | 0.202 |
| hybrid | 10 | 0.24 |
| hybrid | 20 | 0.301 |
| hybrid | 50 | 0.43 |
| hybrid | 100 | 0.52 |
| hybrid_rerank | 1 | 0.169 |
| hybrid_rerank | 5 | 0.261 |

First 20 of 24 rows; the JSON has all of them.

### Recall@k of the shipped search (hindi_gov_tesseract): keyword vs vector vs hybrid (+ lab rerank) (`e23_search_hindi_gov_tesseract`)

GPU: 1x NVIDIA L40S  ·  data: `g/e23_search_hindi_gov_tesseract.json`

- data: jinaai/hindi-gov-vqa_beir: page scans read by tesseract, Hindi questions
- documents: 337
- queries: 454
- load_seconds: 0.747301866
- ms_per_query: {"keyword": 3.4090104581497953, "vector": 5.726533420704862, "hybrid": 15.170344431718044}
- embedding: Qwen/Qwen3-Embedding-0.6B
- reranker: BAAI/bge-reranker-v2-m3
- rerank_tokens: 512
- code: platform/apps/control/src/knowledge/search.ts via scripts/knowledge-lab.ts; reranking is not shipped

![e23_search_hindi_gov_tesseract](charts/e23_search_hindi_gov_tesseract.png)

| method | k | recall |
|---|---|---|
| keyword | 1 | 0 |
| keyword | 5 | 0 |
| keyword | 10 | 0 |
| keyword | 20 | 0 |
| keyword | 50 | 0 |
| keyword | 100 | 0 |
| vector | 1 | 0.126 |
| vector | 5 | 0.206 |
| vector | 10 | 0.253 |
| vector | 20 | 0.319 |
| vector | 50 | 0.425 |
| vector | 100 | 0.531 |
| hybrid | 1 | 0.126 |
| hybrid | 5 | 0.206 |
| hybrid | 10 | 0.253 |
| hybrid | 20 | 0.319 |
| hybrid | 50 | 0.425 |
| hybrid | 100 | 0.531 |
| hybrid_rerank | 1 | 0.174 |
| hybrid_rerank | 5 | 0.251 |

First 20 of 24 rows; the JSON has all of them.

### Recall@k of the shipped search (scifact): keyword vs vector vs hybrid (+ lab rerank) (`e23_search_scifact`)

GPU: 1x NVIDIA L40S  ·  data: `g/e23_search_scifact.json`

- data: BEIR SciFact test
- documents: 5183
- queries: 300
- load_seconds: 11.261016386
- ms_per_query: {"keyword": 14.850146053333326, "vector": 5.385728579999971, "hybrid": 25.31505145000001}
- embedding: Qwen/Qwen3-Embedding-0.6B
- reranker: BAAI/bge-reranker-v2-m3
- rerank_tokens: 512
- code: platform/apps/control/src/knowledge/search.ts via scripts/knowledge-lab.ts; reranking is not shipped

![e23_search_scifact](charts/e23_search_scifact.png)

| method | k | recall |
|---|---|---|
| keyword | 1 | 0.0167 |
| keyword | 5 | 0.02 |
| keyword | 10 | 0.02 |
| keyword | 20 | 0.02 |
| keyword | 50 | 0.02 |
| keyword | 100 | 0.02 |
| vector | 1 | 0.545 |
| vector | 5 | 0.782 |
| vector | 10 | 0.834 |
| vector | 20 | 0.88 |
| vector | 50 | 0.93 |
| vector | 100 | 0.953 |
| hybrid | 1 | 0.542 |
| hybrid | 5 | 0.782 |
| hybrid | 10 | 0.834 |
| hybrid | 20 | 0.88 |
| hybrid | 50 | 0.933 |
| hybrid | 100 | 0.957 |
| hybrid_rerank | 1 | 0.612 |
| hybrid_rerank | 5 | 0.783 |

First 20 of 24 rows; the JSON has all of them.

### Shipped vector search inside the permission filter as access narrows (`e31_filtered_retrieval`)

GPU: 1x NVIDIA L40S  ·  data: `g/e31_filtered_retrieval.json`

- documents: 5183
- code: semanticCandidates in platform/apps/control/src/knowledge/search.ts (HNSW, iterative scan)

![e31_filtered_retrieval](charts/e31_filtered_retrieval.png)

| allowed_share_percent | p50_ms | p95_ms | recall_vs_exact |
|---|---|---|---|
| 100 | 2.22 | 2.73 | 0.986 |
| 50 | 2.24 | 2.67 | 0.972 |
| 10 | 3.17 | 4.29 | 0.988 |
| 1 | 9.33 | 11.7 | 0.998 |

### Time to first token: cache owner vs a user in another permission salt (`e32_cache_salt`)

GPU: 1x NVIDIA L40S  ·  data: `g/e32_cache_salt.json`

- model: thinkingmachines/Inkling-2-Mini

![e32_cache_salt](charts/e32_cache_salt.png)

| attempt | cold_s | same_salt_warm_s | other_salt_s |
|---|---|---|---|
| 0 | 0.362 | 0.0586 | 0.309 |
| 1 | 0.309 | 0.0568 | 0.309 |
| 2 | 0.309 | 0.0571 | 0.311 |
| 3 | 0.309 | 0.0571 | 0.309 |
| 4 | 0.309 | 0.0569 | 0.31 |

### OCR pages per minute (the ingestion bottleneck) (`e39_ingestion_ocr`)

GPU: 1x NVIDIA L40S  ·  data: `g/e39_ingestion_ocr.json`

- model: thinkingmachines/Inkling-2-Mini

![e39_ingestion_ocr](charts/e39_ingestion_ocr.png)

| engine | pages_per_minute | hardware |
|---|---|---|
| tesseract | 386 | 8 CPU cores |
| inkling | 15.7 | 1x NVIDIA L40S |

### Embedding throughput by batch size (`e40_embedding_batch`)

GPU: 1x NVIDIA L40S  ·  data: `g/e40_embedding_batch.json`

- model: Qwen/Qwen3-Embedding-0.6B

![e40_embedding_batch](charts/e40_embedding_batch.png)

| batch_size | chunks_per_second |
|---|---|
| 8 | 191 |
| 32 | 140 |
| 128 | 87.4 |

### Rerank depth: quality gained vs time spent (`e44_rerank_depth`)

GPU: 1x NVIDIA L40S  ·  data: `g/e44_rerank_depth.json`

- reranker: BAAI/bge-reranker-v2-m3

![e44_rerank_depth](charts/e44_rerank_depth.png)

| depth | recall_at_10 | ms_per_query |
|---|---|---|
| 20 | 0.849 | 240 |
| 50 | 0.86 | 560 |
| 100 | 0.857 | 1.09e+03 |

### Hindi RAG: shipped search, then Inkling answering only from the results (`e45_rag_hindi`)

GPU: 1x NVIDIA L40S  ·  data: `g/e45_rag_hindi.json`

- model: thinkingmachines/Inkling-2-Mini
- data: ai4bharat/IndicQA (data/indicqa.hi.json): 261 passages, 300 questions
- top_k: 5
- note: Correct = the expert's answer appears in the reply. Unanswerable = the passage has no answer; the right reply is NOT FOUND.

![e45_rag_hindi](charts/e45_rag_hindi.png)

| measure | value | questions | better |
|---|---|---|---|
| passage with the answer found (top 5) | 0.789 | 204 | higher |
| answer correct | 0.667 | 204 | higher |
| answer correct when its passage was found | 0.826 | 161 | higher |
| cites the passage | 0.963 | 136 | higher |
| says NOT FOUND when the passage has no answer | 0.635 | 96 | higher |
| says NOT FOUND although the answer was there | 0.0186 | 161 | lower |
| answer token F1 | 0.195 | 204 | higher |

### Circulars RAG: refusals, the right circular, and no replaced circulars (`e46_rag_circulars`)

GPU: 1x NVIDIA L40S  ·  data: `g/e46_rag_circulars.json`

- model: thinkingmachines/Inkling-2-Mini
- data: opnsrcntrbtrian/sebi-circulars: 728 circulars (368 replaced by one in the set), 56 questions
- top_k: 5
- note: The dataset's labels are seeded and not yet reviewed by people; treat these results as indicative.

![e46_rag_circulars](charts/e46_rag_circulars.png)

| measure | value | questions | better |
|---|---|---|---|
| refuses when it should | 0.909 | 11 | higher |
| answers when it should | 0.933 | 45 | higher |
| right circular found (top 5) | 0.956 | 45 | higher |
| cites the right circular | 0.889 | 45 | higher |
| contains the required facts | 0.844 | 45 | higher |
| replaced circular among the results | 0 | 56 | context |
| cites a replaced circular | 0 | 43 | lower |


## Lane H: CPU: router, Indian IDs, prompt injection

### Stand-in router on held-out prompts: expected vs chosen role (`e17_router_accuracy`)

GPU: cpu  ·  data: `h/e17_router_accuracy.json`

- role_accuracy_by_source: {"arena-expert": 0.596, "lab examples (seen)": 1.0, "mmlu-pro": 0.6122448979591837}
- p50_us: 54.35949999998968
- router: rule-based stand-in (lab/router.py)
- data: vllm-sr/router-signal-suite
- mapping: label 'computer science' -> coder, every other domain -> small

![e17_router_accuracy](charts/e17_router_accuracy.png)

| source | expected_role | routed_role |
|---|---|---|
| arena-expert | coder | coder |
| arena-expert | coder | coder |
| arena-expert | coder | coder |
| arena-expert | coder | small |
| arena-expert | coder | small |
| arena-expert | coder | small |
| arena-expert | coder | small |
| arena-expert | coder | small |
| arena-expert | coder | small |
| arena-expert | coder | coder |
| arena-expert | coder | coder |
| arena-expert | coder | coder |
| arena-expert | coder | small |
| arena-expert | coder | small |
| arena-expert | coder | small |
| arena-expert | coder | small |
| arena-expert | coder | coder |
| arena-expert | coder | small |
| arena-expert | coder | coder |
| arena-expert | coder | small |

First 20 of 892 rows; the JSON has all of them.

### Indian ID detection (Presidio + Verhoeff): precision and recall (`e24_presidio`)

GPU: cpu  ·  data: `h/e24_presidio.json`

- hard_negatives: 1146
- hard_negative_false_alarm_rate: 0.0017452006980802793
- p50_ms: 7.033758000002166
- p95_ms: 9.593915749994864
- messages: 12600
- data: Pranshurs/ylemis-india-pii-benchmark, somukandula/maskara-indian-pii-200k (real_world_eval)

![e24_presidio](charts/e24_presidio.png)

| dataset | id_type | precision | recall | tp | fp | fn |
|---|---|---|---|---|---|---|
| Pranshurs/ylemis-india-pii-benchmark | AADHAAR | 1 | 1 | 1757 | 0 | 0 |
| Pranshurs/ylemis-india-pii-benchmark | GSTIN | 1 | 1 | 405 | 0 | 0 |
| Pranshurs/ylemis-india-pii-benchmark | PAN | 1 | 1 | 2567 | 0 | 0 |
| somukandula/maskara-indian-pii-200k | AADHAAR | 0.83 | 0.078 | 78 | 16 | 922 |
| somukandula/maskara-indian-pii-200k | GSTIN | None | None | 0 | 0 | 0 |
| somukandula/maskara-indian-pii-200k | PAN | 1 | 0.705 | 282 | 0 | 118 |

### Prompt-injection detection on CPU (`e25_injection_detection`)

GPU: cpu  ·  data: `h/e25_injection_detection.json`

- dataset: deepset/prompt-injections test
- note: Prompt Guard 2 is gated; it runs only with an HF token whose account accepted Meta's license.
- not_run: ["meta-llama/Llama-Prompt-Guard-2-22M"]

![e25_injection_detection](charts/e25_injection_detection.png)

| model | detection_rate | false_alarm_rate | p50_ms | p95_ms | examples |
|---|---|---|---|---|---|
| protectai/deberta-v3-base-prompt-injection-v2 | 0.367 | 0 | 123 | 203 | 116 |

## Not run


