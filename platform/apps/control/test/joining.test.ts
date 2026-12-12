import { afterEach, beforeEach, expect, test } from "bun:test";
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

const cookieFrom = (response: Response, name: string) => (response.headers.get("set-cookie") ?? "").split(/,(?=\s*\w+=)/).map((part) => part.trim().split(";")[0] ?? "").find((part) => part.startsWith(`${name}=`)) ?? "";

test("someone the identity provider knows but this workspace doesn't can ask for access, and an admin lets them in", async () => {
  const refused = await h.oidcSignIn({ sub: "idp-eve", email: "eve@example.test", name: "Eve" });
  const ref = new URL(refused.headers.get("location") ?? "").searchParams.get("ref");
  const join = cookieFrom(refused, "ogp_join");
  expect(join).not.toBe("");

  // The refusal screen knows who they are without another sign-in, and nothing reaches admins until they ask.
  expect(await json(await h.call("GET", "/auth/join-request", { cookie: join }))).toEqual({ email: "eve@example.test", name: "Eve", ref, status: "draft" });
  expect((await json(await h.call("GET", "/v1/join-requests", { token: owner }))).requests).toEqual([]);
  expect((await h.call("GET", "/auth/join-request")).status).toBe(404);

  expect(await json(await h.call("POST", "/auth/join-request", { cookie: join, body: { note: "I joined Finance this week." } }))).toEqual({ status: "pending" });
  // Asking twice from a second refused attempt doesn't add a second request.
  const again = await h.oidcSignIn({ sub: "idp-eve", email: "eve@example.test", name: "Eve" });
  await h.call("POST", "/auth/join-request", { cookie: cookieFrom(again, "ogp_join"), body: {} });
  const pending = (await json(await h.call("GET", "/v1/join-requests", { token: owner }))).requests as { id: string; email: string; note: string; ref: string }[];
  expect(pending.map((request) => [request.email, request.note, request.ref])).toEqual([["eve@example.test", "I joined Finance this week.", String(ref)]]);

  const team = String(((await json(await h.call("POST", "/v1/teams", { token: owner, body: { name: "Finance" } }))).team as { id: string }).id);
  const approved = await h.call("POST", `/v1/join-requests/${pending[0]?.id}/approve`, { token: owner, body: { teamId: team } });
  expect(approved.status).toBe(200);
  expect((await json(await h.call("GET", "/v1/join-requests", { token: owner }))).requests).toEqual([]);

  const signedIn = await h.oidcSignIn({ sub: "idp-eve", email: "eve@example.test", name: "Eve" });
  expect(signedIn.headers.get("location")).not.toContain("signin=");
  const me = await json(await h.call("GET", "/v1/me", { token: sessionFrom(signedIn) }));
  expect(me).toMatchObject({ email: "eve@example.test", role: "member", teams: [{ id: team, name: "Finance" }] });
  expect((await h.call("POST", `/v1/join-requests/${pending[0]?.id}/decline`, { token: owner })).status).toBe(404);
});

test("an invite lets the named person in on their first sign-in with the role and team it gives, once", async () => {
  const team = String(((await json(await h.call("POST", "/v1/teams", { token: owner, body: { name: "Legal" } }))).team as { id: string }).id);
  const created = await h.call("POST", "/v1/invites", { token: owner, body: { email: "Kai@Example.test", role: "admin", teamId: team, days: 3 } });
  expect(created.status).toBe(201);
  const { link, invite } = await json(created);
  const token = new URL(String(link)).searchParams.get("invite") ?? "";
  expect(await json(await h.call("GET", `/auth/invites/${token}`))).toMatchObject({ email: "kai@example.test" });
  expect((await json(await h.call("GET", "/v1/invites", { token: owner }))).invites).toMatchObject([{ email: "kai@example.test", role: "admin", teamId: team }]);

  // Someone else signing in gets nothing from Kai's invite.
  expect((await h.oidcSignIn({ sub: "idp-zed", email: "zed@example.test", name: "Zed" })).headers.get("location")).toContain("signin=unknown");

  const signedIn = await h.oidcSignIn({ sub: "idp-kai", email: "kai@example.test", name: "Kai" });
  const me = await json(await h.call("GET", "/v1/me", { token: sessionFrom(signedIn) }));
  expect(me).toMatchObject({ email: "kai@example.test", role: "admin", teams: [{ id: team, name: "Legal" }] });
  expect((await h.call("GET", `/auth/invites/${token}`)).status).toBe(404);
  expect((await json(await h.call("GET", "/v1/invites", { token: owner }))).invites).toEqual([]);
  expect((await h.call("POST", "/v1/invites", { token: owner, body: { email: "kai@example.test" } })).status).toBe(409);
  expect((await h.call("DELETE", `/v1/invites/${(invite as { id: string }).id}`, { token: owner })).status).toBe(404);
});

test("invites expire, can be revoked, and only owners invite admins", async () => {
  const kai = String((await json(await h.call("POST", "/v1/invites", { token: owner, body: { email: "kai@example.test", days: 1 } }))).link);

  const lee = await json(await h.call("POST", "/v1/invites", { token: owner, body: { email: "lee@example.test" } }));
  expect((await h.call("DELETE", `/v1/invites/${(lee.invite as { id: string }).id}`, { token: owner })).status).toBe(204);
  expect((await h.oidcSignIn({ sub: "idp-lee", email: "lee@example.test", name: "Lee" })).headers.get("location")).toContain("signin=unknown");

  // An admin (not an owner) may invite members but not admins.
  await h.call("POST", "/v1/invites", { token: owner, body: { email: "ada@example.test", role: "admin" } });
  const ada = sessionFrom(await h.oidcSignIn({ sub: "idp-ada", email: "ada@example.test", name: "Ada" }));
  expect((await h.call("POST", "/v1/invites", { token: ada, body: { email: "max@example.test", role: "admin" } })).status).toBe(403);
  expect((await h.call("POST", "/v1/invites", { token: ada, body: { email: "max@example.test" } })).status).toBe(201);
  expect((await h.call("POST", "/v1/invites", { token: ada, body: { email: "max@example.test", teamId: "team_missing" } })).status).toBe(404);

  // A day later, Kai's one-day invite no longer works.
  h.advance(25 * 60 * 60 * 1000);
  expect((await h.call("GET", `/auth/invites/${new URL(kai).searchParams.get("invite")}`)).status).toBe(404);
  expect((await h.oidcSignIn({ sub: "idp-kai", email: "kai@example.test", name: "Kai" })).headers.get("location")).toContain("signin=unknown");
});
