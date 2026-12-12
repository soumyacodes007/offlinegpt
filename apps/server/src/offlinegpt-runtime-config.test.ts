import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  buildOfflineGptRuntimeConfig,
  buildOfflineGptRuntimeConfigObjectFromSnapshot,
  keepOfflineGptRuntimeConfigFileFresh,
  offlinegptRuntimeConfigFilePath,
  writeOfflineGptRuntimeConfigFile,
} from "./offlinegpt-runtime-config.js";
import { writeGlobalRuntimeOpencodeConfig, writeRuntimeOpencodeConfig } from "./runtime-opencode-config-store.js";
import type { ServerConfig } from "./types.js";

const roots: string[] = [];
const cleanups: Array<() => void> = [];
let previousDb: string | undefined;

afterEach(async () => {
  while (cleanups.length) cleanups.pop()?.();
  while (roots.length) await rm(roots.pop()!, { recursive: true, force: true });
  if (previousDb === undefined) delete process.env.OFFLINEGPT_RUNTIME_DB;
  else process.env.OFFLINEGPT_RUNTIME_DB = previousDb;
});

async function setup() {
  const root = await mkdtemp(join(tmpdir(), "offlinegpt-runtime-config-file-"));
  roots.push(root);
  previousDb = process.env.OFFLINEGPT_RUNTIME_DB;
  process.env.OFFLINEGPT_RUNTIME_DB = join(root, "runtime.sqlite");
  const config: ServerConfig = {
    host: "127.0.0.1",
    port: 0,
    token: "owt_test_token",
    hostToken: "owt_host_token",
    approval: { mode: "auto", timeoutMs: 1000 },
    corsOrigins: ["*"],
    workspaces: [
      { id: "ws_1", name: "Workspace", path: root, preset: "starter", workspaceType: "local" },
    ],
    authorizedRoots: [root],
    readOnly: false,
    startedAt: Date.now(),
    tokenSource: "cli",
    hostTokenSource: "cli",
    logFormat: "pretty",
    logRequests: false,
  };
  return { root, config };
}

async function readConfigFile(config: ServerConfig): Promise<Record<string, unknown>> {
  const raw = await readFile(offlinegptRuntimeConfigFilePath(config), "utf8");
  return JSON.parse(raw) as Record<string, unknown>;
}

describe("offlinegpt runtime config file", () => {
  test("managed browser restrictions use scalar actions in global and agent permissions", () => {
    const parsed = buildOfflineGptRuntimeConfigObjectFromSnapshot({
      managedPolicy: {
        execution: {
          commands: "deny", blockedCommands: ["curl *"], approvalCommands: [],
          browserOrigins: ["https://approved.example"], blockBrowserUploads: true,
        },
      },
    });
    const permission = { bash: { "*": "deny", "curl *": "deny" }, webfetch: "deny", websearch: "deny" };
    expect(parsed.permission).toEqual(permission);
    expect(parsed.agent).toMatchObject({ offlinegpt: { permission } });
    expect(parsed.managedPolicy).toBeUndefined();
    expect(buildOfflineGptRuntimeConfigObjectFromSnapshot({}).permission).toEqual({});
  });

  test("approval command patterns make the engine ask before running them, and a block still wins", () => {
    const parsed = buildOfflineGptRuntimeConfigObjectFromSnapshot({
      managedPolicy: {
        execution: { commands: "allow", blockedCommands: ["git push --force*"], approvalCommands: ["git push*", "git push --force*"], blockBrowserUploads: false },
      },
    });
    expect(parsed.permission).toEqual({ bash: { "git push*": "ask", "git push --force*": "deny" } });
  });

  test("writes global-row MCPs and offlinegpt defaults into the file", async () => {
    const { config } = await setup();
    await writeGlobalRuntimeOpencodeConfig(config, (current) => ({
      ...current,
      mcp: {
        posthog: { type: "remote", url: "https://mcp.posthog.com/mcp", enabled: true },
        "offlinegpt-connect-stale": { type: "remote", url: "https://cloud.example/stale", enabled: true },
      },
    }));

    const { path } = await writeOfflineGptRuntimeConfigFile(config);
    expect(path).toBe(offlinegptRuntimeConfigFilePath(config));

    const parsed = await readConfigFile(config);
    const mcp = parsed.mcp as Record<string, Record<string, unknown>>;
    expect(mcp.posthog?.enabled).toBe(true);
    expect(mcp["offlinegpt-connect-stale"]).toBeUndefined();
    expect(parsed.default_agent).toBe("offlinegpt");
    expect(Array.isArray(parsed.plugin)).toBe(true);
    if (!Array.isArray(parsed.plugin)) throw new Error("Expected runtime plugins");
    expect(parsed.plugin).not.toContain("opencode-chrome-devtools");
    expect(parsed.plugin.some(
      (plugin) => typeof plugin === "string" && /offlinegpt-chrome-devtools\.(?:ts|js)$/.test(plugin),
    )).toBe(true);
    expect(parsed.agent).toMatchObject({
      offlinegpt: {
        permission: {
          skill: {
            "customize-opencode": "deny",
            "get-started": "deny",
            "command-creator": "deny",
            "agent-creator": "deny",
            "plugin-creator": "deny",
          },
        },
      },
    });
  });

  test("workspace runtime rows never reach the injected file", async () => {
    const { config } = await setup();
    await writeRuntimeOpencodeConfig(config, "ws_1", (current) => ({
      ...current,
      mcp: { posthog: { type: "remote", url: "https://mcp.posthog.com/mcp", enabled: true } },
    }));

    await writeOfflineGptRuntimeConfigFile(config);

    const parsed = await readConfigFile(config);
    const mcp = (parsed.mcp ?? {}) as Record<string, Record<string, unknown>>;
    expect(mcp.posthog).toBeUndefined();
  });

  test("offlinegpt prompt states identity, repo memory, artifacts, and Connect routing once, without the removed Memory Bank", async () => {
    const { config } = await setup();
    await writeOfflineGptRuntimeConfigFile(config);

    const parsed = await readConfigFile(config);
    const agent = parsed.agent as Record<string, { prompt?: string }>;
    const prompt = agent.offlinegpt?.prompt ?? "";

    expect(prompt.startsWith("You are OfflineGPT.")).toBe(true);
    expect(prompt).toContain("## Memory\n");
    expect(prompt).toContain("## OfflineGPT Artifacts");
    expect(prompt).toContain("## Connected work");
    // Den removed the Memory Bank; the prompt must not teach capabilities that
    // the live catalog can no longer return.
    expect(prompt).not.toContain("Memory Bank");
    expect(prompt).not.toContain("postMemory");
    expect(prompt).not.toContain("getMemorySearch");
    // Connect tool names appear exactly once each, in the base prompt's own
    // routing paragraph; the diagnostics prompt markers key on them.
    expect(prompt.match(/offlinegpt-cloud_search_capabilities/g)).toHaveLength(1);
    expect(prompt.match(/offlinegpt-cloud_execute_capability/g)).toHaveLength(1);
    expect(prompt).not.toContain("2-4 keyword variants");
    // Skill capture defers to the runtime skill-authoring mode instead of
    // contradicting it with a workspace-only default.
    expect(prompt).toContain("`Skill creation:` instruction");
    expect(prompt).not.toContain("factor them into a skill");
  });

  test("keepOfflineGptRuntimeConfigFileFresh rewrites the file on ENGINE_GLOBAL writes", async () => {
    const { config } = await setup();
    await writeOfflineGptRuntimeConfigFile(config);
    cleanups.push(keepOfflineGptRuntimeConfigFileFresh(config));

    await writeGlobalRuntimeOpencodeConfig(config, (current) => ({
      ...current,
      mcp: { stripe: { type: "remote", url: "https://mcp.stripe.com", enabled: false } },
    }));

    // The refresh is fire-and-forget; poll briefly for the rewrite.
    let mcp: Record<string, Record<string, unknown>> = {};
    for (let attempt = 0; attempt < 50; attempt += 1) {
      const parsed = await readConfigFile(config);
      mcp = (parsed.mcp ?? {}) as Record<string, Record<string, unknown>>;
      if (mcp.stripe) break;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    expect(mcp.stripe?.enabled).toBe(false);
  });

  test("workspace runtime writes do not rewrite the file", async () => {
    const { config } = await setup();
    await writeOfflineGptRuntimeConfigFile(config);
    cleanups.push(keepOfflineGptRuntimeConfigFileFresh(config));

    await writeRuntimeOpencodeConfig(config, "ws_1", (current) => ({
      ...current,
      mcp: { other: { type: "remote", url: "https://example.com/mcp", enabled: true } },
    }));
    await new Promise((resolve) => setTimeout(resolve, 50));

    const parsed = await readConfigFile(config);
    const mcp = (parsed.mcp ?? {}) as Record<string, Record<string, unknown>>;
    expect(mcp.other).toBeUndefined();
  });

  test("builds byte-stable config for repeated snapshots", async () => {
    const { config } = await setup();
    await writeGlobalRuntimeOpencodeConfig(config, (current) => ({
      ...current,
      mcp: { posthog: { type: "remote", url: "https://mcp.posthog.com/mcp" } },
    }));

    const first = await buildOfflineGptRuntimeConfig(config);
    const second = await buildOfflineGptRuntimeConfig(config);

    expect(second).toBe(first);
  });

  test("builds byte-stable config for equivalent snapshots with different key order", async () => {
    const { config } = await setup();
    await writeGlobalRuntimeOpencodeConfig(config, () => ({
      mcp: {
        zeta: { url: "https://z.example/mcp", type: "remote" },
        alpha: { type: "remote", url: "https://a.example/mcp" },
      },
      provider: {
        zeta: { npm: "@ai-sdk/openai-compatible", name: "Zeta" },
        alpha: { name: "Alpha", npm: "@ai-sdk/openai-compatible" },
      },
    }));
    const first = await buildOfflineGptRuntimeConfig(config);

    await writeGlobalRuntimeOpencodeConfig(config, () => ({
      provider: {
        alpha: { npm: "@ai-sdk/openai-compatible", name: "Alpha" },
        zeta: { name: "Zeta", npm: "@ai-sdk/openai-compatible" },
      },
      mcp: {
        alpha: { url: "https://a.example/mcp", type: "remote" },
        zeta: { type: "remote", url: "https://z.example/mcp" },
      },
    }));
    const second = await buildOfflineGptRuntimeConfig(config);

    expect(second).toBe(first);
  });
});
