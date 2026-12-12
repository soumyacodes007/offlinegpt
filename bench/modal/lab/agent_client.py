"""A client that behaves like agents: sessions that resend a growing conversation,
pause for tools, and carry a session id. Used where AIPerf can't express the workload
(session-sticky routing, tool pauses, killing a replica mid-run, P/D two-step calls).

Every request records: session, turn, start time, time to first token, total time,
prompt and completion tokens, status, and which replica or role served it.
"""

from __future__ import annotations

import asyncio
import json
import random
import time
from dataclasses import asdict, dataclass, field
from typing import Any, Awaitable, Callable

import httpx

WORDS = ("plant", "valve", "tender", "circular", "inspection", "pressure", "audit", "drawing", "clause", "budget", "pump",
         "safety", "contract", "schedule", "turbine", "voltage", "procurement", "maintenance", "report", "section")


def filler(tokens: int, seed: int) -> str:
    """Roughly `tokens` tokens of deterministic text (about one token per word here)."""
    rng = random.Random(seed)
    return " ".join(f"{rng.choice(WORDS)}{rng.randint(0, 999)}" for _ in range(max(1, tokens // 2)))


@dataclass
class Record:
    session: str
    turn: int
    started: float
    ttft: float | None = None
    total: float | None = None
    prompt_tokens: int | None = None
    completion_tokens: int | None = None
    status: str = "ok"
    served_by: str | None = None
    extra: dict[str, Any] = field(default_factory=dict)


async def stream_chat(client: httpx.AsyncClient, url: str, body: dict[str, Any], headers: dict[str, str], record: Record) -> str:
    """POST a streaming chat call, filling in timing and usage on `record`. Returns the answer text."""
    began = time.monotonic()
    text: list[str] = []
    try:
        async with client.stream("POST", f"{url}/v1/chat/completions", json={**body, "stream": True, "stream_options": {"include_usage": True}},
                                 headers=headers, timeout=600) as response:
            record.served_by = response.headers.get("x-gpu-manager-role") or response.headers.get("x-worker-url") or record.served_by
            if response.status_code != 200:
                record.status = f"http {response.status_code}"
                await response.aread()
                return ""
            async for line in response.aiter_lines():
                if not line.startswith("data: ") or line == "data: [DONE]":
                    continue
                event = json.loads(line[6:])
                for choice in event.get("choices") or []:
                    delta = choice.get("delta") or {}
                    # Reasoning counts for time to first token but isn't part of the answer.
                    piece = delta.get("content")
                    if (piece or delta.get("reasoning_content") or delta.get("reasoning")) and record.ttft is None:
                        record.ttft = time.monotonic() - began
                    if piece:
                        text.append(piece)
                usage = event.get("usage")
                if usage:
                    record.prompt_tokens = usage.get("prompt_tokens")
                    record.completion_tokens = usage.get("completion_tokens")
    except httpx.HTTPError as error:
        record.status = f"error {type(error).__name__}"
    record.total = time.monotonic() - began
    return "".join(text)


Send = Callable[[httpx.AsyncClient, dict[str, Any], dict[str, str], Record], Awaitable[str]]


def to_url(url: str) -> Send:
    async def send(client: httpx.AsyncClient, body: dict[str, Any], headers: dict[str, str], record: Record) -> str:
        return await stream_chat(client, url, body, headers, record)
    return send


async def run_sessions(send: Send, *, model: str, sessions: int, turns: int, system_tokens: int, turn_tokens: int,
                       answer_tokens: int, pause: Callable[[int], float] = lambda _: 0.0, start_gap: float = 0.5,
                       session_header: bool = True, label: str = "s", seed: int = 0) -> list[Record]:
    """Agents that each resend: shared system prompt + their whole history + a new turn."""
    system = filler(system_tokens, seed)  # the same for every session, like a real agent's system prompt
    records: list[Record] = []
    t0 = time.monotonic()

    async def one(index: int, client: httpx.AsyncClient) -> None:
        await asyncio.sleep(index * start_gap)
        session = f"{label}-{index}"
        history: list[dict[str, str]] = [{"role": "system", "content": system}]
        for turn in range(turns):
            history.append({"role": "user", "content": filler(turn_tokens, seed * 100_000 + index * 1000 + turn)})
            record = Record(session=session, turn=turn, started=time.monotonic() - t0)
            headers = {"x-session-id": session} if session_header else {}
            body = {"model": model, "messages": history, "max_tokens": answer_tokens, "ignore_eos": True, "user": session}
            answer = await send(client, body, headers, record)
            records.append(record)
            history.append({"role": "assistant", "content": answer or "ok"})
            await asyncio.sleep(pause(turn))

    async with httpx.AsyncClient(limits=httpx.Limits(max_connections=1000)) as client:
        await asyncio.gather(*(one(index, client) for index in range(sessions)))
    return records


async def run_flat(send: Send, prompts: list[dict[str, Any]], *, concurrency: int) -> list[Record]:
    """Independent requests at a fixed concurrency (each prompt dict is a full request body)."""
    records: list[Record] = []
    queue: asyncio.Queue[tuple[int, dict[str, Any]]] = asyncio.Queue()
    for item in enumerate(prompts):
        queue.put_nowait(item)
    t0 = time.monotonic()

    async def worker(client: httpx.AsyncClient) -> None:
        while not queue.empty():
            index, body = queue.get_nowait()
            record = Record(session=f"req-{index}", turn=0, started=time.monotonic() - t0)
            text = await send(client, body, {}, record)
            record.extra["answer"] = text
            records.append(record)

    async with httpx.AsyncClient(limits=httpx.Limits(max_connections=1000)) as client:
        await asyncio.gather(*(worker(client) for _ in range(concurrency)))
    return records


def rows(records: list[Record], **constant: Any) -> list[dict[str, Any]]:
    out = []
    for record in records:
        row = {**constant, **asdict(record)}
        row.pop("extra", None)
        out.append({**row, **{key: value for key, value in record.extra.items() if key != "answer"}})
    return out


def percentile(values: list[float], q: float) -> float | None:
    clean = sorted(value for value in values if value is not None)
    if not clean:
        return None
    return clean[min(len(clean) - 1, int(round(q / 100 * (len(clean) - 1))))]
