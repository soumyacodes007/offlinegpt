"""Aider's polyglot benchmark, Python exercises (https://github.com/Aider-AI/polyglot-benchmark).

The model gets the exercise's instructions and stub file and writes the whole file; the
exercise's own unit tests grade it. Like Aider's runs, a failed first try gets the test
output and one more try, so each result has a pass on the first try and a pass within two.
"""

from __future__ import annotations

import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass
from pathlib import Path
from typing import Callable

PRACTICE = Path("/lab/polyglot/python/exercises/practice")

# send(messages) -> (reply text, seconds, completion tokens)
Send = Callable[[list[dict[str, str]]], tuple[str, float, int]]


@dataclass(frozen=True)
class Exercise:
    name: str
    directory: Path
    instructions: str
    solution: str
    test: str


def exercises(limit: int) -> list[Exercise]:
    found = []
    for directory in sorted(path for path in PRACTICE.iterdir() if path.is_dir())[:limit]:
        docs = directory / ".docs"
        instructions = (docs / "instructions.md").read_text(encoding="utf-8")
        extra = docs / "instructions.append.md"
        if extra.exists():
            instructions += "\n\n" + extra.read_text(encoding="utf-8")
        files = json.loads((directory / ".meta" / "config.json").read_text(encoding="utf-8"))["files"]
        found.append(Exercise(directory.name, directory, instructions, files["solution"][0], files["test"][0]))
    return found


def _code(reply: str) -> str:
    blocks = re.findall(r"```(?:python|py)?\s*\n(.*?)```", reply, re.S)
    return blocks[-1] if blocks else reply


def _grade(exercise: Exercise, code: str) -> tuple[bool, str]:
    with tempfile.TemporaryDirectory() as work:
        target = Path(work) / exercise.name
        shutil.copytree(exercise.directory, target, ignore=shutil.ignore_patterns(".meta", ".docs"))
        (target / exercise.solution).write_text(code, encoding="utf-8")
        try:
            run = subprocess.run([sys.executable, "-m", "pytest", "-q", "-x", "-p", "no:cacheprovider", exercise.test],
                                 cwd=target, capture_output=True, text=True, timeout=120, check=False,
                                 # Only the exercise's tests: no third-party pytest plugins loading on their own.
                                 env={**os.environ, "PYTEST_DISABLE_PLUGIN_AUTOLOAD": "1"})
        except subprocess.TimeoutExpired:
            return False, "The tests timed out after 120 seconds."
        return run.returncode == 0, (run.stdout + run.stderr)[-3000:]


def solve(send: Send, exercise: Exercise) -> dict[str, object]:
    stub = (exercise.directory / exercise.solution).read_text(encoding="utf-8")
    messages = [{"role": "user", "content": (
        f"{exercise.instructions}\n\nComplete `{exercise.solution}`. Keep every name the tests import. "
        f"Reply with the whole file in one ```python block.\n\n```python\n{stub}\n```")}]
    seconds = 0.0
    tokens = 0
    passed: list[bool] = []
    for _attempt in range(2):
        try:
            reply, took, used = send(messages)
        except Exception as error:  # a timeout or a refused call is a failed attempt, not a crashed lane
            reply, took, used = f"(call failed: {error})", 0.0, 0
        seconds += took
        tokens += used
        ok, output = _grade(exercise, _code(reply))
        passed.append(ok)
        if ok:
            break
        messages += [{"role": "assistant", "content": reply},
                     {"role": "user", "content": f"The tests failed:\n```\n{output}\n```\nFix the file. Reply with the whole file in one ```python block."}]
    return {"exercise": exercise.name, "pass_1": passed[0], "pass_2": any(passed), "seconds": seconds, "completion_tokens": tokens}


def run_all(send: Send, chosen: list[Exercise], concurrency: int = 8) -> list[dict[str, object]]:
    with ThreadPoolExecutor(concurrency) as pool:
        return list(pool.map(lambda exercise: solve(send, exercise), chosen))
