import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import { Hono, type MiddlewareHandler } from "hono";
import { bodyLimit } from "hono/body-limit";
import { z } from "zod";
import type { ServiceOptions } from "./config";
import { NoCapacityError, type Manager } from "./manager";

const SESSION_ID = /^[A-Za-z0-9._:-]{1,200}$/;
const acquireSchema = z.object({ role: z.string().min(1), session: z.string().regex(SESSION_ID) });
const releaseSchema = z.object({ session: z.string().regex(SESSION_ID) });
const chatSchema = z.looseObject({ model: z.string().min(1) });

export type Fetcher = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

function digest(value: string): Buffer {
  return createHash("sha256").update(value).digest();
}

/** Bearer-token check in constant time. Workspaces share the internal network, so the network alone proves nothing. */
function requireToken(token: string): MiddlewareHandler {
  const expected = digest(token);
  return async (c, next) => {
    const header = c.req.header("authorization") ?? "";
    const presented = header.toLowerCase().startsWith("bearer ") ? header.slice(7).trim() : "";
    if (!presented || !timingSafeEqual(digest(presented), expected)) return c.json({ error: { message: "A valid GPU manager token is required.", type: "unauthorized" } }, 401);
    return next();
  };
}

/**
 * The HTTP face of the GPU manager. Besides the control API it proxies OpenAI chat
 * calls: `model` names a role, `x-session-id` holds the model awake for that agent.
 * Everything except /health and /metrics needs the service token.
 */
export function createApp(manager: Manager, fetcher: Fetcher, options: ServiceOptions): Hono {
  const app = new Hono();
  const auth = requireToken(options.token);
  const limitBody = bodyLimit({ maxSize: options.maxRequestBytes, onError: (c) => c.json({ error: { message: "The request is too large.", type: "request_too_large" } }, 413) });

  app.get("/health", (c) => c.json({ ok: true }));
  app.get("/metrics", (c) => c.text(manager.metrics(), 200, { "content-type": "text/plain; version=0.0.4" }));
  app.get("/state", auth, (c) => c.json(manager.state()));
  app.get("/decisions", auth, (c) => c.json({ decisions: manager.decisions() }));

  app.post("/acquire", auth, limitBody, async (c) => {
    const parsed = acquireSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: "Send a role and a session id." }, 400);
    try {
      const grant = await manager.acquire(parsed.data.role, parsed.data.session);
      return c.json({ role: grant.role.role, url: grant.role.url, model: grant.role.model, woke: grant.woke, waitedMs: grant.waitedMs });
    } catch (error) {
      if (error instanceof NoCapacityError) return c.json({ error: error.message }, 503);
      throw error;
    }
  });

  app.post("/release", auth, limitBody, async (c) => {
    const parsed = releaseSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: "Send a session id." }, 400);
    manager.release(parsed.data.session);
    return c.json({ ok: true });
  });

  app.post("/v1/chat/completions", auth, limitBody, async (c) => {
    const parsed = chatSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: { message: "Send a chat completion request with a model.", type: "invalid_request" } }, 400);
    const header = c.req.header("x-session-id");
    const session = header && SESSION_ID.test(header) ? header : null;
    const lease = session ?? `request-${randomUUID()}`;
    let grant;
    try {
      grant = await manager.acquire(parsed.data.model, lease);
    } catch (error) {
      if (error instanceof NoCapacityError) return c.json({ error: { message: error.message, type: "no_capacity" } }, 503);
      throw error;
    }
    let upstream: Response;
    try {
      upstream = await fetcher(`${grant.role.url}/v1/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json", ...(session ? { "x-session-id": session } : {}) },
        body: JSON.stringify({ ...parsed.data, model: grant.role.model }),
        signal: c.req.raw.signal,
      });
    } catch (error) {
      // Give a one-off lease back at once, or the model is held awake for nothing until it expires.
      if (!session) manager.release(lease);
      console.error(JSON.stringify({ level: "error", service: "gpu-manager", message: "upstream unreachable", role: grant.role.role, error: error instanceof Error ? error.message : String(error) }));
      return c.json({ error: { message: `The ${grant.role.role} model isn't reachable right now.`, type: "upstream_unreachable" } }, 502);
    }
    const headers = new Headers({
      "content-type": upstream.headers.get("content-type") ?? "application/json",
      "x-gpu-manager-role": grant.role.role,
      "x-gpu-manager-woke": String(grant.woke),
      "x-gpu-manager-waited-ms": String(grant.waitedMs),
    });
    // A one-off request gives its lease back once the answer is finished.
    const body = session || !upstream.body ? upstream.body : upstream.body.pipeThrough(new TransformStream({ flush: () => manager.release(lease) }));
    if (!session && !upstream.body) manager.release(lease);
    return new Response(body, { status: upstream.status, headers });
  });

  return app;
}
