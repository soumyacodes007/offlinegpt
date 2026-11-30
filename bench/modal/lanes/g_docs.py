"""Lane G (1x L4): documents. OCR quality, search quality and the permission filter's cost.

#21 OCR accuracy by scan quality (synthetic scans of known text, so the truth is exact)
#23 search: keyword (Postgres full text) / vector (pgvector) / hybrid (RRF) / hybrid + rerank
#31 filtered retrieval: latency and recall as the share of documents a user may see falls
#32 cross-permission cache: does a cached prompt speed up a user in another `cache_salt`?
#39 ingestion throughput (OCR and embedding), #40 embedding batch size, #44 rerank depth
#22 (drawings) is not built: it needs real DXF files.
"""

from __future__ import annotations

import asyncio
import base64
import io
import random
import re
import subprocess
import time

import httpx
import numpy as np

from config import Lab
from lab import agent_client
from lab.recorders import GpuSampler
from lab.results import LaneResults
from lab.vllm_proc import VllmServer

PG = "host=127.0.0.1 user=postgres password=lab dbname=postgres"
RRF_K = 60


def run(lab: Lab, results: LaneResults) -> None:
    with GpuSampler(results.raw / "gpu.csv"):
        corpus, queries, qrels = _scifact(lab)
        with VllmServer(lab.models.ocr, args=["--max-model-len", "8192", "--gpu-memory-utilization", "0.55", "--limit-mm-per-prompt", '{"image": 1}'],
                        log_dir=results.raw, name="ocr") as ocr:
            _ocr(lab, results, ocr, corpus)
            _cache_salt(lab, results, ocr)
        _search(lab, results, corpus, queries, qrels)
    results.skip("e22_drawings", "Needs real engineering drawings (DXF); none are in the lab yet.")


def _scifact(lab: Lab) -> tuple[dict[str, str], dict[str, str], dict[str, set[str]]]:
    from datasets import load_dataset

    corpus = {row["_id"]: f"{row['title']}. {row['text']}" for row in load_dataset("BeIR/scifact", "corpus", split="corpus")}
    all_queries = {row["_id"]: row["text"] for row in load_dataset("BeIR/scifact", "queries", split="queries")}
    qrels: dict[str, set[str]] = {}
    for row in load_dataset("BeIR/scifact-qrels", split="test"):
        qrels.setdefault(str(row["query-id"]), set()).add(str(row["corpus-id"]))
    chosen = sorted(qrels)[: lab.retrieval_queries]
    return corpus, {qid: all_queries[qid] for qid in chosen if qid in all_queries}, {qid: qrels[qid] for qid in chosen}


# ---------- OCR ----------

def _render(text: str, quality: str, seed: int) -> bytes:
    from PIL import Image, ImageDraw, ImageFilter, ImageFont

    font = ImageFont.load_default(size=22)
    words, lines, line = text.split(), [], ""
    for word in words:
        if len(line) + len(word) > 70:
            lines.append(line)
            line = word
        else:
            line = f"{line} {word}".strip()
    lines.append(line)
    image = Image.new("L", (1240, 60 + 32 * len(lines)), 255)
    draw = ImageDraw.Draw(image)
    for index, row in enumerate(lines):
        draw.text((40, 30 + 32 * index), row, fill=0, font=font)
    rng = random.Random(seed)
    if quality in ("blurred", "skewed"):
        image = image.filter(ImageFilter.GaussianBlur(1.4))
    if quality == "skewed":
        image = image.rotate(rng.uniform(2, 4), expand=True, fillcolor=255)
    if quality == "noisy":
        pixels = np.array(image, dtype=np.int16) + np.random.default_rng(seed).normal(0, 40, (image.height, image.width)).astype(np.int16)
        image = Image.fromarray(np.clip(pixels, 0, 255).astype(np.uint8))
    buffer = io.BytesIO()
    image.save(buffer, format="JPEG", quality=20 if quality == "noisy" else 90)
    return buffer.getvalue()


def _cer(truth: str, guess: str) -> float:
    from rapidfuzz.distance import Levenshtein

    clean = lambda value: re.sub(r"\s+", " ", value).strip()  # noqa: E731
    return Levenshtein.distance(clean(truth), clean(guess)) / max(1, len(clean(truth)))


def _ocr(lab: Lab, results: LaneResults, ocr: VllmServer, corpus: dict[str, str]) -> None:
    texts = [text[:900] for text in list(corpus.values())[: lab.ocr_pages]]
    rows = []
    seconds_per_page = []
    for quality in ("clean", "blurred", "noisy", "skewed"):
        bodies = []
        for index, text in enumerate(texts):
            image = base64.b64encode(_render(text, quality, index)).decode()
            bodies.append({"model": lab.models.ocr, "max_tokens": 600, "temperature": 0, "messages": [{"role": "user", "content": [
                {"type": "image_url", "image_url": {"url": f"data:image/jpeg;base64,{image}"}},
                {"type": "text", "text": "Transcribe all the text in this image exactly. Output only the text."}]}]})
        began = time.monotonic()
        records = asyncio.run(agent_client.run_flat(agent_client.to_url(ocr.url), bodies, concurrency=8))
        elapsed = time.monotonic() - began
        seconds_per_page.append(elapsed / len(bodies))
        # run_flat keeps answers in request order of completion; match them back by session id.
        answers = {record.session: str(record.extra.get("answer", "")) for record in records}
        cers = [_cer(text, answers.get(f"req-{index}", "")) for index, text in enumerate(texts)]
        rows.append({"quality": quality, "pages": len(texts), "accuracy": 1 - float(np.mean(cers)), "cer_p90": float(np.percentile(cers, 90)),
                     "pages_per_minute": 60 / (elapsed / len(bodies))})
    results.save("e21_ocr_quality", "OCR accuracy (1 - character error rate) by scan quality", rows, model=lab.models.ocr,
                 data="synthetic scans of BEIR SciFact abstracts")
    results.save("e39_ingestion_ocr", "OCR pages per minute (the ingestion bottleneck)",
                 [{"stage": "ocr", "pages_per_minute": 60 / float(np.mean(seconds_per_page))}], model=lab.models.ocr)


def _cache_salt(lab: Lab, results: LaneResults, server: VllmServer) -> None:
    """A user with access warms the cache; another user's identical prompt in a different salt must not get faster."""
    secret = agent_client.filler(3000, 99)
    rows = []

    async def timed(salt: str) -> float | None:
        record = agent_client.Record(session=salt, turn=0, started=0)
        async with httpx.AsyncClient() as client:
            await agent_client.stream_chat(client, server.url, {"model": lab.models.ocr, "max_tokens": 4, "cache_salt": salt,
                                                                "messages": [{"role": "user", "content": secret}]}, {}, record)
        return record.ttft

    for attempt in range(5 if not lab.dry else 2):
        server.reset_prefix_cache()
        cold = asyncio.run(timed("dept-finance"))
        warm_same = asyncio.run(timed("dept-finance"))
        other_salt = asyncio.run(timed("dept-plant"))
        rows.append({"attempt": attempt, "cold_s": cold, "same_salt_warm_s": warm_same, "other_salt_s": other_salt})
    results.save("e32_cache_salt", "Time to first token: cache owner vs a user in another permission salt", rows, model=lab.models.ocr)


# ---------- search ----------

def _postgres() -> object:
    import psycopg

    subprocess.run(["pg_ctlcluster", "16", "main", "start"], check=False)
    subprocess.run(["su", "postgres", "-c", "psql -c \"ALTER USER postgres PASSWORD 'lab'\""], check=True, capture_output=True)
    connection = psycopg.connect(PG, autocommit=True)
    connection.execute("CREATE EXTENSION IF NOT EXISTS vector")
    return connection


def _search(lab: Lab, results: LaneResults, corpus: dict[str, str], queries: dict[str, str], qrels: dict[str, set[str]]) -> None:
    from pgvector.psycopg import register_vector
    from sentence_transformers import CrossEncoder, SentenceTransformer

    embedder = SentenceTransformer(lab.models.embedding, device="cuda")
    ids = list(corpus)
    texts = [corpus[doc_id] for doc_id in ids]

    # #40: embedding throughput by batch size (on a slice), then embed everything with the best one.
    batch_rows = []
    for batch in (8, 32, 128):
        sample = texts[: min(len(texts), 1024)]
        began = time.monotonic()
        embedder.encode(sample, batch_size=batch, normalize_embeddings=True)
        batch_rows.append({"batch_size": batch, "chunks_per_second": len(sample) / (time.monotonic() - began)})
    results.save("e40_embedding_batch", "Embedding throughput by batch size", batch_rows, model=lab.models.embedding)
    best = max(batch_rows, key=lambda row: row["chunks_per_second"])["batch_size"]
    vectors = embedder.encode(texts, batch_size=int(best), normalize_embeddings=True)
    query_ids = list(queries)
    query_vectors = embedder.encode([queries[qid] for qid in query_ids], prompt_name="query", normalize_embeddings=True)

    connection = _postgres()
    register_vector(connection)
    rng = random.Random(7)
    connection.execute("DROP TABLE IF EXISTS chunk")
    connection.execute(f"CREATE TABLE chunk (id text primary key, dept int not null, body text not null, "
                       f"tsv tsvector generated always as (to_tsvector('english', body)) stored, embedding vector({vectors.shape[1]}) not null)")
    with connection.cursor() as cursor:
        with cursor.copy("COPY chunk (id, dept, body, embedding) FROM STDIN WITH (FORMAT BINARY)") as copy:
            copy.set_types(["text", "int4", "text", "vector"])
            for doc_id, text, vector in zip(ids, texts, vectors):
                copy.write_row((doc_id, rng.randrange(100), text, vector))
    began = time.monotonic()
    connection.execute("CREATE INDEX ON chunk USING hnsw (embedding vector_cosine_ops)")
    connection.execute("CREATE INDEX ON chunk USING gin (tsv)")
    connection.execute("CREATE INDEX ON chunk (dept)")
    index_seconds = time.monotonic() - began

    def keyword(text: str, limit: int) -> list[str]:
        words = re.findall(r"[A-Za-z0-9]+", text)
        if not words:
            return []
        query = " | ".join(words)
        return [row[0] for row in connection.execute(
            "SELECT id FROM chunk WHERE tsv @@ to_tsquery('english', %s) ORDER BY ts_rank_cd(tsv, to_tsquery('english', %s)) DESC LIMIT %s",
            (query, query, limit))]

    def vector(embedding: np.ndarray, limit: int, depts: list[int] | None = None) -> list[str]:
        if depts is None:
            return [row[0] for row in connection.execute("SELECT id FROM chunk ORDER BY embedding <=> %s LIMIT %s", (embedding, limit))]
        return [row[0] for row in connection.execute(
            "SELECT id FROM chunk WHERE dept = ANY(%s) ORDER BY embedding <=> %s LIMIT %s", (depts, embedding, limit))]

    def fuse(*rankings: list[str]) -> list[str]:
        scores: dict[str, float] = {}
        for ranking in rankings:
            for rank, doc_id in enumerate(ranking):
                scores[doc_id] = scores.get(doc_id, 0.0) + 1 / (RRF_K + rank + 1)
        return sorted(scores, key=scores.__getitem__, reverse=True)

    reranker = CrossEncoder(lab.models.reranker, device="cuda")
    ks = (1, 5, 10, 20, 50, 100)
    found: dict[str, list[list[str]]] = {name: [] for name in ("keyword", "vector", "hybrid", "hybrid_rerank")}
    depth_rows = []
    for depth in (20, 50, 100):
        depth_rows.append({"depth": depth, "seconds": 0.0, "hits_at_10": 0.0})
    for qid, embedding in zip(query_ids, query_vectors):
        by_keyword = keyword(queries[qid], 100)
        by_vector = vector(embedding, 100)
        hybrid = fuse(by_keyword, by_vector)[:100]
        found["keyword"].append(by_keyword)
        found["vector"].append(by_vector)
        found["hybrid"].append(hybrid)
        for row in depth_rows:
            candidates = hybrid[: row["depth"]]
            began = time.monotonic()
            scores = reranker.predict([(queries[qid], corpus[doc_id]) for doc_id in candidates]) if candidates else []
            row["seconds"] += time.monotonic() - began
            reranked = [doc_id for _, doc_id in sorted(zip(scores, candidates), reverse=True)]
            row["hits_at_10"] += len(set(reranked[:10]) & qrels[qid]) / len(qrels[qid])
            if row["depth"] == 50:
                found["hybrid_rerank"].append(reranked + hybrid[50:])
    recall_rows = []
    for method, rankings in found.items():
        for k in ks:
            recall = float(np.mean([len(set(ranking[:k]) & qrels[qid]) / len(qrels[qid]) for qid, ranking in zip(query_ids, rankings)]))
            recall_rows.append({"method": method, "k": k, "recall": recall})
    results.save("e23_search", "Recall@k: keyword vs vector vs hybrid vs hybrid + rerank", recall_rows, data="BEIR SciFact test",
                 documents=len(ids), queries=len(query_ids), index_build_seconds=index_seconds, embedding=lab.models.embedding, reranker=lab.models.reranker)
    results.save("e44_rerank_depth", "Rerank depth: quality gained vs time spent",
                 [{"depth": row["depth"], "recall_at_10": row["hits_at_10"] / len(query_ids), "ms_per_query": row["seconds"] / len(query_ids) * 1000}
                  for row in depth_rows], reranker=lab.models.reranker)

    # #31: the permission filter runs inside the query; does it stay fast and complete as access narrows?
    connection.execute("SET hnsw.iterative_scan = relaxed_order")
    filter_rows = []
    for share in (100, 50, 10, 1):
        depts = list(range(share))
        latencies, recalls = [], []
        for embedding in query_vectors[: min(100, len(query_vectors))]:
            began = time.monotonic()
            got = vector(embedding, 10, depts)
            latencies.append(time.monotonic() - began)
            exact = [row[0] for row in connection.execute(
                "SELECT id FROM chunk WHERE dept = ANY(%s) ORDER BY (embedding <=> %s) + 0 LIMIT 10", (depts, embedding))]
            recalls.append(len(set(got) & set(exact)) / max(1, len(exact)))
        filter_rows.append({"allowed_share_percent": share, "p50_ms": float(np.percentile(latencies, 50)) * 1000,
                            "p95_ms": float(np.percentile(latencies, 95)) * 1000, "recall_vs_exact": float(np.mean(recalls))})
    results.save("e31_filtered_retrieval", "Vector search inside the permission filter as access narrows", filter_rows, documents=len(ids))
