import { and, count, desc, eq, gt, gte, isNull, like, or } from "drizzle-orm";
import type { Hono } from "hono";
import { readModelPrices } from "../usage/prices";
import { accessRequests, accessRules, auditEvents, inferenceKeys, invites, knowledgeDocuments, members, sessions, settings, teamMembers, teams, usageRecords, workspaces } from "@offlinegpt-platform/db";
import { z } from "zod";
import { audit } from "../audit";
import type { Deps } from "../deps";
import { access, fail, readJson, type AppEnv } from "../http";
import { readScimTokenHash } from "../settings";
import { readBranding } from "./signin";

/** Standing instructions every workspace's assistant starts from, e.g. "Cite the document you used." */
const instructionsSchema = z.object({ text: z.string().trim().max(8000) });
const INSTRUCTIONS_KEY = "org.instructions";

export async function readInstructions(deps: Deps): Promise<string> {
  const [row] = await deps.db.select().from(settings).where(eq(settings.key, INSTRUCTIONS_KEY)).limit(1);
  const parsed = instructionsSchema.safeParse(row?.value);
  return parsed.success ? parsed.data.text : "";
}

const daysQuery = z.object({ days: z.coerce.number().int().min(1).max(90).default(7) });
const DAY_MS = 24 * 60 * 60 * 1000;

/** Plain words for each sign-in problem, matching the sign-in page. */
const SIGN_IN_MESSAGES: Record<string, string> = {
  unknown: "Signed in with the identity provider but has no account here.",
  inactive: "Account is turned off.",
  no_email: "The identity provider sent no email address.",
  expired: "The sign-in took too long or the link was already used.",
  clock: "The identity provider's clock and this server's disagree.",
  idp_error: "The identity provider's answer couldn't be verified.",
  idp_down: "The identity provider couldn't be reached.",
  idp_denied: "The identity provider refused: the app isn't assigned to this person.",
};

const text = (value: unknown) => (typeof value === "string" ? value : null);

export function registerAdminRoutes(app: Hono<AppEnv>, deps: Deps) {
  app.get("/v1/settings/instructions", access(deps, "admin"), async (c) => c.json({ text: await readInstructions(deps) }));
  app.put("/v1/settings/instructions", access(deps, "owner"), async (c) => {
    const body = await readJson(c, instructionsSchema);
    await deps.db.insert(settings).values({ key: INSTRUCTIONS_KEY, value: body }).onConflictDoUpdate({ target: settings.key, set: { value: body } });
    await audit(deps, c.get("member").id, "settings.instructions_changed", { length: body.text.length });
    return c.json(body);
  });

  /** What went wrong lately, in one list: refused sign-ins and failed model calls, newest first. */
  app.get("/v1/errors", access(deps, { permission: "audit" }), async (c) => {
    const query = daysQuery.safeParse(c.req.query());
    if (!query.success) fail(400, "invalid_query", "`days` must be between 1 and 90.");
    const since = new Date(deps.now().getTime() - query.data.days * DAY_MS);
    const [signIns, calls] = await Promise.all([
      deps.db.select({ at: auditEvents.at, action: auditEvents.action, details: auditEvents.details }).from(auditEvents)
        .where(and(gte(auditEvents.at, since), or(like(auditEvents.action, "auth.%.refused"), like(auditEvents.action, "auth.%.rejected"), like(auditEvents.action, "%.failed"))))
        .orderBy(desc(auditEvents.id)).limit(200),
      deps.db.select({ at: usageRecords.at, model: usageRecords.model, email: members.email }).from(usageRecords)
        .innerJoin(members, eq(members.id, usageRecords.memberId))
        .where(and(gte(usageRecords.at, since), eq(usageRecords.status, "failed")))
        .orderBy(desc(usageRecords.id)).limit(200),
    ]);
    const errors = [
      ...signIns.map((event) => {
        const reason = text(event.details.reason);
        const signIn = event.action.startsWith("auth.");
        return {
          at: event.at.toISOString(),
          category: signIn ? "sign-in" : event.action.split(".")[0] ?? "other",
          code: reason ?? event.action,
          message: (reason && SIGN_IN_MESSAGES[reason]) ?? text(event.details.detail) ?? event.action,
          who: text(event.details.email),
          ref: text(event.details.ref),
        };
      }),
      ...calls.map((call) => ({ at: call.at.toISOString(), category: "model", code: "call_failed", message: `A call to ${call.model} failed or timed out.`, who: call.email, ref: null })),
    ].sort((left, right) => right.at.localeCompare(left.at)).slice(0, 200);
    return c.json({ since: since.toISOString(), errors });
  });

}
