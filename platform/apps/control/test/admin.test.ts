import { afterEach, beforeEach, expect, test } from "bun:test";
import { usageRecords } from "@offlinegpt-platform/db";
import { createHarness, json, sessionFrom, type Harness } from "./harness";

let h: Harness;
let owner: string;
beforeEach(async () => {
  h = await createHarness();
  owner = await h.setupOwner();
});
afterEach(async () => {
  await h.close();
});

test("the setup checklist ticks off steps as the admin does them", async () => {
  const before = await json(await h.call("GET", "/v1/setup-checklist", { token: owner }));
  const done = (body: Record<string, unknown>) => (body.steps as { id: string; done: boolean }[]).filter((step) => step.done).map((step) => step.id);
  // The harness has OIDC and no workspaces, so sign-in and backups are already fine.
  expect(done(before)).toEqual(["sign-in", "backups"]);
  expect(before.total).toBe(9);

  await h.call("PUT", "/v1/settings/branding", { token: owner, body: { organization: "Example Ministry", helpdesk: "ext. 4400", notice: null } });
  await h.call("POST", "/v1/settings/scim-token", { token: owner });
  await h.call("PUT", "/v1/settings/model-prices", { token: owner, body: { currency: "USD", models: { main: { inputPerMillion: 1, outputPerMillion: 1 } } } });
  await h.call("PUT", "/v1/settings/workspace-policy", { token: owner, body: { commands: "allow", blockedCommands: [], approvalCommands: [], browserOrigins: null, blockBrowserUploads: false } });
  await h.call("POST", "/v1/invites", { token: owner, body: { email: "kai@example.test" } });
  expect(done(await json(await h.call("GET", "/v1/setup-checklist", { token: owner })))).toEqual(["sign-in", "helpdesk", "directory", "prices", "rules", "backups", "people"]);
});

test("the errors log lists refused sign-ins with their reference codes and failed model calls, newest first", async () => {
  const refused = await h.oidcSignIn({ sub: "idp-eve", email: "eve@example.test", name: "Eve" });
  const ref = new URL(refused.headers.get("location") ?? "").searchParams.get("ref");
  const memberId = String((await json(await h.call("GET", "/v1/me", { token: owner }))).id);
  await h.db.insert(usageRecords).values({ memberId, model: "main", promptTokens: 5, completionTokens: null, status: "failed", at: new Date(Date.now() + 1000) });

  const log = await json(await h.call("GET", "/v1/errors?days=1", { token: owner }));
  expect(log.errors).toEqual([
    { at: expect.any(String), category: "model", code: "call_failed", message: "A call to main failed or timed out.", who: "owner@example.test", ref: null },
    { at: expect.any(String), category: "sign-in", code: "unknown", message: "Signed in with the identity provider but has no account here.", who: "eve@example.test", ref },
  ]);
  expect((await h.call("GET", "/v1/errors?days=0", { token: owner })).status).toBe(400);
});

