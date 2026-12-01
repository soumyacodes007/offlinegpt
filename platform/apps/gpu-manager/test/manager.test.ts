import { beforeEach, expect, spyOn, test } from "bun:test";
import { createApp } from "../src/app";
import { managerConfigSchema, type ServiceOptions } from "../src/config";

const OPTIONS: ServiceOptions = { token: "test-token-0123456789abcdef0123456789", maxRequestBytes: 16 * 1024 };
import { createManager, NoCapacityError, type VllmControl } from "../src/manager";

// One 48 GB GPU: a small always-on model plus two 30 GB models that can't both be awake.
const config = managerConfigSchema.parse({
  gpus: [{ id: "gpu0", memGb: 48 }],
  leaseSeconds: 60,
  roles: [
    { role: "small", url: "http://small", model: "Qwen/Qwen3-0.6B", gpu: "gpu0", memGb: 6, minHot: true },
    { role: "coder", url: "http://coder", model: "Qwen/Qwen3-8B-FP8", gpu: "gpu0", memGb: 30, idleSeconds: 30, fallback: ["small"] },
    { role: "vision", url: "http://vision", model: "Qwen/Qwen3-VL-8B-Instruct-FP8", gpu: "gpu0", memGb: 30, idleSeconds: 30, fallback: ["small"] },
  ],
});

let clock: number;
let calls: string[];
let sleeping: Map<string, boolean>;

const vllm: VllmControl = {
  async sleep(url, level) {
    calls.push(`sleep ${url} ${level}`);
    sleeping.set(url, true);
  },
  async wake(url) {
    calls.push(`wake ${url}`);
    clock += 900; // waking takes a moment
    sleeping.set(url, false);
  },
  async isSleeping(url) {
    return sleeping.get(url) ?? false;
  },
};

async function started() {
  const manager = createManager({ config, vllm, now: () => clock });
  await manager.sync();
  return manager;
}

beforeEach(() => {
  clock = 1_000_000;
  calls = [];
  // Like the lab's start-up: every model is loaded, then all but the small one sleep.
  sleeping = new Map([["http://small", false], ["http://coder", true], ["http://vision", true]]);
});

test("a sleeping model is woken for its first request and the wait is reported", async () => {
  const manager = await started();
  const grant = await manager.acquire("coder", "s1");
  expect(grant).toMatchObject({ woke: true, waitedMs: 900 });
  expect(grant.role.role).toBe("coder");
  expect(calls).toEqual(["wake http://coder"]);
  expect(manager.state().roles.find((role) => role.role === "coder")?.state).toBe("hot");
});

test("an idle model is put to sleep to make room for another one", async () => {
  const manager = await started();
  await manager.acquire("coder", "s1");
  manager.release("s1");
  const grant = await manager.acquire("vision", "s2");
  expect(grant.role.role).toBe("vision");
  expect(calls).toEqual(["wake http://coder", "sleep http://coder 1", "wake http://vision"]);
  expect(manager.decisions().at(-1)).toMatchObject({ requested: "vision", served: "vision", slept: ["coder"], woke: true });
});

test("a model an agent session holds is never put to sleep; the request falls back instead", async () => {
  const manager = await started();
  await manager.acquire("coder", "s1");
  const grant = await manager.acquire("vision", "s2");
  expect(grant.role.role).toBe("small");
  expect(calls).toEqual(["wake http://coder"]);
  expect(manager.decisions().at(-1)?.reason).toBe("fell back: vision is busy");
});

test("with no fallback and no room the caller is told there is no capacity", async () => {
  const strict = managerConfigSchema.parse({ ...config, roles: config.roles.map((role) => ({ ...role, fallback: [] })) });
  const manager = createManager({ config: strict, vllm, now: () => clock });
  await manager.sync();
  await manager.acquire("coder", "s1");
  await expect(manager.acquire("vision", "s2")).rejects.toBeInstanceOf(NoCapacityError);
});

test("idle models sleep after their timeout once the lease has run out; always-on models stay awake", async () => {
  const manager = await started();
  await manager.acquire("coder", "s1");
  clock += 31_000;
  await manager.tick();
  expect(manager.state().roles.find((role) => role.role === "coder")?.state).toBe("hot"); // still leased
  clock += 60_000;
  await manager.tick();
  expect(manager.state().roles.map((role) => [role.role, role.state])).toEqual([["small", "hot"], ["coder", "warm"], ["vision", "warm"]]);
  expect(calls).toEqual(["wake http://coder", "sleep http://coder 1"]);
});

test("metrics count swaps, wake time and time spent in each state", async () => {
  const manager = await started();
  await manager.acquire("coder", "s1");
  const text = manager.metrics();
  expect(text).toContain('gpu_manager_role_state{role="coder",state="hot"} 1');
  expect(text).toContain('gpu_manager_wake_seconds_sum{role="coder"} 0.900');
  expect(text).toContain('gpu_manager_swaps_total{role="coder"} 1');
  expect(text).toContain('gpu_manager_leases{role="coder"} 1');
});

test("the chat proxy wakes the role, forwards with the served model name and session, and reports it in headers", async () => {
  const manager = await started();
  const forwarded: Array<{ url: string; model: unknown; session: string | null }> = [];
  const upstream = async (input: string | URL | Request, init?: RequestInit) => {
    const body: Record<string, unknown> = JSON.parse(typeof init?.body === "string" ? init.body : "{}");
    forwarded.push({ url: String(input), model: body.model, session: new Headers(init?.headers).get("x-session-id") });
    return Response.json({ choices: [{ message: { role: "assistant", content: "ok" } }] });
  };
  const app = createApp(manager, upstream, OPTIONS);
  const response = await app.request("/v1/chat/completions", {
    method: "POST",
    headers: { "content-type": "application/json", "x-session-id": "agent-7", authorization: `Bearer ${OPTIONS.token}` },
    body: JSON.stringify({ model: "coder", messages: [{ role: "user", content: "hi" }] }),
  });
  expect(response.status).toBe(200);
  expect(response.headers.get("x-gpu-manager-role")).toBe("coder");
  expect(response.headers.get("x-gpu-manager-woke")).toBe("true");
  expect(forwarded).toEqual([{ url: "http://coder/v1/chat/completions", model: "Qwen/Qwen3-8B-FP8", session: "agent-7" }]);
  expect(manager.state().leases).toEqual([{ session: "agent-7", role: "coder", expiresInSeconds: 60 }]);
});

test("only callers with the service token reach the manager; health and metrics stay open", async () => {
  const manager = await started();
  const reached: string[] = [];
  const app = createApp(manager, async (input) => {
    reached.push(String(input));
    return Response.json({});
  }, OPTIONS);
  const chat = (authorization?: string) => app.request("/v1/chat/completions", {
    method: "POST",
    headers: { "content-type": "application/json", ...(authorization ? { authorization } : {}) },
    body: JSON.stringify({ model: "coder", messages: [] }),
  });
  expect((await chat()).status).toBe(401);
  expect((await chat("Bearer wrong-token")).status).toBe(401);
  expect((await app.request("/release", { method: "POST", body: JSON.stringify({ session: "s" }) })).status).toBe(401);
  expect((await app.request("/state")).status).toBe(401);
  expect(reached).toEqual([]);
  expect(calls).toEqual([]);
  expect((await app.request("/health")).status).toBe(200);
  expect((await app.request("/metrics")).status).toBe(200);
  const tooBig = await app.request("/v1/chat/completions", {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${OPTIONS.token}` },
    body: JSON.stringify({ model: "coder", messages: [{ role: "user", content: "x".repeat(OPTIONS.maxRequestBytes) }] }),
  });
  expect(tooBig.status).toBe(413);
});

test("an unreachable model answers 502 and gives a one-off lease back at once", async () => {
  const manager = await started();
  const app = createApp(manager, async () => {
    throw new TypeError("fetch failed");
  }, OPTIONS);
  const logged = spyOn(console, "error").mockImplementation(() => undefined);
  try {
    const response = await app.request("/v1/chat/completions", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${OPTIONS.token}` },
      body: JSON.stringify({ model: "coder", messages: [] }),
    });
    expect(response.status).toBe(502);
  } finally {
    logged.mockRestore();
  }
  expect(manager.state().leases).toEqual([]);
});

test("configuration that can't work is rejected up front", () => {
  const broken = managerConfigSchema.safeParse({
    gpus: [{ id: "gpu0", memGb: 24 }],
    roles: [{ role: "big", url: "http://big", model: "m", gpu: "gpu0", memGb: 40, fallback: ["missing"] }],
  });
  expect(broken.success).toBe(false);
  expect(broken.error?.issues.map((issue) => issue.message)).toEqual([
    "Role big needs more memory than GPU gpu0 has.",
    "Role big falls back to unknown role missing.",
  ]);
});
