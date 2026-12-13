import { z } from "zod";

export const modelSchema = z.object({
  /** The name employees and OpenCode use. */
  alias: z.string().regex(/^[A-Za-z0-9._:-]{1,128}$/),
  displayName: z.string().min(1),
  /** OpenAI-compatible base URL inside the network, e.g. http://vllm:8000/v1 */
  upstreamUrl: z.url(),
  upstreamModel: z.string().min(1),
  contextLength: z.number().int().positive(),
  /** Optional key the upstream server itself requires. */
  upstreamApiKey: z.string().min(1).optional(),
  /**
   * `member` (default) sends vLLM a per-member `cache_salt`, so a member can't
   * learn from response timing what another member's prompts contained.
   * `shared` lets members reuse each other's cached prefixes (faster, less private).
   */
  promptCache: z.enum(["member", "shared"]).default("member"),
  /**
   * Prometheus endpoints of the model's servers (vLLM's /metrics, one per
   * replica). When set, a request that would wait behind more than `maxQueued`
   * queued requests is answered "busy" at once instead of waiting, as happens
   * when a replica is lost and the others run out of KV cache memory.
   */
  metricsUrls: z.array(z.url()).default([]),
  /** Queued requests tolerated across the model's servers; a short queue is normal in a burst. */
  maxQueued: z.number().int().min(0).default(4),
});
export type ModelConfig = z.infer<typeof modelSchema>;

const envSchema = z.object({
  DATABASE_URL: z.string().min(1),
  PORT: z.coerce.number().int().min(1).max(65535).default(8791),
  MODELS: z.string().min(2, "MODELS must be a JSON list of models"),
  DAILY_TOKEN_LIMIT: z.coerce.number().int().positive().optional(),
  /** Largest request body accepted, in MB (images are sent inline as base64). */
  MAX_REQUEST_MB: z.coerce.number().positive().max(512).default(32),
  /** How long the upstream may take to start answering before the call fails with 504. */
  UPSTREAM_TIMEOUT_SECONDS: z.coerce.number().int().positive().max(3600).default(600),
});

export type GatewayConfig = { databaseUrl: string; port: number; models: ModelConfig[]; dailyTokenLimit: number | null; maxRequestBytes: number; upstreamTimeoutMs: number };

export function parseGatewayConfig(env: Record<string, string | undefined>): GatewayConfig {
  // Compose passes unset settings as empty strings; treat them as unset.
  const parsed = envSchema.parse(Object.fromEntries(Object.entries(env).filter(([, value]) => value !== undefined && value.trim() !== "")));
  const models = z.array(modelSchema).min(1).parse(JSON.parse(parsed.MODELS));
  const aliases = new Set(models.map((model) => model.alias));
  if (aliases.size !== models.length) throw new Error("MODELS has two entries with the same alias.");
  return {
    databaseUrl: parsed.DATABASE_URL,
    port: parsed.PORT,
    models,
    dailyTokenLimit: parsed.DAILY_TOKEN_LIMIT ?? null,
    maxRequestBytes: Math.floor(parsed.MAX_REQUEST_MB * 1024 * 1024),
    upstreamTimeoutMs: parsed.UPSTREAM_TIMEOUT_SECONDS * 1000,
  };
}
