"""Lane G (1x L40S): documents. OCR quality, search quality and the permission filter's cost.

#21 OCR accuracy on real Hindi and English scans: Tesseract (what the control service ships,
    OCR_ENGINE=tesseract) vs Inkling 2 Mini reading the page (OCR_ENGINE=vision)
    - printed text blocks checked by language experts (sarvamai/indic-ocr-bench, Hindi and English)
    - Hindi and bilingual invoices, bills and receipts, clean and as carbon copies and photocopies
      (hyperbots-inc/synthetic-hindi-business-documents)
#23 search quality of the shipped search, keyword / vector / hybrid (+ a lab-only rerank):
    - Hindi government documents end to end: page scans -> each OCR engine -> shipped search,
      Hindi questions (jinaai/hindi-gov-vqa_beir)
    - English baseline (BEIR SciFact)
#31 filtered retrieval through the shipped permission filter: latency and recall as access narrows (SciFact)
#45 RAG answers in Hindi: shipped search -> Inkling answers only from the results (ai4bharat/IndicQA, Hindi):
    is the answer right, was the right passage found, does it say NOT FOUND when the passage has no answer
#46 RAG answers on regulator circulars (opnsrcntrbtrian/sebi-circulars, 56 questions): refuses off-topic
    questions, names the right circular, never relies on a replaced (superseded) one
#32 cross-permission cache: does a cached prompt speed up a user in another `cache_salt`?
#39 ingestion throughput (OCR), #40 embedding batch size, #44 rerank depth
#22 drawings: a drawing's dimensions read by the DXF tool, by Inkling from the whole sheet, and from
    tiles (seeded synthetic plates; no public DXF set has known dimensions; see lab/drawings.py)
"""

from __future__ import annotations

import asyncio
import base64
import io
import json
import os
import random
import re
import subprocess
import tempfile
import time
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass
from pathlib import Path

import httpx
import numpy as np
from config import DATASETS, Lab
from lab import agent_client, drawings, rag
from lab.recorders import GpuSampler
from lab.results import LaneResults
from lab.vllm_proc import VllmServer

PG_URL = "postgres://postgres:lab@127.0.0.1:5432/postgres"
RRF_K = 60
# Same languages the control service passes to Tesseract by default (OCR_LANGUAGES).
TESSERACT_LANGUAGES = "eng+hin"
# Same instruction the control service gives a vision model (VISION_PROMPT in knowledge/ocr.ts).
VISION_PROMPT = ("Transcribe all text on this page exactly as written, in its original language or languages (for example Hindi and English). "
                 "Keep headings, list items and table rows on their own lines. Output only the text.")


@dataclass(frozen=True)
class Page:
    id: str
    slice: str
    image: bytes
    truth: str


def run(lab: Lab, results: LaneResults) -> None:
    with GpuSampler(results.raw / "gpu.csv"):
        gov_pages, gov_queries, gov_qrels = _hindi_gov(lab)
        if results.wants("ocr") or results.wants("drawings"):
            with VllmServer(lab.models.ocr, args=["--max-model-len", "32768", "--gpu-memory-utilization", "0.6", "--limit-mm-per-prompt", '{"image": 1}'],
                            log_dir=results.raw, name="ocr") as ocr:
                if results.wants("ocr"):
                    _ocr(lab, results, ocr, _ocr_blocks(lab) + _ocr_documents(lab), gov_pages)
                    _cache_salt(lab, results, ocr)
                    _rag_hindi(lab, results, ocr)
                    _rag_circulars(lab, results, ocr)
                if results.wants("drawings"):
                    _drawings(lab, results, ocr)
        if not results.wants("search"):
            return
        for engine in ("tesseract", "inkling"):
            texts = json.loads((results.raw / f"hindi-gov-{engine}.json").read_text(encoding="utf-8"))
            _search(lab, results, f"hindi_gov_{engine}", texts, gov_queries, gov_qrels, full=False,
                    data=f"jinaai/hindi-gov-vqa_beir: page scans read by {engine}, Hindi questions")
        corpus, queries, qrels = _scifact(lab)
        _search(lab, results, "scifact", corpus, queries, qrels, full=True, data="BEIR SciFact test")


def _jpeg(image: object) -> bytes:
    from PIL import Image

    assert isinstance(image, Image.Image)
    buffer = io.BytesIO()
    image.convert("RGB").save(buffer, format="JPEG", quality=92)
    return buffer.getvalue()


def _ocr_blocks(lab: Lab) -> list[Page]:
    from datasets import load_dataset

    repo, split = DATASETS["ocr_blocks"]
    # Only this split's file (about 95 MB), not the whole benchmark.
    data = load_dataset(repo, data_files={split: f"{split}/*.parquet"}, split=split)
    pages: list[Page] = []
    for language, code in (("Hindi", "hi"), ("English", "en")):
        rows = data.filter(lambda row, wanted=language: row["language"] == wanted)
        for row in rows.select(range(min(len(rows), lab.ocr_pages))):
            pages.append(Page(row["image_name"], f"text block ({code})", _jpeg(row["image"]), row["gt"]))
    return pages


def _ocr_documents(lab: Lab) -> list[Page]:
    from datasets import load_dataset

    repo, split = DATASETS["ocr_documents"]
    pages: list[Page] = []
    counts: dict[str, int] = {}
    for row in load_dataset(repo, split=split):
        condition = str(row["copy_condition"] or "clean")
        if counts.get(condition, 0) >= lab.ocr_pages:
            continue
        counts[condition] = counts.get(condition, 0) + 1
        pages.append(Page(row["id"], f"business document ({condition})", _jpeg(row["image"]), row["ocr_text"]))
    return pages


def _hindi_gov(lab: Lab) -> tuple[list[Page], dict[str, str], dict[str, set[str]]]:
    from datasets import load_dataset

    repo, split = DATASETS["hindi_gov"]
    corpus = load_dataset(repo, "corpus", split=split)
    corpus = corpus.select(range(min(len(corpus), lab.gov_pages)))
    pages = [Page(str(row["corpus-id"]), "hindi government page", _jpeg(row["image"]), "") for row in corpus]
    kept = {page.id for page in pages}
    qrels: dict[str, set[str]] = {}
    for row in load_dataset(repo, "qrels", split=split):
        if str(row["corpus-id"]) in kept:
            qrels.setdefault(str(row["query-id"]), set()).add(str(row["corpus-id"]))
    queries = {str(row["query-id"]): row["query"] for row in load_dataset(repo, "queries", split=split) if str(row["query-id"]) in qrels}
    return pages, queries, {qid: qrels[qid] for qid in queries}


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

def _clean(value: str) -> str:
    return re.sub(r"\s+", " ", value).strip()


def _cer(truth: str, guess: str) -> float:
    from rapidfuzz.distance import Levenshtein

    return min(1.0, Levenshtein.distance(_clean(truth), _clean(guess)) / max(1, len(_clean(truth))))


def _word_recall(truth: str, guess: str) -> float:
    """Share of the true words found anywhere in the output: fair to engines that read a page's columns in another order."""
    words = _clean(truth).split()
    found = set(_clean(guess).split())
    return sum(word in found for word in words) / max(1, len(words))


def _tesseract(page: Page) -> str:
    with tempfile.NamedTemporaryFile(suffix=".jpg") as image:
        image.write(page.image)
        image.flush()
        # One OpenMP thread each: 8 Tesseracts that each start a thread per core swamp the machine.
        try:
            run = subprocess.run(["tesseract", image.name, "stdout", "-l", TESSERACT_LANGUAGES], capture_output=True, text=True,
                                 timeout=300, check=False, env={**os.environ, "OMP_THREAD_LIMIT": "1"})
        except subprocess.TimeoutExpired:
            return ""  # scored as a failed read
    return run.stdout


def _read_tesseract(pages: list[Page]) -> tuple[dict[str, str], float]:
    began = time.monotonic()
    with ThreadPoolExecutor(8) as pool:
        texts = dict(zip((page.id for page in pages), pool.map(_tesseract, pages)))
    return texts, time.monotonic() - began


def _read_vision(lab: Lab, server: VllmServer, pages: list[Page]) -> tuple[dict[str, str], float]:
    bodies = [{"model": lab.models.ocr, "max_tokens": 6144, "temperature": 0, "reasoning_effort": "low", "messages": [{"role": "user", "content": [
        {"type": "image_url", "image_url": {"url": f"data:image/jpeg;base64,{base64.b64encode(page.image).decode()}"}},
        {"type": "text", "text": VISION_PROMPT}]}]} for page in pages]
    began = time.monotonic()
    records = asyncio.run(agent_client.run_flat(agent_client.to_url(server.url), bodies, concurrency=8))
    # run_flat names each request after its position; map answers back to pages.
    answers = {record.session: str(record.extra.get("answer", "")) for record in records}
    return {page.id: answers.get(f"req-{index}", "") for index, page in enumerate(pages)}, time.monotonic() - began


def _ocr(lab: Lab, results: LaneResults, server: VllmServer, graded: list[Page], gov_pages: list[Page]) -> None:
    """Grade both engines on pages with known text, then read the Hindi government pages with both for #23."""
    engines = {"tesseract": lambda pages: _read_tesseract(pages), "inkling": lambda pages: _read_vision(lab, server, pages)}
    rows = []
    speed = []
    gov_text: dict[str, dict[str, str]] = {}
    for engine, read in engines.items():
        texts, seconds = read(graded)
        speed.append({"engine": engine, "pages_per_minute": 60 * len(graded) / seconds if seconds else None,
                      "hardware": "8 CPU cores" if engine == "tesseract" else results.gpu})
        for slice_name in sorted({page.slice for page in graded}):
            chosen = [page for page in graded if page.slice == slice_name]
            cers = [_cer(page.truth, texts[page.id]) for page in chosen]
            rows.append({"engine": engine, "slice": slice_name, "pages": len(chosen), "accuracy": 1 - float(np.mean(cers)),
                         "cer_p90": float(np.percentile(cers, 90)),
                         "word_recall": float(np.mean([_word_recall(page.truth, texts[page.id]) for page in chosen]))})
        gov_text[engine], _ = read(gov_pages)
    results.save("e21_ocr_quality", "OCR accuracy (1 - character error rate) on Hindi and English scans, by engine", rows,
                 model=lab.models.ocr, tesseract_languages=TESSERACT_LANGUAGES,
                 data=f"{DATASETS['ocr_blocks'][0]} (Hindi, English); {DATASETS['ocr_documents'][0]} (by copy condition)",
                 note="Business-document truth is in the generator's reading order; word_recall ignores order.")
    results.save("e39_ingestion_ocr", "OCR pages per minute (the ingestion bottleneck)", speed, model=lab.models.ocr)
    for engine, texts in gov_text.items():
        (results.raw / f"hindi-gov-{engine}.json").write_text(json.dumps(texts, ensure_ascii=False), encoding="utf-8")


DRAWINGS = 40
DRAWINGS_DRY = 4


def _drawings(lab: Lab, results: LaneResults, server: VllmServer) -> None:
    """#22: the same dimensions read by the DXF tool (CPU), by Inkling from the whole sheet, and from four tiles."""
    sheets = [drawings.make(seed) for seed in range(DRAWINGS_DRY if lab.dry else DRAWINGS)]

    def ask(images: list[bytes], prompt: str) -> tuple[list[str], float]:
        bodies = [{"model": lab.models.ocr, "max_tokens": 2048, "temperature": 0, "reasoning_effort": "low", "messages": [{"role": "user", "content": [
            {"type": "image_url", "image_url": {"url": f"data:image/png;base64,{base64.b64encode(image).decode()}"}},
            {"type": "text", "text": prompt}]}]} for image in images]
        began = time.monotonic()
        records = asyncio.run(agent_client.run_flat(agent_client.to_url(server.url), bodies, concurrency=8))
        answers = {record.session: str(record.extra.get("answer", "")) for record in records}
        return [answers.get(f"req-{index}", "") for index in range(len(images))], time.monotonic() - began

    began = time.monotonic()
    answers = {"dxf": [drawings.parse_dxf(sheet.dxf) for sheet in sheets]}
    seconds = {"dxf": time.monotonic() - began}
    answers["image"], seconds["image"] = ask([sheet.png for sheet in sheets], drawings.PROMPT)
    tile_answers, seconds["tiles"] = ask([tile for sheet in sheets for tile in drawings.tiles(sheet.png)], drawings.TILE_PROMPT)
    answers["tiles"] = ["\n".join(tile_answers[index * 4:index * 4 + 4]) for index in range(len(sheets))]
    rows = []
    for method, said in answers.items():
        graded = [drawings.grade(sheet, answer) for sheet, answer in zip(sheets, said)]
        for slice_name, keep in (("all plates", lambda sheet: True), ("large plates (small text)", lambda sheet: sheet.large),
                                 ("small plates", lambda sheet: not sheet.large)):
            chosen = [grade for sheet, grade in zip(sheets, graded) if keep(sheet)]
            if chosen:
                rows.append({"method": method, "slice": slice_name, "drawings": len(chosen),
                             "recall": float(np.mean([grade["recall"] for grade in chosen])),
                             "precision": float(np.mean([grade["precision"] for grade in chosen])),
                             "all_found": float(np.mean([grade["all_found"] for grade in chosen])),
                             "seconds_per_drawing": seconds[method] / len(sheets)})
    (results.raw / "drawings.jsonl").write_text("\n".join(
        json.dumps({"id": sheet.id, "values": sorted(sheet.values), **{method: said[index] for method, said in answers.items()}})
        for index, sheet in enumerate(sheets)), encoding="utf-8")
    results.save("e22_drawings", "Reading a drawing's dimensions: DXF tool vs the whole sheet vs tiles", rows, model=lab.models.ocr,
                 data=f"{len(sheets)} synthetic plates drawn with ezdxf (seeded; no public DXF set has known dimensions)",
                 sheet_pixels=drawings.SHEET_PIXELS, large_plate_mm=drawings.LARGE_PLATE_MM,
                 note="Recall: share of the sheet's dimension values found. Model calls run 8 at a time.")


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
#
# #23 and #31 run the platform's shipped search (platform/apps/control/scripts/knowledge-lab.ts):
# its migrations and schema, the pgvector HNSW index, its permission filter, keyword ranking
# ('simple' full text, websearch syntax) and hybrid fusion. Only embedding and reranking happen here.

PLATFORM_DIR = Path("/lab/platform/apps/control")
SHARES = (100, 50, 10, 1)
# Same threshold as the shipped search (MIN_SIMILARITY in search.ts), so "exact" is a fair reference.
MIN_SIMILARITY = 0.2
RERANK_TOKENS = 512


def _postgres() -> str:
    """Postgres 17 with pgvector, as in the deployment's compose file; returns its URL."""
    subprocess.run(["pg_ctlcluster", "17", "main", "start"], check=False)
    subprocess.run(["su", "postgres", "-c", "psql -c \"ALTER USER postgres PASSWORD 'lab'\""], check=True, capture_output=True)
    return PG_URL


def _shipped_search(results: LaneResults, name: str, ids: list[str], texts: list[str], groups: list[int], vectors: np.ndarray,
                    query_ids: list[str], queries: dict[str, str], query_vectors: np.ndarray, extra: list[dict] | None = None) -> dict:
    work = results.raw / f"knowledge-lab-{name}"
    work.mkdir(parents=True, exist_ok=True)
    with (work / "corpus.jsonl").open("w") as corpus_file:
        for index, (doc_id, text, group, vector) in enumerate(zip(ids, texts, groups, vectors)):
            line = {"id": doc_id, "text": text, "group": group, "embedding": [float(x) for x in vector], **(extra[index] if extra else {})}
            corpus_file.write(json.dumps(line) + "\n")
    with (work / "queries.jsonl").open("w") as query_file:
        for qid, vector in zip(query_ids, query_vectors):
            query_file.write(json.dumps({"id": qid, "text": queries[qid], "embedding": [float(x) for x in vector]}) + "\n")
    with (results.raw / f"knowledge-lab-{name}.log").open("wb") as log:
        subprocess.run(["bun", "scripts/knowledge-lab.ts", _postgres(), str(work / "corpus.jsonl"), str(work / "queries.jsonl"), str(work / "out.json")],
                       cwd=PLATFORM_DIR, stdout=log, stderr=subprocess.STDOUT, check=True)
    return json.loads((work / "out.json").read_text())


def _search(lab: Lab, results: LaneResults, name: str, corpus: dict[str, str], queries: dict[str, str], qrels: dict[str, set[str]],
            *, full: bool, data: str) -> None:
    """Recall of the shipped search on one corpus; `full` also measures embedding batches, rerank depth and the permission filter."""
    from sentence_transformers import CrossEncoder, SentenceTransformer

    embedder = SentenceTransformer(lab.models.embedding, device="cuda")
    ids = list(corpus)
    texts = [corpus[doc_id] for doc_id in ids]

    best = 32
    if full:
        # #40: embedding throughput by batch size (on a slice), then embed everything with the best one.
        batch_rows = []
        for batch in (8, 32, 128):
            sample = texts[: min(len(texts), 1024)]
            began = time.monotonic()
            embedder.encode(sample, batch_size=batch, normalize_embeddings=True)
            batch_rows.append({"batch_size": batch, "chunks_per_second": len(sample) / (time.monotonic() - began)})
        results.save("e40_embedding_batch", "Embedding throughput by batch size", batch_rows, model=lab.models.embedding)
        best = int(max(batch_rows, key=lambda row: row["chunks_per_second"])["batch_size"])
    vectors = embedder.encode(texts, batch_size=int(best), normalize_embeddings=True)
    query_ids = list(queries)
    query_vectors = embedder.encode([queries[qid] for qid in query_ids], prompt_name="query", normalize_embeddings=True)
    rng = random.Random(7)
    groups = [rng.randrange(100) for _ in ids]

    shipped = _shipped_search(results, name, ids, texts, groups, vectors, query_ids, queries, query_vectors)
    methods = ("keyword", "vector", "hybrid")
    found: dict[str, list[list[str]]] = {method: [shipped["methods"][method][qid]["ids"] for qid in query_ids] for method in methods}
    ms = {method: float(np.mean([shipped["methods"][method][qid]["ms"] for qid in query_ids])) for method in methods}

    # The model allows 8,192 tokens; at that length 170 OCR'd pages per question took over 30 minutes. 512 is its usual setting.
    reranker = CrossEncoder(lab.models.reranker, device="cuda", max_length=RERANK_TOKENS)
    ks = (1, 5, 10, 20, 50, 100)
    depth_rows = [{"depth": depth, "seconds": 0.0, "hits_at_10": 0.0} for depth in (20, 50, 100)]
    found["hybrid_rerank"] = []
    for qid, hybrid in zip(query_ids, found["hybrid"]):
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
    results.save(f"e23_search_{name}", f"Recall@k of the shipped search ({name}): keyword vs vector vs hybrid (+ lab rerank)", recall_rows, data=data,
                 documents=len(ids), queries=len(query_ids), load_seconds=shipped["loadSeconds"], ms_per_query=ms,
                 embedding=lab.models.embedding, reranker=lab.models.reranker, rerank_tokens=RERANK_TOKENS,
                 code="platform/apps/control/src/knowledge/search.ts via scripts/knowledge-lab.ts; reranking is not shipped")
    if not full:
        return
    results.save("e44_rerank_depth", "Rerank depth: quality gained vs time spent",
                 [{"depth": row["depth"], "recall_at_10": row["hits_at_10"] / len(query_ids), "ms_per_query": row["seconds"] / len(query_ids) * 1000}
                  for row in depth_rows], reranker=lab.models.reranker)

    # #31: the shipped permission filter runs inside the HNSW scan; does it stay fast and complete as access narrows?
    group_array = np.array(groups)
    filter_rows = []
    for share in SHARES:
        measured = shipped["filtered"][str(share)]
        allowed = np.flatnonzero(group_array < share)
        latencies, recalls = [], []
        for qid, query_vector in zip(query_ids, query_vectors):
            if qid not in measured:
                continue
            similarity = vectors[allowed] @ query_vector
            order = np.argsort(-similarity)[:10]
            exact = [ids[allowed[index]] for index in order if similarity[index] >= MIN_SIMILARITY]
            latencies.append(measured[qid]["ms"])
            recalls.append(len(set(measured[qid]["ids"]) & set(exact)) / max(1, len(exact)))
        filter_rows.append({"allowed_share_percent": share, "p50_ms": float(np.percentile(latencies, 50)), "p95_ms": float(np.percentile(latencies, 95)),
                            "recall_vs_exact": float(np.mean(recalls))})
    results.save("e31_filtered_retrieval", "Shipped vector search inside the permission filter as access narrows", filter_rows, documents=len(ids),
                 code="semanticCandidates in platform/apps/control/src/knowledge/search.ts (HNSW, iterative scan)")


# ---------- RAG answers ----------
#
# The shipped search finds passages (hybrid, as the MCP search_knowledge tool runs it), they are shown to
# Inkling the way that tool prints them, and Inkling must answer only from them. Scoring is in lab/rag.py.

def _rag_retrieve(lab: Lab, results: LaneResults, name: str, docs: list[rag.Doc], queries: dict[str, str]) -> dict[str, list[str]]:
    """Top hybrid hits of the shipped search for each question (ids in rank order, replaced documents last)."""
    from sentence_transformers import SentenceTransformer

    embedder = SentenceTransformer(lab.models.embedding, device="cuda")
    embedder.max_seq_length = 2048
    vectors = embedder.encode([doc.text for doc in docs], batch_size=16, normalize_embeddings=True)
    query_ids = list(queries)
    query_vectors = embedder.encode([queries[qid] for qid in query_ids], prompt_name="query", normalize_embeddings=True)
    extra = [{"title": doc.title, **({"supersededBy": doc.superseded_by} if doc.superseded_by else {})} for doc in docs]
    shipped = _shipped_search(results, name, [doc.id for doc in docs], [doc.text for doc in docs], [0] * len(docs), vectors,
                              query_ids, queries, query_vectors, extra)
    return {qid: shipped["methods"]["hybrid"][qid]["ids"][: rag.TOP_K] for qid in query_ids}


def _rag_answers(lab: Lab, server: VllmServer, prompts: list[str]) -> list[str]:
    bodies = [{"model": lab.models.ocr, "max_tokens": 2048, "temperature": 0, "reasoning_effort": "low",
               "messages": [{"role": "system", "content": rag.SYSTEM}, {"role": "user", "content": prompt}]} for prompt in prompts]
    records = asyncio.run(agent_client.run_flat(agent_client.to_url(server.url), bodies, concurrency=8))
    answers = {record.session: str(record.extra.get("answer", "")) for record in records}
    return [answers.get(f"req-{index}", "") for index in range(len(prompts))]


def _write_rows(path: Path, rows: list[dict]) -> None:
    path.write_bytes("".join(json.dumps(row, ensure_ascii=False) + "\n" for row in rows).encode())


def _rag_hindi(lab: Lab, results: LaneResults, server: VllmServer) -> None:
    from huggingface_hub import hf_hub_download

    repo, file = DATASETS["rag_hindi"]
    docs, questions = rag.indicqa(Path(hf_hub_download(repo, file, repo_type="dataset")), lab.rag_questions)
    by_id = {doc.id: doc for doc in docs}
    hits = _rag_retrieve(lab, results, "rag-hindi", docs, {q.id: q.question for q in questions})
    answers = _rag_answers(lab, server, [rag.prompt(q.question, [by_id[i] for i in hits[q.id]]) for q in questions])
    rows = [rag.grade_indicqa(q, hits[q.id], answer) for q, answer in zip(questions, answers)]
    _write_rows(results.raw / "rag-hindi.jsonl", rows)
    results.save("e45_rag_hindi", "Hindi RAG: shipped search, then Inkling answering only from the results", rag.summary_indicqa(rows),
                 model=lab.models.ocr, data=f"{repo} ({file}): {len(docs)} passages, {len(questions)} questions", top_k=rag.TOP_K,
                 note="Correct = the expert's answer appears in the reply. Unanswerable = the passage has no answer; the right reply is NOT FOUND.")


def _rag_circulars(lab: Lab, results: LaneResults, server: VllmServer) -> None:
    from huggingface_hub import hf_hub_download

    repo, files = DATASETS["rag_circulars"]
    eval_file, corpus_file = files.split(",")
    docs, questions = rag.circulars(Path(hf_hub_download(repo, eval_file, repo_type="dataset")),
                                    Path(hf_hub_download(repo, corpus_file, repo_type="dataset")))
    by_id = {doc.id: doc for doc in docs}
    hits = _rag_retrieve(lab, results, "rag-circulars", docs, {q.id: q.query for q in questions})
    answers = _rag_answers(lab, server, [rag.prompt(q.query, [by_id[i] for i in hits[q.id]]) for q in questions])
    rows = [rag.grade_circular(q, hits[q.id], answer, by_id) for q, answer in zip(questions, answers)]
    _write_rows(results.raw / "rag-circulars.jsonl", rows)
    replaced = sum(bool(doc.superseded_by) for doc in docs)
    results.save("e46_rag_circulars", "Circulars RAG: refusals, the right circular, and no replaced circulars", rag.summary_circulars(rows),
                 model=lab.models.ocr, data=f"{repo}: {len(docs)} circulars ({replaced} replaced by one in the set), {len(questions)} questions",
                 top_k=rag.TOP_K, note="The dataset's labels are seeded and not yet reviewed by people; treat these results as indicative.")
