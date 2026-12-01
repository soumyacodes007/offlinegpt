import { afterEach, expect, test } from "bun:test";
import { sql } from "drizzle-orm";
import { createHarness, json, sessionFrom, type Harness } from "./harness";

const EMBEDDINGS = "http://embedder.internal.test/v1";
/** Words that mean the same thing share a dimension, like a real embedding model would place them close together. */
const CONCEPTS = [["leave", "vacation", "holiday", "time off"], ["salary", "pay", "compensation", "wage"], ["laptop", "computer", "device"]];
let embedderUp = true;
let embedCalls = 0;

function embed(text: string): number[] {
  const lower = text.toLowerCase();
  return [...CONCEPTS.map((words) => words.filter((word) => lower.includes(word)).length), 0.01];
}

async function embedder(input: string | URL | Request, init?: RequestInit): Promise<Response | null> {
  if ((input instanceof Request ? input.url : input.toString()) !== `${EMBEDDINGS}/embeddings`) return null;
  embedCalls += 1;
  if (!embedderUp) return new Response("down", { status: 503 });
  const body = JSON.parse(typeof init?.body === "string" ? init.body : "{}");
  return Response.json({ data: (body.input as string[]).map((text, index) => ({ index, embedding: embed(text) })) });
}

let h: Harness;
afterEach(async () => {
  await h.close();
  embedderUp = true;
  embedCalls = 0;
});

const HANDBOOK = "# Annual leave\nEveryone gets 24 days of annual leave.\n\n## Salary bands\nBand A pays 40,000.\n\n## Laptops\nIT replaces laptops every three years.";

async function setup() {
  h = await createHarness({ embeddingsUrl: EMBEDDINGS, route: embedder });
  const owner = await h.setupOwner();
  const scim = String((await json(await h.call("POST", "/v1/settings/scim-token", { token: owner }))).token);
  await h.call("POST", "/scim/v2/Users", { scim, body: { userName: "ada@example.test" } });
  const ada = sessionFrom(await h.oidcSignIn({ sub: "a", email: "ada@example.test", name: "Ada" }));
  return { owner, ada };
}

const upload = (owner: string) => h.call("POST", "/v1/knowledge/documents", { token: owner, body: { path: "policies/handbook", title: "Handbook", content: HANDBOOK, audience: [{ type: "role", id: "member" }] } });
const search = async (token: string, query: string): Promise<string[]> => ((await json(await h.call("POST", "/v1/knowledge/search", { token, body: { query } }))).results as Array<{ heading: string }>).map((hit) => hit.heading);

test("meaning-based search finds sections that share no words with the question", async () => {
  const { owner, ada } = await setup();
  const uploaded = await json(await upload(owner));
  expect((uploaded.document as { embedded: boolean }).embedded).toBe(true);
  // "vacation" appears nowhere in the handbook; keyword search alone finds nothing.
  expect(await search(ada, "how many vacation days")).toEqual(["Annual leave"]);
  expect((await search(ada, "what is my pay"))[0]).toBe("Salary bands");
  // Exact words still work.
  expect((await search(ada, "laptops"))[0]).toBe("Laptops");
});

test("permissions still apply to meaning-based results", async () => {
  const { owner, ada } = await setup();
  const document = (await json(await upload(owner))).document as { id: string };
  const detail = await json(await h.call("GET", `/v1/knowledge/documents/${document.id}`, { token: owner }));
  const salary = (detail.sections as Array<{ id: string; heading: string }>).find((section) => section.heading === "Salary bands");
  await h.call("PATCH", `/v1/knowledge/sections/${salary?.id ?? ""}`, { token: owner, body: { sensitivity: "restricted" } });
  expect(await search(ada, "what is my pay")).not.toContain("Salary bands");
});

test("meaning-based search filters permissions inside the index scan, so hidden sections can't crowd out readable ones", async () => {
  const { owner, ada } = await setup();
  // 250 sections nearer in meaning than anything Ada may read, in a document only the owner may read.
  const hidden = Array.from({ length: 250 }, (_, index) => `# Payroll ${index}\nsalary pay wage compensation ${index}`).join("\n\n");
  await h.call("POST", "/v1/knowledge/documents", { token: owner, body: { path: "finance/payroll", title: "Payroll", content: hidden, audience: [{ type: "role", id: "owner" }] } });
  await upload(owner);
  // "remuneration" shares no word with any section, so only the vector search can find it.
  expect((await search(ada, "what is my pay remuneration"))[0]).toBe("Salary bands");

  // The search runs through the HNSW index for this vector size, not a scan of every vector.
  const plan = await h.db.transaction(async (tx) => {
    await tx.execute(sql`set local enable_seqscan = off`);
    await tx.execute(sql`set local hnsw.iterative_scan = relaxed_order`);
    return tx.execute(sql`explain select id from knowledge_sections where embedding is not null and vector_dims(embedding) = 4 order by (embedding::vector(4) <#> '[0,1,0,0]'::vector(4)) limit 5`);
  });
  expect(JSON.stringify(plan)).toContain("knowledge_sections_embedding_4_idx");
});

test("vectors of the wrong size are refused rather than stored", async () => {
  // A model that answers 2-long vectors while the deployment says 4.
  h = await createHarness({ embeddingsUrl: EMBEDDINGS, route: async (input) => ((input instanceof Request ? input.url : input.toString()) === `${EMBEDDINGS}/embeddings` ? Response.json({ data: [{ index: 0, embedding: [1, 0] }] }) : null) });
  const owner = await h.setupOwner();
  const uploaded = await h.call("POST", "/v1/knowledge/documents", { token: owner, body: { path: "a", title: "A", content: "# A\nsalary", audience: [] } });
  expect(((await json(uploaded)).document as { embedded: boolean }).embedded).toBe(false);
  const reindex = await h.call("POST", "/v1/knowledge/reindex", { token: owner, body: {} });
  expect(reindex.status).toBe(409);
  expect(String((await json(reindex)).message)).toContain("EMBEDDINGS_DIMENSIONS");
});

test("when the embeddings model is down, upload and search still work by keyword, and a re-index catches up", async () => {
  const { owner, ada } = await setup();
  embedderUp = false;
  const uploaded = await upload(owner);
  expect(uploaded.status).toBe(201);
  expect(((await json(uploaded)).document as { embedded: boolean }).embedded).toBe(false);
  expect(await search(ada, "annual leave")).toEqual(["Annual leave"]);
  expect(await search(ada, "vacation")).toEqual([]);

  embedderUp = true;
  const reindexed = await h.call("POST", "/v1/knowledge/reindex", { token: owner, body: {} });
  expect((await json(reindexed)).embedded).toBe(3);
  expect(await search(ada, "vacation")).toEqual(["Annual leave"]);
  const calls = embedCalls;
  // Nothing is missing now, so a plain re-index embeds nothing.
  expect((await json(await h.call("POST", "/v1/knowledge/reindex", { token: owner, body: {} }))).embedded).toBe(0);
  expect(embedCalls).toBe(calls);
  expect((await json(await h.call("POST", "/v1/knowledge/reindex", { token: owner, body: { all: true } }))).embedded).toBe(3);
});
