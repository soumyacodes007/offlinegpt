import { afterEach, beforeEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { eq } from "drizzle-orm";
import { writeUsageLimits } from "@offlinegpt-platform/access";
import { accessRules, inferenceKeys, members, openDatabase, teamMembers, teams, usageRecords, type DatabaseHandle } from "@offlinegpt-platform/db";
import { createGateway } from "../src/app";
import type { ModelConfig } from "../src/config";

const models: ModelConfig[] = [
  { alias: "main", displayName: "Qwen 7B", upstreamUrl: "http://vllm.internal:8000/v1", upstreamModel: "Qwen/Qwen2.5-7B-Instruct", contextLength: 16384, promptCache: "member", metricsUrls: ["http://vllm-a.internal:8000/metrics", "http://vllm-b.internal:8000/metrics"], maxQueued: 4 },
  { alias: "large", displayName: "Qwen 32B", upstreamUrl: "http://vllm-large.internal:8000/v1", upstreamModel: "Qwen/Qwen2.5-32B-Instruct", contextLength: 32768, promptCache: "shared", metricsUrls: [], maxQueued: 4 },
];

let database: DatabaseHandle;
let upstreamCalls: Array<{ url: string; body: Record<string, unknown>; sessionId: string | null }>;
let upstreamDown = false;
/** Requests each replica of "main" reports queued; a missing entry is a replica that doesn't answer. */
let queuedOn: Record<string, number> = {};
/** When set, the upstream waits this long before answering, honouring the abort signal. */
let upstreamDelayMs = 0;
let upstreamTimeoutMs = 5_000;
let limit: number | null = null;

function sse(events: unknown[]): string {
  return events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join("") + "data: [DONE]\n\n";
}

async function upstream(input: string | URL | Request, init?: RequestInit): Promise<Response> {
  if (upstreamDown) throw new TypeError("fetch failed");
  if (upstreamDelayMs) {
    await new Promise((resolve, reject) => {
      const timer = setTimeout(resolve, upstreamDelayMs);
      init?.signal?.addEventListener("abort", () => {
        clearTimeout(timer);
        reject(new DOMException("aborted", "AbortError"));
      });
    });
  }
  const url = input instanceof Request ? input.url : input.toString();
  if (url.endsWith("/metrics")) {
    const queued = queuedOn[new URL(url).hostname];
    if (queued === undefined) throw new TypeError("fetch failed");
    return new Response(`# TYPE vllm:num_requests_waiting gauge
vllm:num_requests_waiting{engine="0",model_name="qwen"} ${queued}.0
vllm:num_requests_running{engine="0",model_name="qwen"} 9.0
`);
  }
  const body: Record<string, unknown> = JSON.parse(typeof init?.body === "string" ? init.body : "{}");
  upstreamCalls.push({ url, body, sessionId: new Headers(init?.headers).get("x-session-id") });
  if (body.stream === true) {
    // Split across chunk boundaries the way a real server can.
    const text = sse([{ choices: [{ delta: { content: "OFF" } }] }, { choices: [{ delta: { content: "LINE" } }] }, { choices: [], usage: { prompt_tokens: 12, completion_tokens: 2 } }]);
    const bytes = new TextEncoder().encode(text);
    return new Response(new ReadableStream({ start(controller) { controller.enqueue(bytes.slice(0, 30)); controller.enqueue(bytes.slice(30)); controller.close(); } }), { headers: { "content-type": "text/event-stream" } });
  }
  return Response.json({ choices: [{ message: { role: "assistant", content: "OFFLINE" } }], usage: { prompt_tokens: 10, completion_tokens: 1 } });
}

function gateway() {
  return createGateway({ db: database.db, models, dailyTokenLimit: limit, maxRequestBytes: 64 * 1024, upstreamTimeoutMs, now: () => new Date(), fetch: upstream });
}

async function memberWithKey(id: string, key: string, active = true) {
  await database.db.insert(members).values({ id, email: `${id}@example.test`, name: id, active });
  await database.db.insert(inferenceKeys).values({ id: `k-${id}`, memberId: id, keyHash: createHash("sha256").update(key).digest("hex"), prefix: key.slice(0, 6) });
}

const call = (key: string, path: string, body?: unknown) =>
  Promise.resolve(gateway().request(path, { method: body ? "POST" : "GET", headers: { authorization: `Bearer ${key}`, "content-type": "application/json" }, ...(body ? { body: JSON.stringify(body) } : {}) }));

beforeEach(async () => {
  database = openDatabase("pglite:memory");
  await database.migrate();
  upstreamCalls = [];
  upstreamDown = false;
  queuedOn = { "vllm-a.internal": 0, "vllm-b.internal": 0 };
  upstreamDelayMs = 0;
  upstreamTimeoutMs = 5_000;
  limit = null;
  await memberWithKey("ada", "key-ada");
  await memberWithKey("bob", "key-bob");
  await database.db.insert(teams).values({ id: "t-legal", name: "Legal" });
  await database.db.insert(teamMembers).values({ teamId: "t-legal", memberId: "ada" });
  await database.db.insert(accessRules).values({ id: "r1", kind: "model", target: "large", effect: "allow", principalType: "team", principalRef: "t-legal", reason: "Legal only", createdBy: "test" });
});
afterEach(async () => {
  await database.close();
});

test("model list shows only the models each member may use", async () => {
  const ada = await (await call("key-ada", "/v1/models")).json();
  const bob = await (await call("key-bob", "/v1/models")).json();
  expect(ada.data.map((model: { id: string }) => model.id)).toEqual(["main", "large"]);
  expect(bob.data.map((model: { id: string }) => model.id)).toEqual(["main"]);
});

test("a completion is forwarded with the upstream model name and its usage is recorded", async () => {
  const response = await call("key-bob", "/v1/chat/completions", { model: "main", messages: [{ role: "user", content: "Reply OFFLINE" }] });
  expect(response.status).toBe(200);
  expect((await response.json()).choices[0].message.content).toBe("OFFLINE");
  expect(upstreamCalls[0]).toMatchObject({ url: "http://vllm.internal:8000/v1/chat/completions", body: { model: "Qwen/Qwen2.5-7B-Instruct" } });
  expect(await database.db.select().from(usageRecords)).toEqual([expect.objectContaining({ memberId: "bob", model: "main", promptTokens: 10, completionTokens: 1, status: "completed" })]);
});

test("a well-formed session id reaches the upstream scoped to its member, and a malformed one does not", async () => {
  const send = (key: string, sessionId: string) => gateway().request("/v1/chat/completions", {
    method: "POST",
    headers: { authorization: `Bearer ${key}`, "content-type": "application/json", "x-session-id": sessionId },
    body: JSON.stringify({ model: "main", messages: [{ role: "user", content: "hi" }] }),
  });
  await send("key-bob", "ses_agent-1");
  await send("key-bob", "bad id\twith spaces");
  await send("key-ada", "ses_agent-1");
  const [bob, malformed, ada] = upstreamCalls.map((upstreamCall) => upstreamCall.sessionId);
  expect(bob).toMatch(/^m[0-9a-f]{16}:ses_agent-1$/);
  expect(malformed).toBeNull();
  // The same id from another member is a different session upstream.
  expect(ada).toMatch(/^m[0-9a-f]{16}:ses_agent-1$/);
  expect(ada).not.toBe(bob);
});

test("each member gets their own prompt-cache salt unless the model shares its cache; clients can't pick one", async () => {
  await call("key-bob", "/v1/chat/completions", { model: "main", messages: [], cache_salt: "someone-elses-salt" });
  await call("key-bob", "/v1/chat/completions", { model: "main", messages: [] });
  await call("key-ada", "/v1/chat/completions", { model: "main", messages: [] });
  await call("key-ada", "/v1/chat/completions", { model: "large", messages: [], cache_salt: "x" });
  const [bobFirst, bobSecond, ada, shared] = upstreamCalls.map((upstreamCall) => upstreamCall.body.cache_salt);
  expect(bobFirst).toMatch(/^[0-9a-f]{16}$/);
  expect(bobSecond).toBe(bobFirst);
  expect(ada).not.toBe(bobFirst);
  expect(shared).toBeUndefined();
});

test("oversized requests are refused before reaching the upstream", async () => {
  const response = await call("key-bob", "/v1/chat/completions", { model: "main", messages: [{ role: "user", content: "x".repeat(70 * 1024) }] });
  expect(response.status).toBe(413);
  expect(upstreamCalls).toEqual([]);
});

test("an upstream that doesn't start answering in time is a 504, recorded as failed", async () => {
  upstreamDelayMs = 2_000;
  upstreamTimeoutMs = 50;
  const response = await call("key-bob", "/v1/chat/completions", { model: "main", messages: [] });
  expect(response.status).toBe(504);
  expect(await database.db.select({ status: usageRecords.status }).from(usageRecords)).toEqual([{ status: "failed" }]);
});

test("streaming passes through unchanged and records the final usage chunk", async () => {
  const response = await call("key-ada", "/v1/chat/completions", { model: "large", stream: true, messages: [{ role: "user", content: "hi" }] });
  expect(response.headers.get("content-type")).toBe("text/event-stream");
  const text = await response.text();
  expect(text).toContain('"content":"OFF"');
  expect(text).toContain("[DONE]");
  expect(upstreamCalls[0]?.body.stream_options).toEqual({ include_usage: true });
  const [row] = await database.db.select().from(usageRecords);
  expect(row).toMatchObject({ memberId: "ada", model: "large", promptTokens: 12, completionTokens: 2, status: "completed" });
});

test("a model the member may not use is refused before reaching the upstream", async () => {
  const response = await call("key-bob", "/v1/chat/completions", { model: "large", messages: [] });
  expect(response.status).toBe(403);
  expect((await response.json()).error.message).toContain("Request access");
  expect(upstreamCalls).toEqual([]);
});

test("unknown, revoked and inactive-member keys are refused", async () => {
  expect((await call("nope", "/v1/models")).status).toBe(401);
  await database.db.update(inferenceKeys).set({ revokedAt: new Date() }).where(eq(inferenceKeys.memberId, "bob"));
  expect((await call("key-bob", "/v1/models")).status).toBe(401);
  await database.db.update(members).set({ active: false }).where(eq(members.id, "ada"));
  expect((await call("key-ada", "/v1/chat/completions", { model: "main", messages: [] })).status).toBe(401);
});

test("unknown models are 404 and an unreachable upstream is 502 and recorded as failed", async () => {
  expect((await call("key-bob", "/v1/chat/completions", { model: "gpt-4", messages: [] })).status).toBe(404);
  upstreamDown = true;
  expect((await call("key-bob", "/v1/chat/completions", { model: "main", messages: [] })).status).toBe(502);
  expect(await database.db.select({ status: usageRecords.status }).from(usageRecords)).toEqual([{ status: "failed" }]);
});

test("the daily token limit refuses requests once it is used up", async () => {
  limit = 15;
  expect((await call("key-bob", "/v1/chat/completions", { model: "main", messages: [] })).status).toBe(200);
  expect((await call("key-bob", "/v1/chat/completions", { model: "main", messages: [] })).status).toBe(200);
  const third = await call("key-bob", "/v1/chat/completions", { model: "main", messages: [] });
  expect(third.status).toBe(429);
  expect((await call("key-ada", "/v1/chat/completions", { model: "main", messages: [] })).status).toBe(200);
});

test("when the model's servers are queueing, a request is answered busy at once instead of waiting", async () => {
  // A replica was lost: it stops answering and the survivor's queue grows past what the model tolerates.
  queuedOn = { "vllm-b.internal": 5 };
  const busy = await call("key-bob", "/v1/chat/completions", { model: "main", messages: [] });
  expect(busy.status).toBe(503);
  expect(busy.headers.get("retry-after")).toBe("5");
  expect((await busy.json()).error.code).toBe("model_busy");
  expect(upstreamCalls).toEqual([]);
  expect(await database.db.select({ status: usageRecords.status }).from(usageRecords)).toEqual([{ status: "failed" }]);

  // A short queue is normal in a burst, and models without metrics are never held back.
  queuedOn = { "vllm-a.internal": 2, "vllm-b.internal": 2 };
  expect((await call("key-bob", "/v1/chat/completions", { model: "main", messages: [] })).status).toBe(200);
  queuedOn = {};
  expect((await call("key-ada", "/v1/chat/completions", { model: "large", messages: [] })).status).toBe(200);
});

test("the model catalog lists the configured models for OpenCode, without a key", async () => {
  const response = await gateway().request("/models/api.json");
  expect(response.status).toBe(200);
  const catalog = await response.json();
  expect(Object.keys(catalog.offlinegpt.models)).toEqual(["main", "large"]);
  expect(catalog.offlinegpt.models.main).toMatchObject({ name: "Qwen 7B", limit: { context: 16384 }, tool_call: true });
});

test("an admin's per-model and per-team daily limits refuse requests once used up, and name what ran out", async () => {
  await database.db.insert(teamMembers).values({ teamId: "t-legal", memberId: "bob" });
  await writeUsageLimits(database.db, { teams: {}, models: { main: { dailyTokensPerMember: 11 } } });
  const ask = (key: string, model: string) => call(key, "/v1/chat/completions", { model, messages: [{ role: "user", content: "hi" }] });
  expect((await ask("key-bob", "main")).status).toBe(200);
  const modelSpent = await ask("key-bob", "main");
  expect(modelSpent.status).toBe(429);
  expect((await modelSpent.json()).error.message).toContain("allowance for main");
  // Bob may still use another model, and Ada's allowance is her own.
  expect((await ask("key-bob", "large")).status).toBe(200);
  expect((await ask("key-ada", "main")).status).toBe(200);

  // Legal (Ada and Bob) has now used 33 tokens today; a 30-token budget is spent for both.
  await writeUsageLimits(database.db, { teams: { "t-legal": { dailyTokens: 30 } }, models: {} });
  const teamSpent = await ask("key-ada", "large");
  expect(teamSpent.status).toBe(429);
  expect((await teamSpent.json()).error.message).toContain('team "Legal"');
  expect((await ask("key-bob", "main")).status).toBe(429);
  expect(upstreamCalls).toHaveLength(3);
});

test("the model health check says which model servers answer, without their addresses or keys", async () => {
  const healthy = await (await gateway().request("/health/models")).json();
  expect(healthy.models).toMatchObject([{ alias: "main", displayName: "Qwen 7B", contextLength: 16384, ok: true, error: null }, { alias: "large", ok: true }]);
  upstreamDown = true;
  const down = await (await gateway().request("/health/models")).json();
  expect(down.models).toMatchObject([{ alias: "main", ok: false, latencyMs: null, error: "Not reachable" }, { alias: "large", ok: false }]);
  expect(JSON.stringify(down)).not.toContain("vllm");
});
