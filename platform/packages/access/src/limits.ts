import { and, eq, gte, inArray, sql } from "drizzle-orm";
import { settings, teamMembers, teams, usageRecords, type Database } from "@offlinegpt-platform/db";
import { z } from "zod";

const tokens = z.number().int().positive();

/**
 * Daily token limits an admin sets in the console. They add to the
 * deployment-wide per-member limit (`DAILY_TOKEN_LIMIT`); every one must hold.
 */
export const usageLimitsSchema = z.object({
  /** A whole team's daily budget, shared by its members. */
  teams: z.record(z.string().min(1), z.object({ dailyTokens: tokens })),
  /** How much of one model each member may use per day. */
  models: z.record(z.string().min(1), z.object({ dailyTokensPerMember: tokens })),
});
export type UsageLimits = z.infer<typeof usageLimitsSchema>;

const KEY = "usage.limits";
export const NO_LIMITS: UsageLimits = { teams: {}, models: {} };

export async function readUsageLimits(db: Database): Promise<UsageLimits> {
  const [row] = await db.select().from(settings).where(eq(settings.key, KEY)).limit(1);
  const parsed = usageLimitsSchema.safeParse(row?.value);
  return parsed.success ? parsed.data : NO_LIMITS;
}

export async function writeUsageLimits(db: Database, limits: UsageLimits): Promise<void> {
  await db.insert(settings).values({ key: KEY, value: limits }).onConflictDoUpdate({ target: settings.key, set: { value: limits } });
}

export function startOfUtcDay(now: Date): Date {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
}

const total = sql<number>`coalesce(sum(coalesce(${usageRecords.promptTokens}, 0) + coalesce(${usageRecords.completionTokens}, 0)), 0)::int`;

/** Why this member may not call this model right now, or null when every limit still has room. */
export async function limitReached(db: Database, input: { memberId: string; model: string; memberDailyTokens: number | null; now: Date }): Promise<string | null> {
  const since = startOfUtcDay(input.now);
  if (input.memberDailyTokens !== null) {
    const [row] = await db.select({ total }).from(usageRecords).where(and(eq(usageRecords.memberId, input.memberId), gte(usageRecords.at, since)));
    if ((row?.total ?? 0) >= input.memberDailyTokens) return "You have used today's token allowance. It resets at midnight UTC.";
  }
  const limits = await readUsageLimits(db);
  const modelLimit = limits.models[input.model];
  if (modelLimit) {
    const [row] = await db.select({ total }).from(usageRecords)
      .where(and(eq(usageRecords.memberId, input.memberId), eq(usageRecords.model, input.model), gte(usageRecords.at, since)));
    if ((row?.total ?? 0) >= modelLimit.dailyTokensPerMember) return `You have used today's allowance for ${input.model}. It resets at midnight UTC; other models may still be available.`;
  }
  const limitedTeams = Object.keys(limits.teams);
  if (!limitedTeams.length) return null;
  const memberships = await db.select({ teamId: teamMembers.teamId, name: teams.name }).from(teamMembers)
    .innerJoin(teams, eq(teams.id, teamMembers.teamId))
    .where(and(eq(teamMembers.memberId, input.memberId), inArray(teamMembers.teamId, limitedTeams)));
  for (const team of memberships) {
    const budget = limits.teams[team.teamId];
    if (!budget) continue;
    const teamMemberIds = db.select({ memberId: teamMembers.memberId }).from(teamMembers).where(eq(teamMembers.teamId, team.teamId));
    const [row] = await db.select({ total }).from(usageRecords).where(and(inArray(usageRecords.memberId, teamMemberIds), gte(usageRecords.at, since)));
    if ((row?.total ?? 0) >= budget.dailyTokens) return `Your team "${team.name}" has used today's shared token budget. It resets at midnight UTC.`;
  }
  return null;
}
