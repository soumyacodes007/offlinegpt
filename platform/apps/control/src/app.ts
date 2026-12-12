import { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import type { Deps } from "./deps";
import { access, type AppEnv } from "./http";
import { registerAuditRoutes } from "./routes/audit";
import { registerAuthRoutes } from "./routes/auth";
import { registerInferenceRoutes } from "./routes/inference";
import { registerKnowledgeRoutes } from "./routes/knowledge";
import { registerConnectionRoutes } from "./routes/connections";
import { registerLibraryRoutes } from "./routes/library";
import { registerPluginRoutes } from "./routes/plugins";
import { registerMcpRoutes } from "./routes/mcp";
import { registerOidcRoutes } from "./routes/oidc";
import { registerSamlRoutes } from "./routes/saml";
import { registerSsoRoutes } from "./routes/sso";
import { registerJoiningRoutes } from "./routes/joining";
import { registerSignInRoutes } from "./routes/signin";
import { registerAdminRoutes } from "./routes/admin";
import { registerModelRoutes } from "./routes/models";
import { registerPeopleRoutes } from "./routes/people";
import { registerRequestRoutes } from "./routes/requests";
import { registerRuleRoutes } from "./routes/rules";
import { registerScimRoutes } from "./routes/scim";
import { registerWorkspaceRoutes } from "./routes/workspaces";
import { registerConsoleRoutes } from "./routes/console";

export function createApp(deps: Deps): Hono<AppEnv> {
  const app = new Hono<AppEnv>();

  app.get("/health", access(deps, "public"), (c) => c.json({ ok: true }));
  registerAuthRoutes(app, deps);
  registerOidcRoutes(app, deps);
  registerSamlRoutes(app, deps);
  registerSsoRoutes(app, deps);
  registerJoiningRoutes(app, deps);
  registerSignInRoutes(app, deps);
  registerAdminRoutes(app, deps);
  registerScimRoutes(app, deps);
  registerRuleRoutes(app, deps);
  registerRequestRoutes(app, deps);
  registerAuditRoutes(app, deps);
  registerInferenceRoutes(app, deps);
  registerModelRoutes(app, deps);
  registerWorkspaceRoutes(app, deps);
  registerKnowledgeRoutes(app, deps);
  registerMcpRoutes(app, deps);
  registerLibraryRoutes(app, deps);
  registerConnectionRoutes(app, deps);
  registerPluginRoutes(app, deps);
  registerPeopleRoutes(app, deps);
  if (deps.config.consoleDir) registerConsoleRoutes(app, deps, deps.config.consoleDir);

  app.notFound((c) => c.json({ error: "not_found", message: "No such route." }, 404));
  app.onError((error, c) => {
    if (error instanceof HTTPException) return error.getResponse();
    console.error(JSON.stringify({ level: "error", service: "control", message: "Unhandled error", error: error.message, path: c.req.path }));
    return c.json({ error: "internal", message: "Something went wrong." }, 500);
  });
  return app;
}
