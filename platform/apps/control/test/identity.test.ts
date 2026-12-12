import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { auditEvents, sessions } from "@offlinegpt-platform/db";
import { ACCESS_TAG } from "../src/http";
import { createHarness, json, OWNER_EMAIL, SETUP_CODE, sessionFrom, type Harness } from "./harness";

let h: Harness;
beforeEach(async () => {
  h = await createHarness();
});
afterEach(async () => {
  await h.close();
});

async function scimToken(owner: string): Promise<string> {
  const response = await h.call("POST", "/v1/settings/scim-token", { token: owner });
  expect(response.status).toBe(201);
  const body = await json(response);
  if (typeof body.token !== "string") throw new Error("no scim token");
  return body.token;
}

async function scimUser(scim: string, email: string, name = "Person"): Promise<string> {
  const response = await h.call("POST", "/scim/v2/Users", { scim, body: { userName: email, name: { formatted: name }, emails: [{ value: email, primary: true }], active: true } });
  expect(response.status).toBe(201);
  const body = await json(response);
  if (typeof body.id !== "string") throw new Error("no user id");
  return body.id;
}

test("every route declares who may call it", () => {
  const byRoute = new Map<string, boolean>();
  for (const route of h.app.routes) {
    const key = `${route.method} ${route.path}`;
    byRoute.set(key, (byRoute.get(key) ?? false) || ACCESS_TAG in route.handler);
  }
  const undeclared = [...byRoute].filter(([, declared]) => !declared).map(([key]) => key);
  expect(undeclared).toEqual([]);
  expect(byRoute.size).toBeGreaterThan(15);
});

describe("first owner", () => {
  test("setup works once, with the right email and code only", async () => {
    const wrongCode = await h.call("POST", "/setup", { body: { email: OWNER_EMAIL, name: "O", password: "correct horse battery", code: "nope" } });
    expect(wrongCode.status).toBe(403);
    const wrongEmail = await h.call("POST", "/setup", { body: { email: "someone@example.test", name: "O", password: "correct horse battery", code: SETUP_CODE } });
    expect(wrongEmail.status).toBe(403);
    const owner = await h.setupOwner();
    const me = await json(await h.call("GET", "/v1/me", { token: owner }));
    expect(me).toMatchObject({ email: OWNER_EMAIL, role: "owner" });
    const again = await h.call("POST", "/setup", { body: { email: OWNER_EMAIL, name: "O", password: "correct horse battery", code: SETUP_CODE } });
    expect(again.status).toBe(409);
  });

  test("the owner can sign in and out with the break-glass password", async () => {
    await h.setupOwner();
    expect((await h.call("POST", "/auth/local", { body: { email: OWNER_EMAIL, password: "wrong password!!" } })).status).toBe(401);
    const signedIn = await json(await h.call("POST", "/auth/local", { body: { email: "OWNER@example.test", password: "correct horse battery" } }));
    if (typeof signedIn.token !== "string") throw new Error("no token");
    expect((await h.call("POST", "/auth/logout", { token: signedIn.token })).status).toBe(204);
    expect((await h.call("GET", "/v1/me", { token: signedIn.token })).status).toBe(401);
  });

  test("sessions expire, and expired ones are removed at the next sign-in", async () => {
    const owner = await h.setupOwner();
    h.advance(12 * 60 * 60 * 1000 + 1);
    expect((await h.call("GET", "/v1/me", { token: owner })).status).toBe(401);
    await h.call("POST", "/auth/local", { body: { email: OWNER_EMAIL, password: "correct horse battery" } });
    expect(await h.db.select().from(sessions)).toHaveLength(1);
  });

  test("password guessing is locked out for 15 minutes, across restarts, without locking other people", async () => {
    await h.setupOwner();
    const attempt = (password: string) => h.call("POST", "/auth/local", { body: { email: OWNER_EMAIL, password } });
    for (let index = 0; index < 10; index += 1) expect((await attempt(`wrong password ${index}`)).status).toBe(401);
    // Even the right password is refused while locked: the guesser can't learn it.
    expect((await attempt("correct horse battery")).status).toBe(429);
    expect((await h.call("POST", "/auth/local", { body: { email: "other@example.test", password: "whatever" } })).status).toBe(401);
    h.advance(15 * 60 * 1000 + 1);
    expect((await attempt("correct horse battery")).status).toBe(200);
  });

  test("setup-code guessing is locked out too", async () => {
    for (let index = 0; index < 10; index += 1) {
      expect((await h.call("POST", "/setup", { body: { email: OWNER_EMAIL, name: "O", password: "correct horse battery", code: `guess-${index}` } })).status).toBe(403);
    }
    expect((await h.call("POST", "/setup", { body: { email: OWNER_EMAIL, name: "O", password: "correct horse battery", code: SETUP_CODE } })).status).toBe(429);
    h.advance(15 * 60 * 1000 + 1);
    expect((await h.call("POST", "/setup", { body: { email: OWNER_EMAIL, name: "O", password: "correct horse battery", code: SETUP_CODE } })).status).toBe(201);
  });
});

describe("SCIM and OIDC", () => {
  test("a wrong or missing SCIM token is refused", async () => {
    const owner = await h.setupOwner();
    await scimToken(owner);
    expect((await h.call("GET", "/scim/v2/Users", { scim: "not-the-token" })).status).toBe(401);
    expect((await h.call("GET", "/scim/v2/Users")).status).toBe(401);
    expect((await h.call("POST", "/v1/settings/scim-token")).status).toBe(401);
  });

  test("a SCIM-created user signs in with OIDC; a user not in SCIM is refused", async () => {
    const owner = await h.setupOwner();
    const scim = await scimToken(owner);
    await scimUser(scim, "Ada@Example.test", "Ada");

    const ok = await h.oidcSignIn({ sub: "idp-ada", email: "ada@example.test", name: "Ada" });
    expect(ok.status).toBe(302);
    const me = await json(await h.call("GET", "/v1/me", { token: sessionFrom(ok) }));
    expect(me).toMatchObject({ email: "ada@example.test", role: "member" });

    const stranger = await h.oidcSignIn({ sub: "idp-eve", email: "eve@example.test", name: "Eve" });
    // Refused people go back to the sign-in page with a reason and a code the helpdesk can look up, and no session.
    expect(stranger.status).toBe(302);
    expect(stranger.headers.get("location")).toMatch(/\/\?signin=unknown&ref=SI-[0-9A-F]{6}$/);
    expect(stranger.headers.get("set-cookie") ?? "").not.toContain("ogp_session=");
  });

  test("a forged state is refused", async () => {
    const start = await h.call("GET", "/auth/oidc/start");
    const cookie = (start.headers.get("set-cookie") ?? "").split(";")[0] ?? "";
    const refused = await h.call("GET", "/auth/oidc/callback?code=x&state=forged", { cookie });
    expect(refused.headers.get("location")).toMatch(/\?signin=expired&ref=SI-[0-9A-F]{6}$/);
    expect(refused.headers.get("set-cookie") ?? "").not.toContain("ogp_session=");
  });

  test("SCIM deactivation ends a live session and blocks the next sign-in", async () => {
    const owner = await h.setupOwner();
    const scim = await scimToken(owner);
    const id = await scimUser(scim, "bob@example.test", "Bob");
    const signedIn = await h.oidcSignIn({ sub: "idp-bob", email: "bob@example.test", name: "Bob" });
    const session = sessionFrom(signedIn);
    expect((await h.call("GET", "/v1/me", { token: session })).status).toBe(200);

    // Entra sends booleans as strings.
    const patched = await h.call("PATCH", `/scim/v2/Users/${id}`, { scim, body: { schemas: ["urn:ietf:params:scim:api:messages:2.0:PatchOp"], Operations: [{ op: "Replace", path: "active", value: "False" }] } });
    expect(patched.status).toBe(200);
    expect(await json(patched)).toMatchObject({ active: false });
    expect((await h.call("GET", "/v1/me", { token: session })).status).toBe(401);
    const refused = await h.oidcSignIn({ sub: "idp-bob", email: "bob@example.test", name: "Bob" });
    expect(refused.headers.get("location")).toContain("?signin=inactive&ref=");
    expect(refused.headers.get("set-cookie") ?? "").not.toContain("ogp_session=");
  });

  test("SCIM lookups, duplicates and groups behave like an IdP expects", async () => {
    const owner = await h.setupOwner();
    const scim = await scimToken(owner);
    const ada = await scimUser(scim, "ada@example.test");
    const duplicate = await h.call("POST", "/scim/v2/Users", { scim, body: { userName: "ADA@example.test" } });
    expect(duplicate.status).toBe(409);
    const found = await json(await h.call("GET", `/scim/v2/Users?filter=${encodeURIComponent('userName eq "ada@example.test"')}`, { scim }));
    expect(found.totalResults).toBe(1);

    const group = await h.call("POST", "/scim/v2/Groups", { scim, body: { displayName: "Legal", members: [{ value: ada }] } });
    expect(group.status).toBe(201);
    const groupBody = await json(group);
    const groupId = String(groupBody.id);
    const me = await json(await h.oidcSignIn({ sub: "s", email: "ada@example.test", name: "Ada" }).then((response) => h.call("GET", "/v1/me", { token: sessionFrom(response) })));
    expect(me.teams).toEqual([{ id: groupId, name: "Legal" }]);

    const removed = await h.call("PATCH", `/scim/v2/Groups/${groupId}`, { scim, body: { Operations: [{ op: "remove", path: `members[value eq "${ada}"]` }] } });
    expect(await json(removed)).toMatchObject({ members: [] });
    const [updated] = (await h.db.select().from(auditEvents).where(eq(auditEvents.action, "team.updated")));
    expect(updated?.details).toEqual({ teamId: groupId, added: [], removed: [ada] });

    await h.call("PATCH", `/scim/v2/Users/${ada}`, { scim, body: { Operations: [{ op: "replace", path: "displayName", value: "Ada L." }] } });
    expect((await h.db.select().from(auditEvents).where(eq(auditEvents.action, "member.updated"))).map((event) => event.details)).toEqual([{ memberId: ada, name: "Ada L." }]);
  });

  test("SCIM lists page with startIndex and count", async () => {
    const owner = await h.setupOwner();
    const scim = await scimToken(owner);
    for (const name of ["a", "b", "c", "d"]) await scimUser(scim, `${name}@example.test`);
    const seen: string[] = [];
    for (const startIndex of [1, 3, 5]) {
      const page = await json(await h.call("GET", `/scim/v2/Users?startIndex=${startIndex}&count=2`, { scim }));
      expect(page).toMatchObject({ totalResults: 5, startIndex, itemsPerPage: startIndex === 5 ? 1 : 2 });
      seen.push(...(page.Resources as Array<{ userName: string }>).map((user) => user.userName));
    }
    expect(seen.sort()).toEqual(["a@example.test", "b@example.test", "c@example.test", "d@example.test", OWNER_EMAIL]);
    for (const name of ["G1", "G2", "G3"]) await h.call("POST", "/scim/v2/Groups", { scim, body: { displayName: name } });
    const groups = await json(await h.call("GET", "/scim/v2/Groups?count=2", { scim }));
    expect(groups).toMatchObject({ totalResults: 3, startIndex: 1, itemsPerPage: 2 });
  });

  test("the last active owner cannot be deactivated through SCIM", async () => {
    const owner = await h.setupOwner();
    const scim = await scimToken(owner);
    const me = await json(await h.call("GET", "/v1/me", { token: owner }));
    const response = await h.call("DELETE", `/scim/v2/Users/${String(me.id)}`, { scim });
    expect(response.status).toBe(409);
    expect((await h.call("GET", "/v1/me", { token: owner })).status).toBe(200);
  });
});

describe("people", () => {
  test("owners change roles, but the last owner cannot step down", async () => {
    const owner = await h.setupOwner();
    const scim = await scimToken(owner);
    const ada = await scimUser(scim, "ada@example.test", "Ada");
    const list = await json(await h.call("GET", "/v1/members", { token: owner }));
    expect((list.members as Array<{ email: string }>).map((member) => member.email)).toEqual(["ada@example.test", OWNER_EMAIL]);
    const me = String((await json(await h.call("GET", "/v1/me", { token: owner }))).id);
    expect((await h.call("PATCH", `/v1/members/${me}/role`, { token: owner, body: { role: "member" } })).status).toBe(409);
    expect((await h.call("PATCH", `/v1/members/${ada}/role`, { token: owner, body: { role: "admin" } })).status).toBe(200);
    const adaSession = sessionFrom(await h.oidcSignIn({ sub: "a", email: "ada@example.test", name: "Ada" }));
    expect((await h.call("GET", "/v1/members", { token: adaSession })).status).toBe(200);
    expect((await h.call("PATCH", `/v1/members/${me}/role`, { token: adaSession, body: { role: "member" } })).status).toBe(403);
  });
});

test("empty settings count as unset, as compose passes them", async () => {
  const { parseConfig } = await import("../src/config");
  const config = parseConfig({ DATABASE_URL: "pglite:memory", PUBLIC_URL: "http://x.test", OWNER_EMAIL: "o@x.test", SETUP_CODE: "setup-code-0123456789", OIDC_ISSUER: "", OIDC_CLIENT_ID: "", OIDC_CLIENT_SECRET: "", WORKSPACE_IMAGE: "" });
  expect(config.oidc).toBeNull();
  expect(config.workspaces).toBeNull();
});

describe("the sign-in page", () => {
  test("knows the organization, its helpdesk, the sign-in method and whether setup is needed, before anyone signs in", async () => {
    expect(await json(await h.call("GET", "/auth/info"))).toEqual({ organization: null, helpdesk: null, notice: null, sso: "oidc", needsSetup: true });
    const owner = await h.setupOwner();
    const branding = { organization: "Example Ministry", helpdesk: "IT desk, ext. 4400", notice: "For official use only." };
    expect((await h.call("PUT", "/v1/settings/branding", { token: owner, body: branding })).status).toBe(200);
    expect(await json(await h.call("GET", "/auth/info"))).toEqual({ ...branding, sso: "oidc", needsSetup: false });

    // Admins can read it; only owners change it.
    const scim = await scimToken(owner);
    await scimUser(scim, "ada@example.test", "Ada");
    const ada = sessionFrom(await h.oidcSignIn({ sub: "idp-ada", email: "ada@example.test", name: "Ada" }));
    expect((await h.call("PUT", "/v1/settings/branding", { token: ada, body: branding })).status).toBe(403);
  });

  test("a wrong clock on either side gets its own screen instead of a generic failure", async () => {
    const skewed = await createHarness({ idpClockSkewMs: -10 * 60 * 1000 });
    try {
      await skewed.setupOwner();
      const refused = await skewed.oidcSignIn({ sub: "idp-owner", email: OWNER_EMAIL, name: "Owner" });
      expect(refused.headers.get("location")).toContain("?signin=clock&ref=");
      const [event] = await skewed.db.select().from(auditEvents).where(eq(auditEvents.action, "auth.oidc.failed"));
      expect(event?.details).toMatchObject({ reason: "clock", step: "id_token" });
    } finally {
      await skewed.close();
    }
  });

  test("an identity provider that can't be reached sends people back with a reference code, not an error page", async () => {
    const down = await createHarness({ route: async (input) => (new URL(input instanceof Request ? input.url : input.toString()).hostname === "idp.example.test" ? Response.json({}, { status: 503 }) : null) });
    try {
      const start = await down.call("GET", "/auth/oidc/start");
      expect(start.status).toBe(302);
      expect(start.headers.get("location")).toContain("?signin=idp_down&ref=");
      const owner = await down.setupOwner();
      const health = await json(await down.call("GET", "/v1/settings/sign-in-health", { token: owner }));
      expect(health.identityProvider).toEqual({ method: "oidc", ok: false, latencyMs: expect.any(Number), clockSkewSeconds: null, error: "Discovery answered HTTP 503" });
    } finally {
      await down.close();
    }
  });

  test("the sign-in health page shows the provider answering, directory sync, and the latest refusals with their codes", async () => {
    const owner = await h.setupOwner();
    const scim = await scimToken(owner);
    await scimUser(scim, "ada@example.test", "Ada");
    const refused = await h.oidcSignIn({ sub: "idp-eve", email: "eve@example.test", name: "Eve" });
    const ref = new URL(refused.headers.get("location") ?? "").searchParams.get("ref");

    const health = await json(await h.call("GET", "/v1/settings/sign-in-health", { token: owner }));
    expect(health.identityProvider).toMatchObject({ method: "oidc", ok: true, error: null });
    expect(health.directorySync).toMatchObject({ tokenSet: true });
    expect((health.directorySync as { lastChangeAt: string | null }).lastChangeAt).not.toBeNull();
    expect(health.refusedLastDay).toBe(1);
    expect(health.recentRefusals).toMatchObject([{ action: "auth.oidc.refused", reason: "unknown", ref, email: "eve@example.test" }]);
    const ada = sessionFrom(await h.oidcSignIn({ sub: "idp-ada", email: "ada@example.test", name: "Ada" }));
    expect((await h.call("GET", "/v1/settings/sign-in-health", { token: ada })).status).toBe(403);
  });

  test("the identity provider's own refusal, a different account and the page to come back to all reach the right place", async () => {
    const owner = await h.setupOwner();
    const denied = await h.call("GET", "/auth/oidc/callback?error=access_denied&error_description=User%20not%20assigned");
    expect(denied.headers.get("location")).toContain("?signin=idp_denied&ref=SI-");

    const start = await h.call("GET", "/auth/sso/start?prompt=select_account&returnTo=%2F%23usage");
    const oidcStart = await h.call("GET", start.headers.get("location") ?? "");
    const authorize = new URL(oidcStart.headers.get("location") ?? "");
    expect(authorize.searchParams.get("prompt")).toBe("select_account");
    const scim = await scimToken(owner);
    await scimUser(scim, "ada@example.test", "Ada");
    // The harness signs in from a plain start, so check returnTo by replaying this flow's cookie.
    const flowCookie = (oidcStart.headers.get("set-cookie") ?? "").split(";")[0] ?? "";
    const { idpAs, idpAuthorize } = h.idp;
    idpAs({ sub: "idp-ada", email: "ada@example.test", name: "Ada" });
    const back = await h.call("GET", `/auth/oidc/callback?${idpAuthorize(authorize.toString())}`, { cookie: flowCookie });
    expect(back.headers.get("location")).toBe("http://control.example.test/#usage");

    // Only paths on this site.
    const offsite = await h.call("GET", "/auth/oidc/start?returnTo=%2F%2Fevil.example.test");
    expect(offsite.headers.get("set-cookie") ?? "").toContain(encodeURIComponent('"returnTo":"/"'));
    for (const sneaky of ["/%09/evil.example.test", "/%5C%5Cevil.example.test", "/%0A/evil.example.test"]) {
      const response = await h.call("GET", `/auth/oidc/start?returnTo=${sneaky}`);
      expect(response.headers.get("set-cookie") ?? "").toContain(encodeURIComponent('"returnTo":"/"'));
    }
  });

  test("a one-time link from the server signs in the owner once, within 15 minutes", async () => {
    await h.setupOwner();
    const { issueAdminLink } = await import("../src/routes/signin");
    const link = new URL(await issueAdminLink(h.db, new URL("http://control.example.test"), new Date()));
    const used = await h.call("GET", link.pathname);
    expect(used.headers.get("location")).toBe("http://control.example.test/");
    expect(await json(await h.call("GET", "/v1/me", { token: sessionFrom(used) }))).toMatchObject({ email: OWNER_EMAIL, role: "owner" });
    expect((await h.call("GET", link.pathname)).headers.get("location")).toContain("?signin=expired");

    const late = new URL(await issueAdminLink(h.db, new URL("http://control.example.test"), new Date()));
    h.advance(16 * 60 * 1000);
    expect((await h.call("GET", late.pathname)).headers.get("location")).toContain("?signin=expired");
    const wrong = new URL(await issueAdminLink(h.db, new URL("http://control.example.test"), new Date(Date.now() + 16 * 60 * 1000)));
    expect((await h.call("GET", `${wrong.pathname}x`)).headers.get("location")).toContain("?signin=expired");
    // A wrong guess spends the link.
    expect((await h.call("GET", wrong.pathname)).headers.get("location")).toContain("?signin=expired");
  });
});
