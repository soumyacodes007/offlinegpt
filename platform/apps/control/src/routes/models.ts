import { and, eq, gte, isNull, or, gt, sql } from "drizzle-orm";
import type { Hono } from "hono";
import { readUsageLimits } from "@offlinegpt-platform/access";
import { accessRules, usageRecords } from "@offlinegpt-platform/db";
import { z } from "zod";
import type { Deps } from "../deps";
import { access, type AppEnv } from "../http";
import { readModelPrices } from "../usage/prices";

const healthSchema = z.object({
  models: z.array(z.object({ alias: z.string(), displayName: z.string(), contextLength: z.number(), ok: z.boolean(), latencyMs: z.number().nullable(), error: z.string().nullable() })),
});

const WEEK_MS = 7 * 24 * 60 * 60 * 1000;

/** A rule targets a model by its exact alias or a `prefix*` pattern. */
function ruleTargets(target: string, alias: string): boolean {
  return target.endsWith("*") ? alias.startsWith(target.slice(0, -1)) : target === alias;
}

export function registerModelRoutes(app: Hono<AppEnv>, deps: Deps) {
  /**
   * Every model the gateway serves: whether it answers now, last week's use,
   * its price and daily limit, and how many access rules name it.
   */
  app.get("/v1/models", access(deps, { permission: "usage" }), async (c) => {
    const gateway = deps.config.modelGatewayUrl;
    if (!gateway) return c.json({ gateway: "not_configured", models: [] });
    const health = await deps.fetch(new URL("/health/models", gateway), { signal: AbortSignal.timeout(10_000) })
      .then(async (response) => (response.ok ? healthSchema.parse(await response.json()) : null))
      .catch(() => null);
    if (!health) return c.json({ gateway: "unreachable", models: [] });

    const now = deps.now();
    const [usage, prices, limits, rules] = await Promise.all([
      deps.db
        .select({
          model: usageRecords.model,
          calls: sql<number>`count(*)::int`,
          failed: sql<number>`count(*) filter (where ${usageRecords.status} = 'failed')::int`,
          tokens: sql<number>`coalesce(sum(coalesce(${usageRecords.promptTokens}, 0) + coalesce(${usageRecords.completionTokens}, 0)), 0)::int`,
          people: sql<number>`count(distinct ${usageRecords.memberId})::int`,
        })
        .from(usageRecords)
        .where(gte(usageRecords.at, new Date(now.getTime() - WEEK_MS)))
        .groupBy(usageRecords.model),
      readModelPrices(deps.db),
      readUsageLimits(deps.db),
      deps.db.select({ target: accessRules.target }).from(accessRules)
        .where(and(eq(accessRules.kind, "model"), or(isNull(accessRules.expiresAt), gt(accessRules.expiresAt, now)))),
    ]);
    return c.json({
      gateway: "ok",
      models: health.models.map((model) => {
        const used = usage.find((row) => row.model === model.alias);
        return {
          ...model,
          week: { calls: used?.calls ?? 0, failed: used?.failed ?? 0, tokens: used?.tokens ?? 0, people: used?.people ?? 0 },
          price: prices.models[model.alias] ?? null,
          currency: prices.currency,
          dailyTokensPerMember: limits.models[model.alias]?.dailyTokensPerMember ?? null,
          rules: rules.filter((rule) => ruleTargets(rule.target, model.alias)).length,
        };
      }),
    });
  });
}
