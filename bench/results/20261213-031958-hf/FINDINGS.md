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
  sleep/wake cycle. LMCache cannot cache Inkling at all: Inkling has a 4-token sliding-window
  KV group and LMCache needs windows in multiples of its 16-token block ("sliding window size 4
  must be a multiple of tokens_per_block 16"). Native offload is the one to ship.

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

- **LMCache with Inkling (#7, S3)**: not possible with LMCache 0.5.8, which rejects Inkling's
  4-token sliding-window KV group; the LMCache rows are on the Qwen3-8B stand-in (see lane B).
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
