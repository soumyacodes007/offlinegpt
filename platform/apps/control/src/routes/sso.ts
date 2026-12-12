import { eq, or } from "drizzle-orm";
import type { Context, Hono } from "hono";
import { members } from "@offlinegpt-platform/db";
import { audit } from "../audit";
import { newId } from "../crypto";
import type { Deps } from "../deps";
import { access, fail, type AppEnv } from "../http";
import { signIn } from "./auth";
import { acceptInvite, draftJoinRequest, referenceCode } from "./joining";

export type SsoIdentity = {
  /** Identity provider IDs for this person, most specific first; the first is stored for new members. */
  ids: string[];
  email: string | null;
  name: string | null;
};

/**
 * The one rule for every single sign-on method: match by identity provider ID,
 * else by email; create the member when an admin invited them or just-in-time
 * creation is on; refuse unknown and inactive people. Signs the member in on
 * success. A refused person goes back to the sign-in page with a reason and a
 * reference code, and an unknown one may ask an admin for access from there.
 */
export async function completeSsoSignIn(deps: Deps, c: Context<AppEnv>, method: "oidc" | "saml", identity: SsoIdentity, jit: boolean, returnTo = "/"): Promise<Response> {
  const ids = identity.ids.filter(Boolean);
  const [byId] = ids.length ? await deps.db.select().from(members).where(or(...ids.map((id) => eq(members.externalId, id)))).limit(1) : [];
  const [byEmail] = byId || !identity.email ? [] : await deps.db.select().from(members).where(eq(members.email, identity.email)).limit(1);
  let member = byId ?? byEmail;

  if (!member) member = (await acceptInvite(deps, identity, method)) ?? undefined;
  const [firstId] = ids;
  if (!member && jit && identity.email && firstId) {
    const id = newId("mem");
    await deps.db.insert(members).values({ id, email: identity.email, name: identity.name?.trim() || identity.email, externalId: firstId, createdAt: deps.now() });
    await audit(deps, "system", "member.created_jit", { memberId: id, email: identity.email, method });
    [member] = await deps.db.select().from(members).where(eq(members.id, id)).limit(1);
  }
  if (!member || !member.active) {
    const reason = member ? "inactive" : identity.email ? "unknown" : "no_email";
    const ref = referenceCode();
    if (reason === "unknown") await draftJoinRequest(deps, c, identity, ref);
    return backToSignIn(deps, c, `auth.${method}.refused`, reason, { email: identity.email }, ref);
  }
  await audit(deps, member.id, `auth.${method}.signed_in`);
  await signIn(deps, c, member.id);
  return c.redirect(new URL(safeReturnTo(returnTo), deps.config.publicUrl).toString(), 302);
}

/** What the sign-in page tells the person; each has its own screen. */
export type SignInProblem = "unknown" | "inactive" | "no_email" | "expired" | "clock" | "idp_error" | "idp_down" | "idp_denied";

/**
 * Only a path on this site, so a crafted link can't send people elsewhere after
 * sign-in. Browsers drop tabs and newlines and read a backslash as a slash, so
 * "/<tab>/evil" or "/\\evil" would become another site: refuse any of those.
 */
export function safeReturnTo(value: string | undefined | null): string {
  return value && /^\/(?!\/)[^\\\s\u0000-\u001f\u007f]*$/.test(value) ? value : "/";
}

/**
 * Send the browser back to the sign-in page with what went wrong and a short code
 * the helpdesk can find in the audit log, instead of showing a raw error.
 */
export async function backToSignIn(deps: Deps, c: Context, action: string, reason: SignInProblem, details: Record<string, unknown> = {}, ref = referenceCode()): Promise<Response> {
  await audit(deps, "system", action, { ...details, reason, ref });
  return c.redirect(new URL(`/?signin=${reason}&ref=${ref}`, deps.config.publicUrl).toString(), 302);
}

/** One sign-in button for the console, whichever single sign-on method this deployment uses. */
export function registerSsoRoutes(app: Hono<AppEnv>, deps: Deps) {
  app.get("/auth/sso/start", access(deps, "public"), (c) => {
    // Keep returnTo and prompt for the method's own start.
    const query = new URL(c.req.url).search;
    if (deps.config.oidc) return c.redirect(`/auth/oidc/start${query}`, 302);
    if (deps.config.saml) return c.redirect("/auth/saml/start", 302);
    fail(404, "sso_not_configured", "Single sign-on is not set up. Ask your IT admin.");
  });
}
