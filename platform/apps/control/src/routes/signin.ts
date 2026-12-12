import { X509Certificate } from "node:crypto";
import { and, asc, count, desc, eq, gte, like, or } from "drizzle-orm";
import type { Hono } from "hono";
import { auditEvents, members, settings, type Database } from "@offlinegpt-platform/db";
import { z } from "zod";
import { audit } from "../audit";
import { randomToken, safeEqual, sha256 } from "../crypto";
import type { Deps } from "../deps";
import { access, readJson, type AppEnv } from "../http";
import { readScimTokenHash } from "../settings";
import { signIn } from "./auth";
import { backToSignIn } from "./sso";

/** What the organization shows people on the sign-in page and in error screens. */
export const brandingSchema = z.object({
  organization: z.string().trim().max(100).nullable(),
  /** How to reach IT, e.g. "ext. 4400" or "it-help@example.gov". Shown on every sign-in problem. */
  helpdesk: z.string().trim().max(200).nullable(),
  /** A short notice under the sign-in button, e.g. an acceptable-use reminder. */
  notice: z.string().trim().max(500).nullable(),
});
export type Branding = z.infer<typeof brandingSchema>;
const BRANDING_KEY = "org.branding";
const NO_BRANDING: Branding = { organization: null, helpdesk: null, notice: null };

export async function readBranding(deps: Deps): Promise<Branding> {
  const [row] = await deps.db.select().from(settings).where(eq(settings.key, BRANDING_KEY)).limit(1);
  const parsed = brandingSchema.safeParse(row?.value);
  return parsed.success ? parsed.data : NO_BRANDING;
}

const DAY_MS = 24 * 60 * 60 * 1000;
type OidcHealth = { method: "oidc"; ok: boolean; latencyMs: number | null; clockSkewSeconds: number | null; error: string | null };
type SamlHealth = { method: "saml"; certificateExpiresAt: string | null; error: string | null };
const discoveryCheck = z.object({ issuer: z.string() });

/** How far the identity provider's clock is from this server's, from its Date header, in whole seconds. */
function skewSeconds(response: Response, now: Date): number | null {
  const date = response.headers.get("date");
  const at = date ? Date.parse(date) : Number.NaN;
  return Number.isNaN(at) ? null : Math.round((at - now.getTime()) / 1000);
}

const ADMIN_LINK_KEY = "auth.admin_link";
const ADMIN_LINK_MS = 15 * 60 * 1000;
const adminLinkSchema = z.object({ hash: z.string().length(64), expiresAt: z.iso.datetime() });

/**
 * Break-glass for when single sign-on is down: someone with a shell on the server
 * makes a one-time link that signs in the owner. Making a new link voids the last one.
 */
export async function issueAdminLink(db: Database, publicUrl: URL, now: Date): Promise<string> {
  const token = randomToken(32);
  const value = { hash: sha256(token), expiresAt: new Date(now.getTime() + ADMIN_LINK_MS).toISOString() };
  await db.insert(settings).values({ key: ADMIN_LINK_KEY, value }).onConflictDoUpdate({ target: settings.key, set: { value } });
  return new URL(`/auth/admin-link/${token}`, publicUrl).toString();
}

export function registerSignInRoutes(app: Hono<AppEnv>, deps: Deps) {
  app.get("/auth/admin-link/:token", access(deps, "public"), async (c) => {
    // Spent on first use, right or wrong, so a link can't be guessed at.
    const [row] = await deps.db.delete(settings).where(eq(settings.key, ADMIN_LINK_KEY)).returning();
    const link = adminLinkSchema.safeParse(row?.value);
    const valid = link.success && Date.parse(link.data.expiresAt) > deps.now().getTime() && safeEqual(sha256(c.req.param("token")), link.data.hash);
    if (!valid) return backToSignIn(deps, c, "auth.admin_link.refused", "expired");
    const [owner] = await deps.db.select({ id: members.id }).from(members).where(and(eq(members.role, "owner"), eq(members.active, true))).orderBy(asc(members.createdAt)).limit(1);
    if (!owner) return backToSignIn(deps, c, "auth.admin_link.refused", "inactive");
    await audit(deps, owner.id, "auth.admin_link.used");
    await signIn(deps, c, owner.id);
    return c.redirect(new URL("/", deps.config.publicUrl).toString(), 302);
  });

  /** Everything the sign-in page needs before anyone is signed in. Reveals nothing about people. */
  app.get("/auth/info", access(deps, "public"), async (c) => {
    const [people] = await deps.db.select({ value: count() }).from(members);
    return c.json({
      ...(await readBranding(deps)),
      sso: deps.config.oidc ? "oidc" : deps.config.saml ? "saml" : null,
      needsSetup: (people?.value ?? 0) === 0,
    });
  });

  app.get("/v1/settings/branding", access(deps, "admin"), async (c) => c.json({ branding: await readBranding(deps) }));
  app.put("/v1/settings/branding", access(deps, "owner"), async (c) => {
    const branding = await readJson(c, brandingSchema);
    await deps.db.insert(settings).values({ key: BRANDING_KEY, value: branding }).onConflictDoUpdate({ target: settings.key, set: { value: branding } });
    await audit(deps, c.get("member").id, "settings.branding_changed", branding);
    return c.json({ branding });
  });

  /**
   * Is sign-in healthy? Checks the identity provider answers, its clock agrees with
   * ours, the SAML certificate isn't about to expire, directory sync is alive, and
   * lists the latest refused sign-ins with their reference codes.
   */
  app.get("/v1/settings/sign-in-health", access(deps, "admin"), async (c) => {
    const now = deps.now();
    const oidc = deps.config.oidc;
    let identityProvider: OidcHealth | SamlHealth | null = null;
    if (oidc) {
      const started = Date.now();
      identityProvider = await deps.fetch(`${oidc.issuer}/.well-known/openid-configuration`, { signal: AbortSignal.timeout(5_000) })
        .then(async (response): Promise<OidcHealth> => {
          const ok = response.ok && discoveryCheck.safeParse(await response.json()).success;
          return { method: "oidc", ok, latencyMs: Date.now() - started, clockSkewSeconds: skewSeconds(response, now), error: ok ? null : `Discovery answered HTTP ${response.status}` };
        })
        .catch((): OidcHealth => ({ method: "oidc", ok: false, latencyMs: null, clockSkewSeconds: null, error: "Not reachable from this server" }));
    } else if (deps.config.saml) {
      try {
        const certificate = new X509Certificate(Buffer.from(deps.config.saml.idpCert, "base64"));
        identityProvider = { method: "saml", certificateExpiresAt: new Date(certificate.validTo).toISOString(), error: null };
      } catch {
        identityProvider = { method: "saml", certificateExpiresAt: null, error: "The SAML_IDP_CERT setting isn't a readable certificate" };
      }
    }
    const refusals = or(like(auditEvents.action, "auth.%.refused"), like(auditEvents.action, "auth.%.rejected"), eq(auditEvents.action, "auth.oidc.failed"));
    const [[failures], recent, [lastSync], scimToken] = await Promise.all([
      deps.db.select({ value: count() }).from(auditEvents).where(and(refusals, gte(auditEvents.at, new Date(now.getTime() - DAY_MS)))),
      deps.db.select({ at: auditEvents.at, action: auditEvents.action, details: auditEvents.details }).from(auditEvents).where(refusals).orderBy(desc(auditEvents.id)).limit(10),
      deps.db.select({ at: auditEvents.at }).from(auditEvents).where(eq(auditEvents.actor, "scim")).orderBy(desc(auditEvents.id)).limit(1),
      readScimTokenHash(deps),
    ]);
    const text = (value: unknown) => (typeof value === "string" ? value : null);
    return c.json({
      serverTime: now.toISOString(),
      identityProvider,
      directorySync: { tokenSet: scimToken !== null, lastChangeAt: lastSync?.at ?? null },
      refusedLastDay: failures?.value ?? 0,
      recentRefusals: recent.map((event) => ({ at: event.at, action: event.action, reason: text(event.details.reason), ref: text(event.details.ref), email: text(event.details.email) })),
    });
  });
}
