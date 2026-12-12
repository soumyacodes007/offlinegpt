import { afterEach, beforeEach, expect, test } from "bun:test";
import { inferenceKeys, usageRecords } from "@offlinegpt-platform/db";
import { createHarness, json, type Harness } from "./harness";

let h: Harness;
let owner: string;
beforeEach(async () => {
  h = await createHarness();
  owner = await h.setupOwner();
});
afterEach(async () => {
  await h.close();
});

test("issuing a new inference key revokes the previous one", async () => {
  const first = await json(await h.call("POST", "/v1/me/inference-key", { token: owner }));
  const second = await json(await h.call("POST", "/v1/me/inference-key", { token: owner }));
  expect(String(first.key)).toStartWith("ogk_");
  expect(first.key).not.toBe(second.key);
  const keys = await h.db.select().from(inferenceKeys);
  expect(keys.filter((key) => key.revokedAt === null)).toHaveLength(1);
  expect(JSON.stringify(keys)).not.toContain(String(second.key));
});

test("admins see usage per member and model", async () => {
  const me = await json(await h.call("GET", "/v1/me", { token: owner }));
  const memberId = String(me.id);
  await h.db.insert(usageRecords).values([
    { memberId, model: "main", promptTokens: 10, completionTokens: 5, status: "completed" },
    { memberId, model: "main", promptTokens: 4, completionTokens: null, status: "failed" },
  ]);
  const report = await json(await h.call("GET", "/v1/usage?days=1", { token: owner }));
  expect(report.usage).toEqual([{ memberId, email: "owner@example.test", model: "main", calls: 2, failed: 1, promptTokens: 14, completionTokens: 5, cost: null }]);
});

test("admins set daily limits per team and model, and see usage per team for charging it back", async () => {
  const memberId = String((await json(await h.call("GET", "/v1/me", { token: owner }))).id);
  const team = String(((await json(await h.call("POST", "/v1/teams", { token: owner, body: { name: "Finance" } }))).team as { id: string }).id);
  await h.call("PUT", `/v1/teams/${team}/members`, { token: owner, body: { memberIds: [memberId] } });
  expect((await json(await h.call("GET", "/v1/settings/usage-limits", { token: owner }))).limits).toEqual({ teams: {}, models: {} });

  const limits = { teams: { [team]: { dailyTokens: 50000 } }, models: { large: { dailyTokensPerMember: 2000 } } };
  expect((await h.call("PUT", "/v1/settings/usage-limits", { token: owner, body: limits })).status).toBe(200);
  expect((await json(await h.call("GET", "/v1/settings/usage-limits", { token: owner }))).limits).toEqual(limits);
  expect((await h.call("PUT", "/v1/settings/usage-limits", { token: owner, body: { teams: { team_missing: { dailyTokens: 1 } }, models: {} } })).status).toBe(400);
  expect((await h.call("PUT", "/v1/settings/usage-limits", { token: owner, body: { teams: {}, models: { large: { dailyTokensPerMember: 0 } } } })).status).toBe(400);

  await h.db.insert(usageRecords).values([
    { memberId, model: "main", promptTokens: 10, completionTokens: 5, status: "completed" },
    { memberId, model: "main", promptTokens: 20, completionTokens: 2, status: "completed" },
  ]);
  const report = await json(await h.call("GET", "/v1/usage/teams?days=1", { token: owner }));
  expect(report.usage).toEqual([{ teamId: team, team: "Finance", model: "main", members: 1, calls: 2, promptTokens: 30, completionTokens: 7, cost: null }]);
});

test("admins price each model and see spend per person, per team and per day", async () => {
  const memberId = String((await json(await h.call("GET", "/v1/me", { token: owner }))).id);
  const team = String(((await json(await h.call("POST", "/v1/teams", { token: owner, body: { name: "Finance" } }))).team as { id: string }).id);
  await h.call("PUT", `/v1/teams/${team}/members`, { token: owner, body: { memberIds: [memberId] } });
  expect((await json(await h.call("GET", "/v1/settings/model-prices", { token: owner }))).prices).toEqual({ currency: "USD", models: {} });

  const prices = { currency: "INR", models: { main: { inputPerMillion: 100, outputPerMillion: 400 } } };
  expect((await h.call("PUT", "/v1/settings/model-prices", { token: owner, body: prices })).status).toBe(200);
  expect((await h.call("PUT", "/v1/settings/model-prices", { token: owner, body: { currency: "rupees", models: {} } })).status).toBe(400);
  expect((await h.call("PUT", "/v1/settings/model-prices", { token: owner, body: { currency: "INR", models: { main: { inputPerMillion: -1, outputPerMillion: 0 } } } })).status).toBe(400);

  const now = Date.now();
  const yesterday = new Date(now - 24 * 60 * 60 * 1000);
  await h.db.insert(usageRecords).values([
    { memberId, model: "main", promptTokens: 10000, completionTokens: 5000, status: "completed", at: yesterday },
    { memberId, model: "main", promptTokens: 20000, completionTokens: 0, status: "completed", at: new Date(now) },
    { memberId, model: "unpriced", promptTokens: 7, completionTokens: 3, status: "failed", at: new Date(now) },
  ]);
  // main: 30,000 in at 100/M = 3, 5,000 out at 400/M = 2.
  const byMember = await json(await h.call("GET", "/v1/usage?days=7", { token: owner }));
  expect(byMember.currency).toBe("INR");
  expect(byMember.usage).toEqual([
    { memberId, email: "owner@example.test", model: "main", calls: 2, failed: 0, promptTokens: 30000, completionTokens: 5000, cost: 5 },
    { memberId, email: "owner@example.test", model: "unpriced", calls: 1, failed: 1, promptTokens: 7, completionTokens: 3, cost: null },
  ]);
  const byTeam = await json(await h.call("GET", "/v1/usage/teams?days=7", { token: owner }));
  expect((byTeam.usage as { model: string; cost: number | null }[]).map((row) => [row.model, row.cost])).toEqual([["main", 5], ["unpriced", null]]);

  const day = (date: Date) => date.toISOString().slice(0, 10);
  const daily = await json(await h.call("GET", "/v1/usage/daily?days=7", { token: owner }));
  expect(daily.days).toEqual([
    { day: day(yesterday), model: "main", calls: 1, failed: 0, promptTokens: 10000, completionTokens: 5000, cost: 3 },
    { day: day(new Date(now)), model: "main", calls: 1, failed: 0, promptTokens: 20000, completionTokens: 0, cost: 2 },
    { day: day(new Date(now)), model: "unpriced", calls: 1, failed: 1, promptTokens: 7, completionTokens: 3, cost: null },
  ]);
  expect((await h.call("GET", "/v1/usage/daily?days=0", { token: owner })).status).toBe(400);
  const audit = await json(await h.call("GET", "/v1/audit?action=usage.prices_changed", { token: owner }));
  expect(JSON.stringify(audit)).toContain("usage.prices_changed");
});

test("the models screen shows each model's health, last week's use, price, limit and the rules that name it", async () => {
  let gatewayUp = true;
  const models = await createHarness({
    modelGatewayUrl: "http://model-gateway.internal:8791/v1",
    route: async (input) => {
      const url = new URL(input instanceof Request ? input.url : input.toString());
      if (url.hostname !== "model-gateway.internal") return null;
      if (!gatewayUp) throw new TypeError("fetch failed");
      expect(url.pathname).toBe("/health/models");
      return Response.json({ models: [
        { alias: "main", displayName: "Qwen 7B", contextLength: 16384, ok: true, latencyMs: 40, error: null },
        { alias: "large", displayName: "Qwen 32B", contextLength: 32768, ok: false, latencyMs: null, error: "Not reachable" },
      ] });
    },
  });
  try {
    const admin = await models.setupOwner();
    const memberId = String((await json(await models.call("GET", "/v1/me", { token: admin }))).id);
    await models.db.insert(usageRecords).values([
      { memberId, model: "main", promptTokens: 100, completionTokens: 20, status: "completed" },
      { memberId, model: "main", promptTokens: 5, completionTokens: null, status: "failed" },
    ]);
    await models.call("PUT", "/v1/settings/model-prices", { token: admin, body: { currency: "USD", models: { main: { inputPerMillion: 1, outputPerMillion: 2 } } } });
    await models.call("PUT", "/v1/settings/usage-limits", { token: admin, body: { teams: {}, models: { large: { dailyTokensPerMember: 5000 } } } });
    expect((await models.call("POST", "/v1/rules", { token: admin, body: { kind: "model", target: "lar*", effect: "deny", principal: { type: "everyone" }, reason: "Not ready" } })).status).toBe(201);

    const screen = await json(await models.call("GET", "/v1/models", { token: admin }));
    expect(screen.gateway).toBe("ok");
    expect(screen.models).toEqual([
      { alias: "main", displayName: "Qwen 7B", contextLength: 16384, ok: true, latencyMs: 40, error: null, week: { calls: 2, failed: 1, tokens: 125, people: 1 }, price: { inputPerMillion: 1, outputPerMillion: 2 }, currency: "USD", dailyTokensPerMember: null, rules: 0 },
      { alias: "large", displayName: "Qwen 32B", contextLength: 32768, ok: false, latencyMs: null, error: "Not reachable", week: { calls: 0, failed: 0, tokens: 0, people: 0 }, price: null, currency: "USD", dailyTokensPerMember: 5000, rules: 1 },
    ]);

    gatewayUp = false;
    expect(await json(await models.call("GET", "/v1/models", { token: admin }))).toEqual({ gateway: "unreachable", models: [] });
  } finally {
    await models.close();
  }
  // Without a gateway set, the screen says so instead of failing.
  expect(await json(await h.call("GET", "/v1/models", { token: owner }))).toEqual({ gateway: "not_configured", models: [] });
});
