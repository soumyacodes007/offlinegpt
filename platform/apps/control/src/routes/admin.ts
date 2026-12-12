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

export function registerAdminRoutes(app: Hono<AppEnv>, deps: Deps) {
  app.get("/v1/settings/instructions", access(deps, "admin"), async (c) => c.json({ text: await readInstructions(deps) }));
  app.put("/v1/settings/instructions", access(deps, "owner"), async (c) => {
    const body = await readJson(c, instructionsSchema);
    await deps.db.insert(settings).values({ key: INSTRUCTIONS_KEY, value: body }).onConflictDoUpdate({ target: settings.key, set: { value: body } });
    await audit(deps, c.get("member").id, "settings.instructions_changed", { length: body.text.length });
    return c.json(body);
  });

}
