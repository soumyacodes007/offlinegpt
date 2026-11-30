import type { ManagerConfig, RoleConfig } from "./config";

/** hot: serving. warm: asleep at level 1 (weights in CPU RAM). cold: asleep at level 2. */
export type RoleState = "hot" | "warm" | "cold";

/** How the manager talks to vLLM (POST /sleep, POST /wake_up, GET /is_sleeping; needs VLLM_SERVER_DEV_MODE=1). */
export type VllmControl = {
  sleep(url: string, level: 1 | 2): Promise<void>;
  wake(url: string): Promise<void>;
  isSleeping(url: string): Promise<boolean>;
};

export type Decision = {
  at: string;
  requested: string;
  served: string | null;
  session: string;
  woke: boolean;
  slept: string[];
  waitedMs: number;
  reason: string;
};

export type Grant = { role: RoleConfig; woke: boolean; waitedMs: number };

export class NoCapacityError extends Error {}

type RoleRuntime = {
  config: RoleConfig;
  state: RoleState;
  since: number;
  lastUsed: number;
  swaps: number;
  wakeSeconds: number;
  wakes: number;
  stateSeconds: Record<RoleState, number>;
};

const DECISIONS_KEPT = 500;

export function createManager(options: { config: ManagerConfig; vllm: VllmControl; now: () => number }) {
  const { config, vllm, now } = options;
  const roles = new Map<string, RoleRuntime>(config.roles.map((role) => [role.role, {
    config: role, state: "cold", since: now(), lastUsed: 0, swaps: 0, wakeSeconds: 0, wakes: 0, stateSeconds: { hot: 0, warm: 0, cold: 0 },
  }]));
  const gpuMemory = new Map(config.gpus.map((gpu) => [gpu.id, gpu.memGb]));
  const leases = new Map<string, { role: string; expires: number }>();
  const decisions: Decision[] = [];
  // One change at a time per GPU, so two requests can't both decide to use the same free memory.
  const gpuLocks = new Map<string, Promise<unknown>>();

  function runtime(role: string): RoleRuntime {
    const found = roles.get(role);
    if (!found) throw new NoCapacityError(`There is no role called ${role}.`);
    return found;
  }

  function setState(role: RoleRuntime, state: RoleState) {
    const at = now();
    role.stateSeconds[role.state] += (at - role.since) / 1000;
    role.state = state;
    role.since = at;
  }

  function leased(role: string): boolean {
    const at = now();
    for (const lease of leases.values()) if (lease.role === role && lease.expires > at) return true;
    return false;
  }

  function withGpu<T>(gpu: string, work: () => Promise<T>): Promise<T> {
    const previous = gpuLocks.get(gpu) ?? Promise.resolve();
    const next = previous.catch(() => undefined).then(work);
    gpuLocks.set(gpu, next);
    return next;
  }

  async function sleep(role: RoleRuntime) {
    await vllm.sleep(role.config.url, role.config.sleepLevel);
    setState(role, role.config.sleepLevel === 1 ? "warm" : "cold");
    role.swaps += 1;
  }

  /** Roles to put to sleep so `wanted` fits, or null when active work would have to be interrupted. */
  function victimsFor(wanted: RoleRuntime): RoleRuntime[] | null {
    const gpu = wanted.config.gpu;
    const awake = [...roles.values()].filter((role) => role.config.gpu === gpu && role.state === "hot" && role !== wanted);
    let free = (gpuMemory.get(gpu) ?? 0) - awake.reduce((sum, role) => sum + role.config.memGb, 0);
    if (free >= wanted.config.memGb) return [];
    const candidates = awake
      .filter((role) => !role.config.minHot && !leased(role.config.role) && role.config.priority <= wanted.config.priority)
      .sort((a, b) => a.config.priority - b.config.priority || a.lastUsed - b.lastUsed);
    const victims: RoleRuntime[] = [];
    for (const candidate of candidates) {
      if (free >= wanted.config.memGb) break;
      victims.push(candidate);
      free += candidate.config.memGb;
    }
    return free >= wanted.config.memGb ? victims : null;
  }

  async function tryServe(role: RoleRuntime): Promise<{ woke: boolean; slept: string[] } | null> {
    return withGpu(role.config.gpu, async () => {
      if (role.state === "hot") return { woke: false, slept: [] };
      const victims = victimsFor(role);
      if (!victims) return null;
      for (const victim of victims) await sleep(victim);
      const started = now();
      await vllm.wake(role.config.url);
      role.wakeSeconds += (now() - started) / 1000;
      role.wakes += 1;
      role.swaps += 1;
      setState(role, "hot");
      return { woke: true, slept: victims.map((victim) => victim.config.role) };
    });
  }

  function remember(decision: Decision) {
    decisions.push(decision);
    if (decisions.length > DECISIONS_KEPT) decisions.shift();
    console.log(JSON.stringify({ level: "info", service: "gpu-manager", message: "decision", ...decision }));
  }

  return {
    /** Read each vLLM server's real state; call once at start. */
    async sync() {
      for (const role of roles.values()) {
        const sleeping = await vllm.isSleeping(role.config.url);
        setState(role, sleeping ? (role.config.sleepLevel === 1 ? "warm" : "cold") : "hot");
      }
    },

    /** Make a model ready for a session, falling back in order when it can't be woken. */
    async acquire(requested: string, session: string): Promise<Grant> {
      const started = now();
      const first = runtime(requested);
      const order = [first, ...first.config.fallback.map(runtime)];
      for (const role of order) {
        const outcome = await tryServe(role);
        if (!outcome) continue;
        role.lastUsed = now();
        leases.set(session, { role: role.config.role, expires: now() + config.leaseSeconds * 1000 });
        const waitedMs = now() - started;
        remember({
          at: new Date(now()).toISOString(), requested, served: role.config.role, session, woke: outcome.woke, slept: outcome.slept, waitedMs,
          reason: role === first ? (outcome.woke ? "woke requested role" : "requested role was hot") : `fell back: ${requested} is busy`,
        });
        return { role: role.config, woke: outcome.woke, waitedMs };
      }
      remember({ at: new Date(now()).toISOString(), requested, served: null, session, woke: false, slept: [], waitedMs: now() - started, reason: "no capacity: every option is held by an active session" });
      throw new NoCapacityError(`No GPU can take ${requested} right now; active sessions hold every option.`);
    },

    release(session: string) {
      leases.delete(session);
    },

    /** Expire leases and put idle models to sleep. Call every few seconds. */
    async tick() {
      const at = now();
      for (const [session, lease] of leases) if (lease.expires <= at) leases.delete(session);
      for (const role of roles.values()) {
        const idle = role.state === "hot" && !role.config.minHot && !leased(role.config.role) && at - role.lastUsed >= role.config.idleSeconds * 1000;
        if (idle) await withGpu(role.config.gpu, async () => { if (role.state === "hot") await sleep(role); });
      }
    },

    state() {
      const at = now();
      return {
        roles: [...roles.values()].map((role) => ({
          role: role.config.role, gpu: role.config.gpu, state: role.state, leased: leased(role.config.role),
          idleSeconds: role.lastUsed ? Math.round((at - role.lastUsed) / 1000) : null,
        })),
        leases: [...leases.entries()].filter(([, lease]) => lease.expires > at).map(([session, lease]) => ({ session, role: lease.role, expiresInSeconds: Math.round((lease.expires - at) / 1000) })),
      };
    },

    decisions(): Decision[] {
      return [...decisions];
    },

    /** Prometheus text format. */
    metrics(): string {
      const at = now();
      const lines = [
        "# TYPE gpu_manager_role_state gauge",
        "# TYPE gpu_manager_swaps_total counter",
        "# TYPE gpu_manager_wake_seconds summary",
        "# TYPE gpu_manager_state_seconds_total counter",
        "# TYPE gpu_manager_leases gauge",
      ];
      for (const role of roles.values()) {
        const label = `role="${role.config.role}"`;
        for (const state of ["hot", "warm", "cold"] as const) {
          lines.push(`gpu_manager_role_state{${label},state="${state}"} ${role.state === state ? 1 : 0}`);
          const seconds = role.stateSeconds[state] + (role.state === state ? (at - role.since) / 1000 : 0);
          lines.push(`gpu_manager_state_seconds_total{${label},state="${state}"} ${seconds.toFixed(3)}`);
        }
        lines.push(`gpu_manager_swaps_total{${label}} ${role.swaps}`);
        lines.push(`gpu_manager_wake_seconds_sum{${label}} ${role.wakeSeconds.toFixed(3)}`);
        lines.push(`gpu_manager_wake_seconds_count{${label}} ${role.wakes}`);
        lines.push(`gpu_manager_leases{${label}} ${[...leases.values()].filter((lease) => lease.role === role.config.role && lease.expires > at).length}`);
      }
      return `${lines.join("\n")}\n`;
    },
  };
}

export type Manager = ReturnType<typeof createManager>;

export function httpVllmControl(fetcher: (input: string | URL | Request, init?: RequestInit) => Promise<Response>): VllmControl {
  async function post(url: string) {
    const response = await fetcher(url, { method: "POST", signal: AbortSignal.timeout(300_000) });
    if (!response.ok) throw new Error(`${url} answered HTTP ${response.status}`);
  }
  return {
    // vLLM takes the level as a query parameter.
    sleep: (url, level) => post(`${url}/sleep?level=${level}`),
    wake: (url) => post(`${url}/wake_up`),
    async isSleeping(url) {
      const response = await fetcher(`${url}/is_sleeping`, { signal: AbortSignal.timeout(10_000) });
      if (!response.ok) throw new Error(`${url}/is_sleeping answered HTTP ${response.status}`);
      const body: unknown = await response.json();
      return typeof body === "object" && body !== null && "is_sleeping" in body && body.is_sleeping === true;
    },
  };
}
