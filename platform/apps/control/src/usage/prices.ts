import { eq } from "drizzle-orm";
import { settings, type Database } from "@offlinegpt-platform/db";
import { z } from "zod";

const price = z.number().min(0).max(1_000_000);

/**
 * What each model costs per million tokens, so the console can show spend.
 * Self-hosted models cost what the organization decides to charge back.
 */
export const modelPricesSchema = z.object({
  /** ISO 4217 code shown next to amounts, e.g. USD or INR. */
  currency: z.string().regex(/^[A-Z]{3}$/, "Use a three-letter currency code, e.g. USD."),
  models: z.record(z.string().min(1).max(200), z.object({ inputPerMillion: price, outputPerMillion: price })),
});
export type ModelPrices = z.infer<typeof modelPricesSchema>;

const KEY = "usage.prices";
export const NO_PRICES: ModelPrices = { currency: "USD", models: {} };

export async function readModelPrices(db: Database): Promise<ModelPrices> {
  const [row] = await db.select().from(settings).where(eq(settings.key, KEY)).limit(1);
  const parsed = modelPricesSchema.safeParse(row?.value);
  return parsed.success ? parsed.data : NO_PRICES;
}

export async function writeModelPrices(db: Database, prices: ModelPrices): Promise<void> {
  await db.insert(settings).values({ key: KEY, value: prices }).onConflictDoUpdate({ target: settings.key, set: { value: prices } });
}

/** The cost of these tokens, or null when the model has no price. Rounded to a millionth so sums stay readable. */
export function costOf(prices: ModelPrices, model: string, promptTokens: number, completionTokens: number): number | null {
  const entry = prices.models[model];
  if (!entry) return null;
  return Math.round((promptTokens * entry.inputPerMillion + completionTokens * entry.outputPerMillion)) / 1_000_000;
}
