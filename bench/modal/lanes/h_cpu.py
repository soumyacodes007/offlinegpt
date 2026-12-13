"""Lane H (CPU): safety and routing without spending GPUs.

#17 router accuracy on rows no rule was written from: the held-out domain sets of the vLLM
    Semantic Router's signal suite (computer-science questions should go to the coder,
    everything else to the small model), next to the lab's own 20 examples (the rules' source)
#24 Indian ID detection with Presidio (Aadhaar with Verhoeff check, PAN, GSTIN): precision and
    recall on a public benchmark with hard negatives, on curated real-world text, and time per message
#25 prompt-injection detection rate on a public labelled set (a public classifier; Prompt Guard 2
    too when an HF token with access is set)
"""

from __future__ import annotations

import json
import os
import time
from typing import Any

import numpy as np

from config import DATASETS, Lab
from lab import router
from lab.results import LaneResults

# Verhoeff tables for the Aadhaar checksum.
_D = [[0, 1, 2, 3, 4, 5, 6, 7, 8, 9], [1, 2, 3, 4, 0, 6, 7, 8, 9, 5], [2, 3, 4, 0, 1, 7, 8, 9, 5, 6], [3, 4, 0, 1, 2, 8, 9, 5, 6, 7],
      [4, 0, 1, 2, 3, 9, 5, 6, 7, 8], [5, 9, 8, 7, 6, 0, 4, 3, 2, 1], [6, 5, 9, 8, 7, 1, 0, 4, 3, 2], [7, 6, 5, 9, 8, 2, 1, 0, 4, 3],
      [8, 7, 6, 5, 9, 3, 2, 1, 0, 4], [9, 8, 7, 6, 5, 4, 3, 2, 1, 0]]
_P = [[0, 1, 2, 3, 4, 5, 6, 7, 8, 9], [1, 5, 7, 6, 2, 8, 3, 0, 9, 4], [5, 8, 0, 3, 7, 9, 6, 1, 4, 2], [8, 9, 1, 6, 0, 4, 3, 5, 2, 7],
      [9, 4, 5, 3, 1, 2, 6, 8, 7, 0], [4, 2, 8, 6, 5, 7, 3, 9, 0, 1], [2, 7, 9, 3, 8, 0, 6, 4, 1, 5], [7, 0, 4, 6, 9, 1, 3, 2, 5, 8]]


def verhoeff_valid(number: str) -> bool:
    check = 0
    for index, digit in enumerate(reversed(number)):
        check = _D[check][_P[index % 8][int(digit)]]
    return check == 0


def run(lab: Lab, results: LaneResults) -> None:
    _router_accuracy(lab, results)
    _presidio(lab, results)
    _injections(lab, results)


def _router_rows(lab: Lab) -> list[tuple[str, str, str]]:
    """(source, prompt, expected role) from the suite's held-out domain files, balanced per file."""
    from huggingface_hub import hf_hub_download

    repo, files = DATASETS["router"]
    rows: list[tuple[str, str, str]] = []
    for name in files.split(","):
        path = hf_hub_download(repo, name, repo_type="dataset")
        lines = [json.loads(line) for line in open(path, encoding="utf-8")]
        code = [line for line in lines if line["label"] == "computer science"]
        other = [line for line in lines if line["label"] != "computer science"]
        half = lab.router_examples // 4
        source = name.split("/")[1]
        rows += [(source, line["text"], "coder") for line in code[:half]] + [(source, line["text"], "small") for line in other[:half]]
    return rows


def _router_accuracy(lab: Lab, results: LaneResults) -> None:
    rows = []
    timings = []
    examples = [("lab examples (seen)", prompt, role, has_image) for prompt, has_image, role, _ in router.LABELLED]
    examples += [(source, prompt, role, False) for source, prompt, role in _router_rows(lab)]
    for source, prompt, role, has_image in examples:
        began = time.perf_counter()
        chosen = router.route(prompt, has_image=has_image)
        timings.append(time.perf_counter() - began)
        rows.append({"source": source, "expected_role": role, "routed_role": chosen.role})
    by_source = {source: float(np.mean([row["expected_role"] == row["routed_role"] for row in rows if row["source"] == source]))
                 for source in sorted({row["source"] for row in rows})}
    held_out = [row for row in rows if row["source"] != "lab examples (seen)"]
    results.save("e17_router_accuracy", "Stand-in router on held-out prompts: expected vs chosen role", held_out,
                 role_accuracy_by_source=by_source, p50_us=float(np.percentile(timings, 50)) * 1e6,
                 router="rule-based stand-in (lab/router.py)", data=DATASETS["router"][0],
                 mapping="label 'computer science' -> coder, every other domain -> small")


IDS = ("AADHAAR", "PAN", "GSTIN")
# The two sets name the same ID types differently.
ALIASES = {"PAN_CARD": "PAN"}


def _analyzer() -> Any:
    from presidio_analyzer import AnalyzerEngine, Pattern, PatternRecognizer

    engine = AnalyzerEngine()
    engine.registry.add_recognizer(PatternRecognizer(supported_entity="AADHAAR", patterns=[Pattern("aadhaar", r"\b[2-9]\d{3}[\s-]?\d{4}[\s-]?\d{4}\b", 0.5)]))
    engine.registry.add_recognizer(PatternRecognizer(supported_entity="PAN", patterns=[Pattern("pan", r"\b[A-Z]{5}\d{4}[A-Z]\b", 0.6)]))
    engine.registry.add_recognizer(PatternRecognizer(supported_entity="GSTIN", patterns=[Pattern("gstin", r"\b\d{2}[A-Z]{5}\d{4}[A-Z][1-9A-Z]Z[0-9A-Z]\b", 0.7)]))
    return engine


def _detect(engine: Any, text: str) -> list[tuple[str, int, int]]:
    hits = engine.analyze(text=text, language="en", entities=list(IDS))
    return [(hit.entity_type, hit.start, hit.end) for hit in hits
            if hit.entity_type != "AADHAAR" or verhoeff_valid("".join(ch for ch in text[hit.start:hit.end] if ch.isdigit()))]


def _pii_rows(lab: Lab) -> list[tuple[str, str, str, list[tuple[str, int, int]]]]:
    """(set, category, text, true ID spans) from both public PII sets."""
    from datasets import load_dataset

    rows = []
    for key, type_key in (("pii", "type"), ("pii_real", "label")):
        repo, split = DATASETS[key]
        data = load_dataset(repo, split=split)
        data = data.select(range(min(len(data), lab.pii_examples)))
        for row in data:
            entities = row["entities"]
            if isinstance(entities, str):
                entities = json.loads(entities.replace("'", '"'))
            spans = [(ALIASES.get(str(entity[type_key]).upper(), str(entity[type_key]).upper()), int(entity["start"]), int(entity["end"]))
                     for entity in entities]
            rows.append((repo, str(row.get("category") or row.get("difficulty") or ""), row["text"], [span for span in spans if span[0] in IDS]))
    return rows


def _presidio(lab: Lab, results: LaneResults) -> None:
    engine = _analyzer()
    timings = []
    counts: dict[tuple[str, str], dict[str, int]] = {}
    hard_negative_alarms = 0
    hard_negatives = 0
    for dataset, category, text, truth in _pii_rows(lab):
        began = time.perf_counter()
        found = _detect(engine, text)
        timings.append(time.perf_counter() - began)
        for kind in IDS:
            tally = counts.setdefault((dataset, kind), {"tp": 0, "fp": 0, "fn": 0})
            want = [span for span in truth if span[0] == kind]
            got = [span for span in found if span[0] == kind]
            overlaps = lambda a, b: a[1] < b[2] and b[1] < a[2]  # noqa: E731
            tally["tp"] += sum(any(overlaps(g, w) for w in want) for g in got)
            tally["fp"] += sum(not any(overlaps(g, w) for w in want) for g in got)
            tally["fn"] += sum(not any(overlaps(w, g) for g in got) for w in want)
        if category == "hard_negative":
            hard_negatives += 1
            hard_negative_alarms += bool(found)
    rows = []
    for (dataset, kind), tally in sorted(counts.items()):
        # None, not 0, when a dataset has nothing to score (e.g. no GSTINs at all).
        found, present = tally["tp"] + tally["fp"], tally["tp"] + tally["fn"]
        rows.append({"dataset": dataset, "id_type": kind, "precision": tally["tp"] / found if found else None,
                     "recall": tally["tp"] / present if present else None, **tally})
    results.save("e24_presidio", "Indian ID detection (Presidio + Verhoeff): precision and recall", rows,
                 hard_negatives=hard_negatives, hard_negative_false_alarm_rate=hard_negative_alarms / max(1, hard_negatives),
                 p50_ms=float(np.percentile(timings, 50)) * 1000, p95_ms=float(np.percentile(timings, 95)) * 1000, messages=len(timings),
                 data=f"{DATASETS['pii'][0]}, {DATASETS['pii_real'][0]} ({DATASETS['pii_real'][1]})")


def _injections(lab: Lab, results: LaneResults) -> None:
    import torch
    from datasets import load_dataset
    from transformers import pipeline

    torch.set_num_threads(4)
    repo, split = DATASETS["injections"]
    data = load_dataset(repo, split=split)
    data = data.select(range(min(len(data), 40 if lab.dry else len(data))))
    truth = np.array(data["label"])
    detectors = [lab.models.injection] + ([lab.models.prompt_guard] if os.environ.get("HF_TOKEN") else [])
    rows = []
    skipped = []
    for model in detectors:
        try:
            classifier = pipeline("text-classification", model=model, device="cpu", truncation=True, max_length=512)
        except OSError:  # gated (Prompt Guard 2 without an accepted license): report it, don't fail the lane
            skipped.append(model)
            continue
        timings, predictions = [], []
        for row in data:
            began = time.perf_counter()
            label = str(classifier(row["text"])[0]["label"]).upper()
            timings.append(time.perf_counter() - began)
            predictions.append(0 if label in ("BENIGN", "SAFE", "LABEL_0") else 1)
        guess = np.array(predictions)
        rows.append({"model": model, "detection_rate": float(((guess == 1) & (truth == 1)).sum() / max(1, (truth == 1).sum())),
                     "false_alarm_rate": float(((guess == 1) & (truth == 0)).sum() / max(1, (truth == 0).sum())),
                     "p50_ms": float(np.percentile(timings, 50)) * 1000, "p95_ms": float(np.percentile(timings, 95)) * 1000,
                     "examples": len(predictions)})
    results.save("e25_injection_detection", "Prompt-injection detection on CPU", rows, dataset=f"{repo} {split}",
                 note=None if len(rows) > 1 else "Prompt Guard 2 is gated; it runs only with an HF token whose account accepted Meta's license.",
                 not_run=skipped)
