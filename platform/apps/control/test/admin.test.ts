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

