import { createHash } from "node:crypto";
import type { Hono } from "hono";
import { deleteCookie, getCookie, setCookie } from "hono/cookie";
import { createRemoteJWKSet, customFetch, errors as joseErrors, jwtVerify, type JWTVerifyGetKey } from "jose";
import { z } from "zod";
import type { OidcConfig } from "../config";
import { randomToken, safeEqual } from "../crypto";
import type { Deps } from "../deps";
import { access, fail, type AppEnv } from "../http";
import { backToSignIn, completeSsoSignIn, safeReturnTo } from "./sso";

const FLOW_COOKIE = "ogp_oidc";
const FLOW_MS = 10 * 60 * 1000;

const discoverySchema = z.object({
  issuer: z.string(),
  authorization_endpoint: z.url(),
  token_endpoint: z.url(),
  jwks_uri: z.url(),
});
type Discovery = z.infer<typeof discoverySchema>;

const flowSchema = z.object({ state: z.string(), nonce: z.string(), verifier: z.string(), returnTo: z.string().default("/") });
const tokenResponseSchema = z.object({ id_token: z.string() });
const claimsSchema = z.object({
  sub: z.string(),
  nonce: z.string(),
  oid: z.string().optional(),
  email: z.string().optional(),
  preferred_username: z.string().optional(),
  upn: z.string().optional(),
  name: z.string().optional(),
});

type Provider = { discovery: Discovery; keys: JWTVerifyGetKey };

async function loadProvider(deps: Deps, oidc: OidcConfig): Promise<Provider> {
  const response = await deps.fetch(`${oidc.issuer}/.well-known/openid-configuration`, { signal: AbortSignal.timeout(10_000) });
  if (!response.ok) throw new Error(`OIDC discovery failed with ${response.status}`);
  const discovery = discoverySchema.parse(await response.json());
  return { discovery, keys: createRemoteJWKSet(new URL(discovery.jwks_uri), { [customFetch]: deps.fetch }) };
}

/** Discovery is cached for the life of the app; a failed load is retried on the next sign-in. */
function providerCache(deps: Deps): (oidc: OidcConfig) => Promise<Provider> {
  let cached: Promise<Provider> | null = null;
  return (oidc) => {
    if (cached) return cached;
    const loading = loadProvider(deps, oidc).catch((error: unknown) => {
      cached = null;
      throw error;
    });
    cached = loading;
    return loading;
  };
}

function redirectUri(deps: Deps): string {
  return new URL("/auth/oidc/callback", deps.config.publicUrl).toString();
}

function emailClaim(claims: z.infer<typeof claimsSchema>): string | null {
  const value = claims.email ?? claims.preferred_username ?? claims.upn;
  return value && value.includes("@") ? value.trim().toLowerCase() : null;
}

/** A token that is expired or not yet valid on arrival almost always means a clock is wrong on one side. */
function tokenProblem(error: unknown): "clock" | "idp_error" {
  return error instanceof joseErrors.JWTExpired || (error instanceof joseErrors.JWTClaimValidationFailed && ["iat", "nbf"].includes(error.claim)) ? "clock" : "idp_error";
}

export function registerOidcRoutes(app: Hono<AppEnv>, deps: Deps) {
  const provider = providerCache(deps);
  app.get("/auth/oidc/start", access(deps, "public"), async (c) => {
    const oidc = deps.config.oidc;
    if (!oidc) fail(404, "oidc_not_configured", "Single sign-on is not set up.");
    const loaded = await provider(oidc).catch(() => null);
    if (!loaded) return backToSignIn(deps, c, "auth.oidc.failed", "idp_down", { step: "discovery" });
    const { discovery } = loaded;
    const flow = { state: randomToken(16), nonce: randomToken(16), verifier: randomToken(32), returnTo: safeReturnTo(c.req.query("returnTo")) };
    setCookie(c, FLOW_COOKIE, JSON.stringify(flow), {
      httpOnly: true,
      sameSite: "Lax",
      secure: deps.config.publicUrl.protocol === "https:",
      path: "/auth/oidc",
      maxAge: FLOW_MS / 1000,
    });
    const url = new URL(discovery.authorization_endpoint);
    url.search = new URLSearchParams({
      response_type: "code",
      client_id: oidc.clientId,
      redirect_uri: redirectUri(deps),
      scope: "openid email profile",
      state: flow.state,
      nonce: flow.nonce,
      code_challenge: createHash("sha256").update(flow.verifier).digest("base64url"),
      code_challenge_method: "S256",
      // "Use a different account" on the no-access screen.
      ...(c.req.query("prompt") === "select_account" ? { prompt: "select_account" } : {}),
    }).toString();
    return c.redirect(url.toString(), 302);
  });

  app.get("/auth/oidc/callback", access(deps, "public"), async (c) => {
    const oidc = deps.config.oidc;
    if (!oidc) fail(404, "oidc_not_configured", "Single sign-on is not set up.");
    const flowRaw = getCookie(c, FLOW_COOKIE);
    deleteCookie(c, FLOW_COOKIE, { path: "/auth/oidc" });
    let flowValue: unknown = null;
    try {
      flowValue = flowRaw ? JSON.parse(flowRaw) : null;
    } catch {
      flowValue = null;
    }
    const flow = flowSchema.safeParse(flowValue);
    // The identity provider itself said no, e.g. the person isn't assigned to this app there.
    const idpError = c.req.query("error");
    if (idpError) return backToSignIn(deps, c, "auth.oidc.failed", idpError === "access_denied" ? "idp_denied" : "idp_error", { step: "authorize", idpError: idpError.slice(0, 100), description: (c.req.query("error_description") ?? "").slice(0, 300) });
    const state = c.req.query("state");
    const code = c.req.query("code");
    if (!flow.success || !state || !code || !safeEqual(state, flow.data.state)) return backToSignIn(deps, c, "auth.oidc.failed", "expired", { step: "state" });

    const { discovery, keys } = await provider(oidc);
    const tokenResponse = await deps.fetch(discovery.token_endpoint, {
      method: "POST",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        authorization: `Basic ${Buffer.from(`${encodeURIComponent(oidc.clientId)}:${encodeURIComponent(oidc.clientSecret)}`).toString("base64")}`,
      },
      body: new URLSearchParams({ grant_type: "authorization_code", code, redirect_uri: redirectUri(deps), code_verifier: flow.data.verifier }),
      signal: AbortSignal.timeout(10_000),
    });
    const tokens = tokenResponseSchema.safeParse(tokenResponse.ok ? await tokenResponse.json() : null);
    if (!tokens.success) return backToSignIn(deps, c, "auth.oidc.failed", "idp_error", { step: "exchange", status: tokenResponse.status });

    const verified = await jwtVerify(tokens.data.id_token, keys, { issuer: discovery.issuer, audience: oidc.clientId, currentDate: deps.now() })
      .then((result) => ({ payload: result.payload, problem: null }), (error: unknown) => ({ payload: null, problem: tokenProblem(error) }));
    if (verified.problem) return backToSignIn(deps, c, "auth.oidc.failed", verified.problem, { step: "id_token" });
    const claims = claimsSchema.safeParse(verified.payload);
    if (!claims.success || !safeEqual(claims.data.nonce, flow.data.nonce)) return backToSignIn(deps, c, "auth.oidc.failed", "idp_error", { step: "claims" });

    return completeSsoSignIn(deps, c, "oidc", { ids: [claims.data.oid, claims.data.sub].filter((value): value is string => Boolean(value)), email: emailClaim(claims.data), name: claims.data.name ?? null }, oidc.jit, flow.data.returnTo);
  });
}
