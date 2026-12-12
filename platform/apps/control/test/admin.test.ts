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

test("the offboarding preview says what deactivating someone will do, and warns about the last owner", async () => {
  const scim = String((await json(await h.call("POST", "/v1/settings/scim-token", { token: owner }))).token);
  await h.call("POST", "/scim/v2/Users", { scim, body: { userName: "ada@example.test" } });
  const ada = sessionFrom(await h.oidcSignIn({ sub: "idp-ada", email: "ada@example.test", name: "Ada" }));
  const adaId = String((await json(await h.call("GET", "/v1/me", { token: ada }))).id);
  const team = String(((await json(await h.call("POST", "/v1/teams", { token: owner, body: { name: "Finance" } }))).team as { id: string }).id);
  await h.call("PUT", `/v1/teams/${team}/members`, { token: owner, body: { memberIds: [adaId] } });
  await h.call("POST", "/v1/me/inference-key", { token: ada });
  await h.call("POST", "/v1/rules", { token: owner, body: { kind: "model", target: "large", effect: "allow", principal: { type: "member", id: adaId }, reason: "Pilot" } });

  const preview = await json(await h.call("GET", `/v1/members/${adaId}/offboarding`, { token: owner }));
  expect(preview).toEqual({
    member: { id: adaId, email: "ada@example.test", name: "ada@example.test", role: "member", active: true },
    blocked: null,
    signedInSessions: 1,
    liveKeys: 1,
    workspace: null,
    pendingRequests: 0,
    rulesNamingThem: [{ kind: "model", target: "large", effect: "allow" }],
    teams: ["Finance"],
  });
  const ownerId = String((await json(await h.call("GET", "/v1/me", { token: owner }))).id);
  expect((await json(await h.call("GET", `/v1/members/${ownerId}/offboarding`, { token: owner }))).blocked).toBe("This is the last owner. Make someone else an owner first.");
  expect((await h.call("GET", `/v1/members/${ownerId}/offboarding`, { token: ada })).status).toBe(403);
});
