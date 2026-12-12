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

  /** The first-run list: what an admin still has to do before people sign in. Each step links to where it is done. */
  app.get("/v1/setup-checklist", access(deps, "admin"), async (c) => {
    const [branding, scimToken, prices, [policy], [documents], [people], [openInvites]] = await Promise.all([
      readBranding(deps),
      readScimTokenHash(deps),
      readModelPrices(deps.db),
      deps.db.select({ key: settings.key }).from(settings).where(eq(settings.key, "workspace.policy")).limit(1),
      deps.db.select({ value: count() }).from(knowledgeDocuments),
      deps.db.select({ value: count() }).from(members),
      deps.db.select({ value: count() }).from(invites).where(and(isNull(invites.revokedAt), isNull(invites.acceptedAt))),
    ]);
    const config = deps.config;
    const steps = [
      { id: "sign-in", title: "Connect your sign-in service", done: Boolean(config.oidc ?? config.saml), hint: "Set OIDC_* or SAML_* on the control service so people sign in with their organization account.", page: "settings" },
      { id: "helpdesk", title: "Say how to reach IT", done: Boolean(branding.helpdesk), hint: "Shown on every sign-in problem, next to its reference code.", page: "settings" },
      { id: "directory", title: "Sync people from your directory", done: scimToken !== null, hint: "Make a SCIM token and paste it into your identity provider, so leavers lose access at once.", page: "people" },
      { id: "models", title: "Connect the model gateway", done: config.modelGatewayUrl !== null, hint: "Set MODEL_GATEWAY_URL so the Models page can check your models answer.", page: "models" },
      { id: "prices", title: "Price your models", done: Object.keys(prices.models).length > 0, hint: "So Usage shows spend per team. Use what you charge back for models you run yourself.", page: "usage" },
      { id: "rules", title: "Review workspace rules", done: policy !== undefined, hint: "Decide which commands the assistant may run, which need approval, and which sites it may open.", page: "access" },
      { id: "knowledge", title: "Add company knowledge", done: (documents?.value ?? 0) > 0, hint: "Upload policies and guides so answers cite your own documents.", page: "knowledge" },
      { id: "backups", title: "Keep workspace backups", done: config.workspaces === null || config.workspaces.checkpointMs !== null, hint: "WORKSPACE_CHECKPOINT_HOURS snapshots everyone's files so you can restore them.", page: "people" },
      { id: "people", title: "Invite the first people", done: (people?.value ?? 0) > 1 || (openInvites?.value ?? 0) > 0, hint: "Send invite links, or let people sign in and ask for access.", page: "people" },
    ];
    return c.json({ steps, done: steps.filter((step) => step.done).length, total: steps.length });
  });

  /** What deactivating this person in the directory will do, before anyone does it. */
  app.get("/v1/members/:id/offboarding", access(deps, { permission: "people" }), async (c) => {
    const id = c.req.param("id");
    const [member] = await deps.db.select().from(members).where(eq(members.id, id)).limit(1);
    if (!member) fail(404, "not_found", "No person with that id.");
    const now = deps.now();
    const [[liveSessions], [liveKeys], [workspace], [pending], rules, teamRows, [owners]] = await Promise.all([
      deps.db.select({ value: count() }).from(sessions).where(and(eq(sessions.memberId, id), gt(sessions.expiresAt, now))),
      deps.db.select({ value: count() }).from(inferenceKeys).where(and(eq(inferenceKeys.memberId, id), isNull(inferenceKeys.revokedAt))),
      deps.db.select({ status: workspaces.status }).from(workspaces).where(eq(workspaces.memberId, id)).limit(1),
      deps.db.select({ value: count() }).from(accessRequests).where(and(eq(accessRequests.memberId, id), eq(accessRequests.status, "pending"))),
      deps.db.select({ kind: accessRules.kind, target: accessRules.target, effect: accessRules.effect }).from(accessRules)
        .where(and(eq(accessRules.principalType, "member"), eq(accessRules.principalRef, id), or(isNull(accessRules.expiresAt), gt(accessRules.expiresAt, now)))),
      deps.db.select({ name: teams.name }).from(teamMembers).innerJoin(teams, eq(teams.id, teamMembers.teamId)).where(eq(teamMembers.memberId, id)),
      deps.db.select({ value: count() }).from(members).where(and(eq(members.role, "owner"), eq(members.active, true))),
    ]);
    const retentionMs = deps.config.workspaces?.retentionMs ?? null;
    return c.json({
      member: { id: member.id, email: member.email, name: member.name, role: member.role, active: member.active },
      blocked: member.role === "owner" && member.active && (owners?.value ?? 0) <= 1 ? "This is the last owner. Make someone else an owner first." : null,
      signedInSessions: liveSessions?.value ?? 0,
      liveKeys: liveKeys?.value ?? 0,
      workspace: workspace ? { status: workspace.status, filesKeptDays: retentionMs === null ? null : Math.round(retentionMs / DAY_MS) } : null,
      pendingRequests: pending?.value ?? 0,
      rulesNamingThem: rules,
      teams: teamRows.map((row) => row.name),
    });
  });
}
