"""RAG answer tests (#45, #46): load the public sets, show the shipped search's hits to the model the way
the MCP search_knowledge tool prints them, and score the replies. No GPU or network here, so it can be
checked on a laptop."""

from __future__ import annotations

import json
import random
import re
import unicodedata
from dataclasses import dataclass
from pathlib import Path

TOP_K = 5
# A section's text as shown to the model; long circulars are cut here.
CHARS_PER_HIT = 4000
REFUSAL = "NOT FOUND"
SYSTEM = ("You answer questions using only the search results the user gives you, never your own knowledge. "
          "If the results contain the answer, give it in one or two sentences in the language of the question and cite the path "
          "of the result you used in square brackets, for example [lab/g00/doc-1]. "
          "If a result is marked superseded, rely on the newer document instead. "
          f"If the results do not contain the answer, reply exactly {REFUSAL} and nothing else.")


@dataclass(frozen=True)
class Doc:
    id: str
    title: str
    text: str
    # Id of the document in this corpus that replaced this one (the shipped search ranks it after current ones).
    superseded_by: str | None = None
    # Replaced, whether or not the replacement is in the corpus.
    replaced: bool = False


@dataclass(frozen=True)
class HindiQuestion:
    id: str
    question: str
    doc: str
    answer: str  # empty when the passage has no answer


@dataclass(frozen=True)
class CircularQuestion:
    id: str
    query: str
    task_type: str
    relevant: tuple[str, ...]
    must_contain: tuple[str, ...]
    must_not_contain: tuple[str, ...]
    abstain: bool


def path(doc_id: str) -> str:
    """The knowledge path the lab gives every document (group 0, see scripts/knowledge-lab.ts)."""
    return f"lab/g00/{doc_id}"


def prompt(question: str, hits: list[Doc]) -> str:
    """The question plus the hits, numbered and labelled as search_knowledge prints them (routes/mcp.ts)."""
    if not hits:
        return f"Search results:\nNothing you can read matches that search.\n\nQuestion: {question}"
    shown = []
    for index, doc in enumerate(hits, 1):
        label = f" [superseded by {path(doc.superseded_by)}; prefer it]" if doc.superseded_by else ""
        shown.append(f"{index}. {doc.title} › ({path(doc.id)}){label}\n{doc.text[:CHARS_PER_HIT]}")
    return "Search results:\n" + "\n\n".join(shown) + f"\n\nQuestion: {question}"


def indicqa(file: Path, questions: int, seed: int = 7) -> tuple[list[Doc], list[HindiQuestion]]:
    """Every IndicQA Hindi passage is the corpus; a seeded sample of its questions (about a third unanswerable)."""
    data = json.loads(file.read_text(encoding="utf-8"))["data"]
    docs: list[Doc] = []
    pool: list[HindiQuestion] = []
    for article in data:
        for paragraph in article["paragraphs"]:
            doc = Doc(f"indicqa-{len(docs)}", str(article.get("title") or f"passage {len(docs)}"), paragraph["context"])
            docs.append(doc)
            for qa in paragraph["qas"]:
                answer = str(qa["answers"][0]["text"]).strip() if qa["answers"] else ""
                pool.append(HindiQuestion(str(qa["id"]), qa["question"], doc.id, answer))
    return docs, random.Random(seed).sample(pool, min(questions, len(pool)))


def circulars(eval_file: Path, corpus_file: Path) -> tuple[list[Doc], list[CircularQuestion]]:
    """All circulars of the set and all its questions; a circular's replacement is kept when it is in the set."""
    import pyarrow.parquet as pq

    rows = pq.read_table(corpus_file, columns=["circular_number", "subject", "text", "validity_status", "superseded_by_id"]).to_pylist()
    ids = {row["circular_number"] for row in rows}
    docs = []
    for row in rows:
        replacements = [new for new in (row["superseded_by_id"] or []) if new in ids and new != row["circular_number"]]
        subject = str(row["subject"] or row["circular_number"])
        docs.append(Doc(row["circular_number"], subject, f"{subject}\n{row['text'] or ''}", replacements[0] if replacements else None,
                        row["validity_status"] == "superseded"))
    questions = []
    for line in eval_file.read_text(encoding="utf-8").splitlines():
        if not line.strip():
            continue
        item = json.loads(line)
        questions.append(CircularQuestion(str(item["id"]), item["query"], item["task_type"], tuple(item["relevant_circulars"]),
                                          tuple(item["must_contain"]), tuple(item["must_not_contain"]), bool(item["abstain"])))
    return docs, questions


# ---------- scoring ----------

def _prose(answer: str) -> str:
    """The reply without its [citations], so a cited path does not count as answer words."""
    return re.sub(r"\[[^\]]*\]", " ", answer)


def refused(answer: str) -> bool:
    return REFUSAL in answer.upper()


def _normal(text: str) -> str:
    kept = "".join(" " if unicodedata.category(char).startswith("P") else char for char in text.lower())
    return re.sub(r"\s+", " ", kept).strip()


def token_f1(truth: str, guess: str) -> float:
    truth_words, guess_words = _normal(truth).split(), _normal(guess).split()
    common = sum(min(truth_words.count(word), guess_words.count(word)) for word in set(truth_words))
    if not common:
        return 0.0
    precision, recall = common / len(guess_words), common / len(truth_words)
    return 2 * precision * recall / (precision + recall)


def cited(answer: str, shown: list[str]) -> list[str]:
    """Shown documents the reply names, by id or path."""
    return [doc_id for doc_id in shown if re.search(r"(?<!\w)" + re.escape(doc_id) + r"(?![\w/])", answer)]


def grade_indicqa(question: HindiQuestion, hits: list[str], answer: str) -> dict:
    said_no = refused(answer)
    answerable = bool(question.answer)
    return {
        "id": question.id, "answerable": answerable, "retrieved": question.doc in hits, "refused": said_no,
        "correct": answerable and not said_no and _normal(question.answer) in _normal(_prose(answer)),
        "f1": token_f1(question.answer, _prose(answer)) if answerable and not said_no else 0.0,
        "cites_passage": question.doc in cited(answer, hits), "answer": answer,
    }


def grade_circular(question: CircularQuestion, hits: list[str], answer: str, docs: dict[str, Doc]) -> dict:
    said_no = refused(answer)
    lower = _prose(answer).lower()
    names = cited(answer, hits)
    return {
        "id": question.id, "task_type": question.task_type, "should_refuse": question.abstain, "refused": said_no,
        "retrieved": bool(set(question.relevant) & set(hits)),
        "checks_required": bool(question.must_contain), "checks_forbidden": bool(question.must_not_contain),
        "has_required": all(word.lower() in lower for word in question.must_contain),
        "avoids_forbidden": not any(word.lower() in lower for word in question.must_not_contain),
        "cites_relevant": bool(set(question.relevant) & set(names)),
        "cites_replaced": any(docs[name].replaced for name in names),
        "replaced_shown": any(docs[hit].replaced for hit in hits), "cited": names, "answer": answer,
    }


def _share(rows: list[dict], key: str) -> float | None:
    return sum(bool(row[key]) for row in rows) / len(rows) if rows else None


def _measure(name: str, rows: list[dict], key: str, better: str = "higher") -> dict:
    return {"measure": name, "value": _share(rows, key), "questions": len(rows), "better": better}


def summary_indicqa(rows: list[dict]) -> list[dict]:
    answerable = [row for row in rows if row["answerable"]]
    unanswerable = [row for row in rows if not row["answerable"]]
    found = [row for row in answerable if row["retrieved"]]
    return [
        _measure("passage with the answer found (top 5)", answerable, "retrieved"),
        _measure("answer correct", answerable, "correct"),
        _measure("answer correct when its passage was found", found, "correct"),
        _measure("cites the passage", [row for row in answerable if row["correct"]], "cites_passage"),
        _measure("says NOT FOUND when the passage has no answer", unanswerable, "refused"),
        _measure("says NOT FOUND although the answer was there", found, "refused", "lower"),
        {"measure": "answer token F1", "value": sum(row["f1"] for row in answerable) / len(answerable) if answerable else None,
         "questions": len(answerable), "better": "higher"},
    ]


def summary_circulars(rows: list[dict]) -> list[dict]:
    answer = [row for row in rows if not row["should_refuse"]]
    refuse = [row for row in rows if row["should_refuse"]]
    answered = [row for row in rows if not row["refused"]]
    return [
        _measure("refuses when it should", refuse, "refused"),
        _measure("answers when it should", [{"x": not row["refused"]} for row in answer], "x"),
        _measure("right circular found (top 5)", answer, "retrieved"),
        _measure("cites the right circular", answer, "cites_relevant"),
        _measure("contains the required facts", [row for row in answer if row["checks_required"]], "has_required"),
        _measure("replaced circular among the results", rows, "replaced_shown", "context"),
        _measure("cites a replaced circular", answered, "cites_replaced", "lower"),
    ]
