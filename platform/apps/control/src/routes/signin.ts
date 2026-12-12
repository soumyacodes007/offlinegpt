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

export function registerSignInRoutes(app: Hono<AppEnv>, deps: Deps) {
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

}
