import { z } from "zod";

const name = z.string().regex(/^[A-Za-z0-9._:-]{1,64}$/);

export const roleSchema = z.object({
  /** What callers ask for, e.g. "main", "coder", "vision". */
  role: name,
  /** The vLLM server's base URL (no /v1), started with --enable-sleep-mode. */
  url: z.url(),
  /** The model name that vLLM serves. */
  model: z.string().min(1),
  gpu: name,
  /** GPU memory the model takes while awake (weights + KV share). */
  memGb: z.number().positive(),
  /** Higher keeps its GPU when two roles compete. */
  priority: z.number().int().default(0),
  /** Never put to sleep (small always-on models). */
  minHot: z.boolean().default(false),
  /** Seconds without traffic or a lease before it sleeps. */
  idleSeconds: z.number().positive().default(300),
  /** 1 keeps weights in CPU RAM (wakes in about a second); 2 drops them. */
  sleepLevel: z.union([z.literal(1), z.literal(2)]).default(1),
  /** Roles to use instead, in order, when this one can't be woken. */
  fallback: z.array(name).default([]),
});
export type RoleConfig = z.infer<typeof roleSchema>;

export const managerConfigSchema = z.object({
  gpus: z.array(z.object({ id: name, memGb: z.number().positive() })).min(1),
  roles: z.array(roleSchema).min(1),
  /** An agent session keeps its model awake this long after its last request. */
  leaseSeconds: z.number().positive().default(120),
}).superRefine((config, context) => {
  const gpus = new Map(config.gpus.map((gpu) => [gpu.id, gpu.memGb]));
  const roles = new Set(config.roles.map((role) => role.role));
  if (roles.size !== config.roles.length) context.addIssue({ code: "custom", message: "Two roles have the same name." });
  for (const role of config.roles) {
    const capacity = gpus.get(role.gpu);
    if (capacity === undefined) context.addIssue({ code: "custom", message: `Role ${role.role} is on unknown GPU ${role.gpu}.` });
    else if (role.memGb > capacity) context.addIssue({ code: "custom", message: `Role ${role.role} needs more memory than GPU ${role.gpu} has.` });
    for (const fallback of role.fallback) {
      if (!roles.has(fallback)) context.addIssue({ code: "custom", message: `Role ${role.role} falls back to unknown role ${fallback}.` });
    }
  }
  for (const gpu of config.gpus) {
    const alwaysOn = config.roles.filter((role) => role.gpu === gpu.id && role.minHot).reduce((sum, role) => sum + role.memGb, 0);
    if (alwaysOn > gpu.memGb) context.addIssue({ code: "custom", message: `The always-on roles don't fit on GPU ${gpu.id}.` });
  }
});
export type ManagerConfig = z.infer<typeof managerConfigSchema>;

export type ServiceOptions = {
  /** Callers (the model gateway, an admin) present this as a bearer token; anything else on the network is refused. */
  token: string;
  /** Largest chat request accepted, in bytes. */
  maxRequestBytes: number;
};

export function parseEnv(env: Record<string, string | undefined>): { port: number; config: ManagerConfig; options: ServiceOptions } {
  const parsed = z.object({
    PORT: z.coerce.number().int().min(1).max(65535).default(8795),
    GPU_MANAGER_CONFIG: z.string().min(2, "GPU_MANAGER_CONFIG must be the JSON configuration"),
    GPU_MANAGER_TOKEN: z.string().min(32, "GPU_MANAGER_TOKEN must be at least 32 characters"),
    MAX_REQUEST_MB: z.coerce.number().positive().max(512).default(32),
  }).parse(env);
  return {
    port: parsed.PORT,
    config: managerConfigSchema.parse(JSON.parse(parsed.GPU_MANAGER_CONFIG)),
    options: { token: parsed.GPU_MANAGER_TOKEN, maxRequestBytes: Math.floor(parsed.MAX_REQUEST_MB * 1024 * 1024) },
  };
}
