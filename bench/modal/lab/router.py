"""A rule-based stand-in for the vLLM Semantic Router.

It picks a role (small / coder / vision) and a reasoning effort from cheap signals,
and never leaves the caller's allowed set. Charts that use it say "stand-in router".
Swap in the real Semantic Router (lane H measures its accuracy and overhead) once it
is packaged for the lab.
"""

from __future__ import annotations

import re
from dataclasses import dataclass

CODE = re.compile(r"```|\bdef |\bclass |\bfunction\b|\brefactor|\bstack trace|\bcompile|\bunit test|\bregex|\bSQL\b|\bpython\b|\btypescript\b", re.I)
REASON = re.compile(r"step by step|\bprove\b|\bderive\b|\bhow many\b|\bcalculate\b|\bif .* then\b|\bplan\b", re.I)
GREETING = re.compile(r"^\s*(hi|hello|hey|thanks|thank you|ok|good (morning|evening))\b", re.I)


@dataclass(frozen=True)
class Route:
    role: str
    effort: str  # "low" | "high"
    reason: str


def route(prompt: str, *, has_image: bool = False, allowed: frozenset[str] = frozenset({"small", "coder", "vision"})) -> Route:
    wanted, reason = _wanted(prompt, has_image)
    effort = "high" if REASON.search(prompt) or len(prompt) > 1500 else "low"
    if wanted in allowed:
        return Route(wanted, effort, reason)
    # Policy-bounded: fall back inside the allowed set, never outside it.
    for fallback in ("small", "vision", "coder"):
        if fallback in allowed and (fallback != "vision" or has_image):
            return Route(fallback, effort, f"{reason}; {wanted} not allowed for this team")
    raise PermissionError("This team may not use any model that can answer this.")


def _wanted(prompt: str, has_image: bool) -> tuple[str, str]:
    if has_image:
        return "vision", "has image"
    if CODE.search(prompt):
        return "coder", "code keywords"
    if GREETING.search(prompt) and len(prompt) < 80:
        return "small", "short greeting"
    if len(prompt) > 600:
        return "coder", "long prompt"
    return "small", "default"


# A small labelled set for router accuracy (#17) and mixed traffic (S4, S11).
LABELLED: list[tuple[str, bool, str, str]] = [
    ("hi there", False, "small", "low"),
    ("thanks, that worked", False, "small", "low"),
    ("What time does the canteen open?", False, "small", "low"),
    ("Summarise this circular in two lines: staff must wear helmets on site.", False, "small", "low"),
    ("Refactor this python function to remove the nested loops:\n```\nfor a in x:\n  for b in y:\n    pass\n```", False, "coder", "low"),
    ("Why does this TypeScript compile error say 'string is not assignable to number'?", False, "coder", "low"),
    ("Write a SQL query listing tenders above 10 lakh by department.", False, "coder", "low"),
    ("Here is a stack trace from the billing service, find the bug.", False, "coder", "low"),
    ("Write unit tests for the leave calculator class.", False, "coder", "low"),
    ("Read the dimensions on this drawing.", True, "vision", "low"),
    ("What does this scanned office order say?", True, "vision", "low"),
    ("Extract the table from this photo of the meter readings.", True, "vision", "low"),
    ("Calculate step by step the total cost if 14 pumps cost 2.3 lakh each with 18% GST.", False, "small", "high"),
    ("How many working days are there between 3 March and 19 April if Sundays are off? Think step by step.", False, "small", "high"),
    ("Plan the maintenance schedule for 6 transformers so no two are down the same week.", False, "small", "high"),
    ("Derive the formula for the monthly EMI and explain each term.", False, "small", "high"),
    ("good morning", False, "small", "low"),
    ("Explain what a GeM order is.", False, "small", "low"),
    ("Convert this regex to match PAN numbers: [A-Z]{5}", False, "coder", "low"),
    ("Is this photo of the valve showing corrosion?", True, "vision", "low"),
]
