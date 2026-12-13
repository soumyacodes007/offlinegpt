import { createHash } from "node:crypto";
import { and, eq, isNull } from "drizzle-orm";
import { Hono, type Context } from "hono";
import { bodyLimit } from "hono/body-limit";
import { KIND_BASELINES, limitReached, loadRules, subjectOf } from "@offlinegpt-platform/access";
import { inferenceKeys, members, usageRecords, type Database } from "@offlinegpt-platform/db";
import { decide, decideMany, type Subject } from "@offlinegpt-platform/policy";
import { z } from "zod";
import type { ModelConfig } from "./config";
import { NO_USAGE, usageOf, watchStreamUsage, type Usage } from "./usage";

export type GatewayDeps = {
  db: Database;
  models: ModelConfig[];
  dailyTokenLimit: number | null;
  maxRequestBytes: number;
  upstreamTimeoutMs: number;
  now: () => Date;
  fetch: (input: string | URL | Request, init?: RequestInit) => Promise<Response>;
};

type Caller = { memberId: string; subject: Subject };

function openAiError(c: Context, status: 400 | 401 | 403 | 404 | 413 | 429 | 502 | 503 | 504, code: string, message: string) {
  return c.json({ error: { message, type: code, code } }, status);
}

/** How long a reading of the servers' queues is reused. */
const QUEUE_READ_MS = 2000;
/** What a "busy" answer tells the client to wait before retrying. */
const BUSY_RETRY_SECONDS = 5;

/** Requests vLLM has queued, summed over its engines, from its Prometheus text. */
export function queuedRequests(metrics: string): number {
  let total = 0;
  for (const match of metrics.matchAll(/^vllm:num_requests_waiting(?:\{[^}]*\})?\s+(\S+)/gm)) {
    const value = Number(match[1]);
    if (Number.isFinite(value)) total += value;
  }
  return total;
}

const chatSchema = z.looseObject({
  model: z.string().min(1),
  stream: z.boolean().optional(),
  stream_options: z.looseObject({}).optional(),
});

/** Short enough that the member prefix below still fits the GPU manager's 200-character limit. */
const SESSION_ID = /^[A-Za-z0-9._:-]{1,180}$/;

/** A stable, non-reversible tag for a member, so session ids and cache salts of two members never meet. */
function memberTag(memberId: string): string {
  return createHash("sha256").update(`offlinegpt-member:${memberId}`).digest("hex").slice(0, 16);
}

/** OpenCode's catalog entry for the self-hosted provider; the provider id matches the workspace config. */
export function modelCatalog(models: ModelConfig[]) {
  return {
    offlinegpt: {
      id: "offlinegpt",
      name: "OfflineGPT Models",
      npm: "@ai-sdk/openai-compatible",
      env: [],
      models: Object.fromEntries(models.map((model) => [model.alias, {
        id: model.alias,
        name: model.displayName,
        attachment: false,
        reasoning: false,
        temperature: true,
        tool_call: true,
        release_date: "2026-01-01",
        last_updated: "2026-01-01",
        modalities: { input: ["text"], output: ["text"] },
        open_weights: true,
        cost: { input: 0, output: 0 },
        limit: { context: model.contextLength, output: Math.min(8192, Math.floor(model.contextLength / 4)) },
      }])),
    },
  };
}

export function createGateway(deps: GatewayDeps): Hono {
  const app = new Hono();
  const byAlias = new Map(deps.models.map((model) => [model.alias, model]));
  const queueReads = new Map<string, { at: number; queued: Promise<number> }>();

  /** A server that doesn't answer counts as an empty queue: the router has stopped sending it work. */
  async function queuedAt(url: string): Promise<number> {
    try {
      const response = await deps.fetch(url, { signal: AbortSignal.timeout(QUEUE_READ_MS) });
      return response.ok ? queuedRequests(await response.text()) : 0;
    } catch {
      return 0;
    }
  }

  /** Requests queued across the model's servers, read at most once per QUEUE_READ_MS. */
  function queued(model: ModelConfig): Promise<number> {
    const at = deps.now().getTime();
    const last = queueReads.get(model.alias);
    if (last && at - last.at < QUEUE_READ_MS) return last.queued;
    const queued = Promise.all(model.metricsUrls.map(queuedAt)).then((counts) => counts.reduce((sum, count) => sum + count, 0));
    queueReads.set(model.alias, { at, queued });
    return queued;
  }

  async function caller(c: Context): Promise<Caller | null> {
    const header = c.req.header("authorization") ?? "";
    const key = header.toLowerCase().startsWith("bearer ") ? header.slice(7).trim() : "";
    if (!key) return null;
    const [row] = await deps.db
      .select({ id: members.id, role: members.role })
      .from(inferenceKeys)
      .innerJoin(members, eq(members.id, inferenceKeys.memberId))
      .where(and(eq(inferenceKeys.keyHash, createHash("sha256").update(key).digest("hex")), isNull(inferenceKeys.revokedAt), eq(members.active, true)))
      .limit(1);
    return row ? { memberId: row.id, subject: await subjectOf(deps.db, row) } : null;
  }

  async function record(memberId: string, model: string, usage: Usage, status: "completed" | "failed") {
    await deps.db.insert(usageRecords).values({ at: deps.now(), memberId, model, promptTokens: usage.promptTokens, completionTokens: usage.completionTokens, status });
  }

  app.get("/health", (c) => c.json({ ok: true }));

  /**
   * Whether each model's server answers, for the admin console. Internal only: it
   * names models and how fast they answer, never their addresses or keys.
   */
  app.get("/health/models", async (c) => {
    const checks = await Promise.all(deps.models.map(async (model) => {
      const started = Date.now();
      try {
        const response = await deps.fetch(`${model.upstreamUrl.replace(/\/+$/, "")}/models`, {
          headers: model.upstreamApiKey ? { authorization: `Bearer ${model.upstreamApiKey}` } : {},
          signal: AbortSignal.timeout(5_000),
        });
        return { alias: model.alias, displayName: model.displayName, contextLength: model.contextLength, ok: response.ok, latencyMs: Date.now() - started, error: response.ok ? null : `HTTP ${response.status}` };
      } catch (error) {
        return { alias: model.alias, displayName: model.displayName, contextLength: model.contextLength, ok: false, latencyMs: null, error: error instanceof Error && error.name === "TimeoutError" ? "No answer within 5 seconds" : "Not reachable" };
      }
    }));
    return c.json({ models: checks });
  });

  /**
   * The model catalog OpenCode reads (models.dev format) at OPENCODE_MODELS_URL/api.json.
   * It only describes the configured models; who may use them is checked on each call.
   */
  app.get("/models/api.json", (c) => c.json(modelCatalog(deps.models)));

  app.get("/v1/models", async (c) => {
    const who = await caller(c);
    if (!who) return openAiError(c, 401, "invalid_api_key", "This key is not valid. Get a new one from your workspace settings.");
    const decisions = decideMany({ subject: who.subject, kind: "model", ids: deps.models.map((model) => model.alias), rules: await loadRules(deps.db, "model"), baseline: KIND_BASELINES.model, now: deps.now() });
    const data = deps.models
      .filter((model) => decisions.get(model.alias)?.allowed)
      .map((model) => ({ id: model.alias, object: "model", owned_by: "offlinegpt", name: model.displayName, context_length: model.contextLength }));
    return c.json({ object: "list", data });
  });

  const limitBody = bodyLimit({
    maxSize: deps.maxRequestBytes,
    onError: (c) => openAiError(c, 413, "request_too_large", `The request is larger than ${Math.round(deps.maxRequestBytes / 1024 / 1024)} MB.`),
  });

  app.post("/v1/chat/completions", limitBody, async (c) => {
    const who = await caller(c);
    if (!who) return openAiError(c, 401, "invalid_api_key", "This key is not valid. Get a new one from your workspace settings.");
    const parsed = chatSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return openAiError(c, 400, "invalid_request", "The request body must be a chat completion request with a model.");
    const body = parsed.data;
    const model = byAlias.get(body.model);
    if (!model) return openAiError(c, 404, "model_not_found", `There is no model called "${body.model}".`);

    const decision = decide({ subject: who.subject, resource: { kind: "model", id: model.alias }, rules: await loadRules(deps.db, "model"), baseline: KIND_BASELINES.model, now: deps.now() });
    if (!decision.allowed) return openAiError(c, 403, "model_not_allowed", `You don't have access to ${model.displayName}. Request access from your workspace's "My access" page.`);
    const reached = await limitReached(deps.db, { memberId: who.memberId, model: model.alias, memberDailyTokens: deps.dailyTokenLimit, now: deps.now() });
    if (reached) return openAiError(c, 429, "daily_limit_reached", reached);

    // Better a quick "busy, try again" than a silent wait in a full queue.
    if (model.metricsUrls.length && (await queued(model)) > model.maxQueued) {
      await record(who.memberId, model.alias, NO_USAGE, "failed");
      c.header("retry-after", String(BUSY_RETRY_SECONDS));
      return openAiError(c, 503, "model_busy", `${model.displayName} is busy right now. Try again in a few seconds.`);
    }

    const streaming = body.stream === true;
    const tag = memberTag(who.memberId);
    // The client never picks the cache salt: it is the member's own, or none when the model shares its cache.
    const { cache_salt: _clientSalt, ...requested } = body;
    const upstreamBody = {
      ...requested,
      model: model.upstreamModel,
      ...(model.promptCache === "member" ? { cache_salt: tag } : {}),
      ...(streaming ? { stream_options: { ...body.stream_options, include_usage: true } } : {}),
    };
    // Lets a session-aware router keep an agent on the replica that already caches its prompt.
    // Scoped to the member, so nobody can steer or hold another member's session.
    const sessionId = c.req.header("x-session-id");
    const forwardSession = sessionId && SESSION_ID.test(sessionId) ? { "x-session-id": `m${tag}:${sessionId}` } : {};
    // Give up if the upstream hasn't started answering in time; a started stream may run as long as it needs.
    const abort = new AbortController();
    const cancel = () => abort.abort();
    c.req.raw.signal.addEventListener("abort", cancel);
    const timer = setTimeout(() => abort.abort(new Error("upstream timeout")), deps.upstreamTimeoutMs);
    let upstream: Response;
    try {
      upstream = await deps.fetch(`${model.upstreamUrl.replace(/\/+$/, "")}/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json", ...forwardSession, ...(model.upstreamApiKey ? { authorization: `Bearer ${model.upstreamApiKey}` } : {}) },
        body: JSON.stringify(upstreamBody),
        signal: abort.signal,
      });
    } catch {
      await record(who.memberId, model.alias, NO_USAGE, "failed");
      if (abort.signal.aborted && !c.req.raw.signal.aborted) return openAiError(c, 504, "upstream_timeout", `${model.displayName} took too long to answer. Try again shortly.`);
      return openAiError(c, 502, "upstream_unreachable", `${model.displayName} isn't reachable right now. Try again shortly.`);
    } finally {
      clearTimeout(timer);
    }

    const headers = new Headers({ "content-type": upstream.headers.get("content-type") ?? "application/json" });
    if (!upstream.ok || !upstream.body) {
      await record(who.memberId, model.alias, NO_USAGE, "failed");
      return new Response(upstream.body, { status: upstream.status, headers });
    }
    if (streaming) {
      const watched = upstream.body.pipeThrough(watchStreamUsage((usage, completed) => record(who.memberId, model.alias, usage, completed ? "completed" : "failed")));
      headers.set("cache-control", "no-cache");
      return new Response(watched, { status: upstream.status, headers });
    }
    const text = await upstream.text();
    let usage: Usage = NO_USAGE;
    try {
      usage = usageOf(JSON.parse(text)) ?? NO_USAGE;
    } catch {
      usage = NO_USAGE;
    }
    await record(who.memberId, model.alias, usage, "completed");
    return new Response(text, { status: upstream.status, headers });
  });

  return app;
}
