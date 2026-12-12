import { and, eq, gte, inArray, isNull, sql } from "drizzle-orm";
import type { Hono } from "hono";
import { readUsageLimits, usageLimitsSchema, writeUsageLimits } from "@offlinegpt-platform/access";
import { inferenceKeys, members, teamMembers, teams, usageRecords } from "@offlinegpt-platform/db";
import { z } from "zod";
import { audit } from "../audit";
import { newId, randomToken, sha256 } from "../crypto";
import type { Deps } from "../deps";
import { access, fail, readJson, type AppEnv } from "../http";
import { costOf, modelPricesSchema, readModelPrices, writeModelPrices } from "../usage/prices";

const usageQuery = z.object({ days: z.coerce.number().int().min(1).max(366).default(7) });

export function registerInferenceRoutes(app: Hono<AppEnv>, deps: Deps) {
  /** Issue the member's personal inference key; their previous personal key stops working. */
  app.post("/v1/me/inference-key", access(deps, "member"), async (c) => {
    const member = c.get("member");
    const key = `ogk_${randomToken(32)}`;
    const prefix = key.slice(0, 10);
    const now = deps.now();
    await deps.db.transaction(async (tx) => {
      await tx.update(inferenceKeys).set({ revokedAt: now }).where(and(eq(inferenceKeys.memberId, member.id), eq(inferenceKeys.purpose, "personal"), isNull(inferenceKeys.revokedAt)));
      await tx.insert(inferenceKeys).values({ id: newId("ikey"), memberId: member.id, keyHash: sha256(key), prefix, purpose: "personal", createdAt: now });
    });
    await audit(deps, member.id, "inference_key.issued", { prefix });
    return c.json({ key, prefix }, 201);
  });

  app.get("/v1/usage", access(deps, { permission: "usage" }), async (c) => {
    const query = usageQuery.safeParse(c.req.query());
    if (!query.success) fail(400, "invalid_query", "`days` must be between 1 and 366.");
    const since = new Date(deps.now().getTime() - query.data.days * 24 * 60 * 60 * 1000);
    const rows = await deps.db
      .select({
        memberId: usageRecords.memberId,
        email: members.email,
        model: usageRecords.model,
        calls: sql<number>`count(*)::int`,
        failed: sql<number>`count(*) filter (where ${usageRecords.status} = 'failed')::int`,
        promptTokens: sql<number>`coalesce(sum(${usageRecords.promptTokens}), 0)::int`,
        completionTokens: sql<number>`coalesce(sum(${usageRecords.completionTokens}), 0)::int`,
      })
      .from(usageRecords)
      .innerJoin(members, eq(members.id, usageRecords.memberId))
      .where(gte(usageRecords.at, since))
      .groupBy(usageRecords.memberId, members.email, usageRecords.model)
      .orderBy(members.email, usageRecords.model);
    const prices = await readModelPrices(deps.db);
    return c.json({ since: since.toISOString(), currency: prices.currency, usage: rows.map((row) => ({ ...row, cost: costOf(prices, row.model, row.promptTokens, row.completionTokens) })) });
  });
  /** Daily token limits per team and per model, on top of the deployment-wide per-member limit. */
  app.get("/v1/settings/usage-limits", access(deps, { permission: "usage" }), async (c) => c.json({ limits: await readUsageLimits(deps.db) }));

  app.put("/v1/settings/usage-limits", access(deps, { permission: "access" }), async (c) => {
    const limits = await readJson(c, usageLimitsSchema);
    const teamIds = Object.keys(limits.teams);
    const known = teamIds.length ? await deps.db.select({ id: teams.id }).from(teams).where(inArray(teams.id, teamIds)) : [];
    if (known.length !== teamIds.length) fail(400, "unknown_team", "Some of those teams don't exist.");
    await writeUsageLimits(deps.db, limits);
    await audit(deps, c.get("member").id, "usage.limits_changed", limits);
    return c.json({ limits });
  });

  /** Tokens per team and model, for charging usage back to departments. A member in two teams counts for both. */
  app.get("/v1/usage/teams", access(deps, { permission: "usage" }), async (c) => {
    const query = usageQuery.safeParse(c.req.query());
    if (!query.success) fail(400, "invalid_query", "`days` must be between 1 and 366.");
    const since = new Date(deps.now().getTime() - query.data.days * 24 * 60 * 60 * 1000);
    const rows = await deps.db
      .select({
        teamId: teams.id,
        team: teams.name,
        model: usageRecords.model,
        members: sql<number>`count(distinct ${usageRecords.memberId})::int`,
        calls: sql<number>`count(*)::int`,
        promptTokens: sql<number>`coalesce(sum(${usageRecords.promptTokens}), 0)::int`,
        completionTokens: sql<number>`coalesce(sum(${usageRecords.completionTokens}), 0)::int`,
      })
      .from(usageRecords)
      .innerJoin(teamMembers, eq(teamMembers.memberId, usageRecords.memberId))
      .innerJoin(teams, eq(teams.id, teamMembers.teamId))
      .where(gte(usageRecords.at, since))
      .groupBy(teams.id, teams.name, usageRecords.model)
      .orderBy(teams.name, usageRecords.model);
    const prices = await readModelPrices(deps.db);
    return c.json({ since: since.toISOString(), currency: prices.currency, usage: rows.map((row) => ({ ...row, cost: costOf(prices, row.model, row.promptTokens, row.completionTokens) })) });
  });

  /** Calls, tokens and cost per UTC day and model, for the spend chart. Days without use are left out. */
  app.get("/v1/usage/daily", access(deps, { permission: "usage" }), async (c) => {
    const query = usageQuery.safeParse(c.req.query());
    if (!query.success) fail(400, "invalid_query", "`days` must be between 1 and 366.");
    const since = new Date(deps.now().getTime() - query.data.days * 24 * 60 * 60 * 1000);
    const day = sql<string>`to_char(${usageRecords.at} at time zone 'UTC', 'YYYY-MM-DD')`;
    const rows = await deps.db
      .select({
        day,
        model: usageRecords.model,
        calls: sql<number>`count(*)::int`,
        failed: sql<number>`count(*) filter (where ${usageRecords.status} = 'failed')::int`,
        promptTokens: sql<number>`coalesce(sum(${usageRecords.promptTokens}), 0)::int`,
        completionTokens: sql<number>`coalesce(sum(${usageRecords.completionTokens}), 0)::int`,
      })
      .from(usageRecords)
      .where(gte(usageRecords.at, since))
      .groupBy(day, usageRecords.model)
      .orderBy(day, usageRecords.model);
    const prices = await readModelPrices(deps.db);
    return c.json({ since: since.toISOString(), currency: prices.currency, days: rows.map((row) => ({ ...row, cost: costOf(prices, row.model, row.promptTokens, row.completionTokens) })) });
  });

  /** What each model costs per million tokens; spend reports use it. */
  app.get("/v1/settings/model-prices", access(deps, { permission: "usage" }), async (c) => c.json({ prices: await readModelPrices(deps.db) }));
  app.put("/v1/settings/model-prices", access(deps, { permission: "access" }), async (c) => {
    const prices = await readJson(c, modelPricesSchema);
    await writeModelPrices(deps.db, prices);
    await audit(deps, c.get("member").id, "usage.prices_changed", prices);
    return c.json({ prices });
  });
}
