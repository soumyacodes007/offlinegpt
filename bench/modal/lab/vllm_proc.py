"""Start, stop and control one `vllm serve` process inside a lane container."""

from __future__ import annotations

import os
import re
import subprocess
import time
from pathlib import Path

import httpx

from config import MODEL_ARGS


class VllmServer:
    def __init__(self, model: str, *, port: int = 8000, args: list[str] | None = None, gpus: str | None = None,
                 env: dict[str, str] | None = None, log_dir: Path, name: str | None = None) -> None:
        self.model = model
        self.port = port
        self.args = [*MODEL_ARGS.get(model, []), *(args or [])]
        self.gpus = gpus
        self.env = env or {}
        self.name = name or f"vllm-{port}"
        self.log_path = log_dir / f"{self.name}.log"
        self.process: subprocess.Popen[bytes] | None = None
        self.startup_seconds: float | None = None

    @property
    def url(self) -> str:
        return f"http://127.0.0.1:{self.port}"

    def start(self, timeout: float = 1800) -> "VllmServer":
        env = {**os.environ, **self.env}
        # /sleep, /wake_up, /reset_prefix_cache and /is_sleeping are dev-mode endpoints.
        env.setdefault("VLLM_SERVER_DEV_MODE", "1")
        if self.gpus is not None:
            env["CUDA_VISIBLE_DEVICES"] = self.gpus
        self.log_path.parent.mkdir(parents=True, exist_ok=True)
        log = self.log_path.open("ab")
        command = ["vllm", "serve", self.model, "--host", "127.0.0.1", "--port", str(self.port), *self.args]
        log.write(("$ " + " ".join(command) + "\n").encode())
        log.flush()
        began = time.monotonic()
        self.process = subprocess.Popen(command, stdout=log, stderr=subprocess.STDOUT, env=env)
        while time.monotonic() - began < timeout:
            if self.process.poll() is not None:
                raise RuntimeError(f"{self.name} exited with code {self.process.returncode}; see {self.log_path}:\n{self.tail()}")
            try:
                if httpx.get(f"{self.url}/health", timeout=2).status_code == 200:
                    self.startup_seconds = time.monotonic() - began
                    return self
            except httpx.HTTPError:
                pass
            time.sleep(1)
        self.stop()
        raise TimeoutError(f"{self.name} was not healthy after {timeout:.0f}s:\n{self.tail()}")

    def stop(self) -> None:
        if self.process and self.process.poll() is None:
            self.process.terminate()
            try:
                self.process.wait(timeout=60)
            except subprocess.TimeoutExpired:
                self.process.kill()
                self.process.wait()
        self.process = None

    def kill(self) -> None:
        """Simulate a crash (no graceful shutdown)."""
        if self.process and self.process.poll() is None:
            self.process.kill()
            self.process.wait()

    def __enter__(self) -> "VllmServer":
        return self.start()

    def __exit__(self, *_: object) -> None:
        self.stop()

    def tail(self, lines: int = 40) -> str:
        if not self.log_path.exists():
            return ""
        return "\n".join(self.log_path.read_text(errors="replace").splitlines()[-lines:])

    def _post(self, path: str, timeout: float = 600) -> float:
        began = time.monotonic()
        response = httpx.post(f"{self.url}{path}", timeout=timeout)
        response.raise_for_status()
        return time.monotonic() - began

    def sleep(self, level: int = 1) -> float:
        return self._post(f"/sleep?level={level}")

    def wake(self) -> float:
        return self._post("/wake_up")

    def reset_prefix_cache(self) -> float:
        return self._post("/reset_prefix_cache")

    def is_sleeping(self) -> bool:
        return bool(httpx.get(f"{self.url}/is_sleeping", timeout=10).json().get("is_sleeping"))

    def kv_capacity(self) -> dict[str, float | None]:
        """What vLLM printed at start-up about KV cache memory (wording varies by version)."""
        text = self.log_path.read_text(errors="replace") if self.log_path.exists() else ""
        tokens = re.findall(r"GPU KV cache size:\s*([\d,]+)\s*tokens", text)
        concurrency = re.findall(r"Maximum concurrency for\s*([\d,]+)\s*tokens per request:\s*([\d.]+)x", text)
        weights = re.findall(r"Model loading took\s*([\d.]+)\s*GiB", text)
        return {
            "kv_cache_tokens": float(tokens[-1].replace(",", "")) if tokens else None,
            "max_concurrency_at_max_len": float(concurrency[-1][1]) if concurrency else None,
            "weights_gib": float(weights[-1]) if weights else None,
        }


def chat(url: str, model: str, messages: list[dict[str, object]], *, max_tokens: int = 256, headers: dict[str, str] | None = None,
         extra: dict[str, object] | None = None, timeout: float = 600) -> dict[str, object]:
    """One non-streaming chat call; returns the JSON plus wall seconds."""
    began = time.monotonic()
    response = httpx.post(f"{url}/v1/chat/completions", headers=headers or {}, timeout=timeout,
                          json={"model": model, "messages": messages, "max_tokens": max_tokens, **(extra or {})})
    response.raise_for_status()
    body: dict[str, object] = response.json()
    body["_seconds"] = time.monotonic() - began
    body["_headers"] = dict(response.headers)
    return body
