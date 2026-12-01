import { createApp } from "./app";
import { parseEnv } from "./config";
import { createManager, httpVllmControl } from "./manager";

const { port, config, options } = parseEnv(process.env);
const manager = createManager({ config, vllm: httpVllmControl(fetch), now: () => Date.now() });
await manager.sync();
const timer = setInterval(() => {
  manager.tick().catch((error: unknown) => console.error(JSON.stringify({ level: "error", service: "gpu-manager", message: "tick failed", error: String(error) })));
}, 2000);
const server = Bun.serve({ port, hostname: "0.0.0.0", fetch: createApp(manager, fetch, options).fetch, idleTimeout: 255 });
console.log(JSON.stringify({ level: "info", service: "gpu-manager", message: "listening", port: server.port, roles: config.roles.map((role) => role.role) }));

async function shutdown() {
  clearInterval(timer);
  await server.stop();
  process.exit(0);
}
process.on("SIGTERM", () => void shutdown());
process.on("SIGINT", () => void shutdown());
