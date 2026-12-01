import { expect, test } from "bun:test";
import { eq, sql } from "drizzle-orm";
import { knowledgeDocuments, knowledgeSections, members, openDatabase, teamMembers, teams } from "../src";

test("migrations build a working schema and are safe to re-run", async () => {
  const handle = openDatabase("pglite:memory");
  try {
    await handle.migrate();
    await handle.migrate();
    await handle.db.insert(members).values({ id: "m1", email: "a@example.test", name: "A" });
    await handle.db.insert(teams).values({ id: "t1", name: "Legal" });
    await handle.db.insert(teamMembers).values({ teamId: "t1", memberId: "m1" });
    const [row] = await handle.db.select().from(members).where(eq(members.id, "m1"));
    expect(row?.role).toBe("member");
    expect(row?.active).toBe(true);
    await expect((async () => { await handle.db.insert(members).values({ id: "m2", email: "a@example.test", name: "Dup" }); })()).rejects.toThrow();
    await handle.db.delete(members).where(eq(members.id, "m1"));
    expect(await handle.db.select().from(teamMembers)).toEqual([]);
  } finally {
    await handle.close();
  }
});

test("knowledge embeddings are pgvector vectors of any size", async () => {
  const handle = openDatabase("pglite:memory");
  try {
    await handle.migrate();
    await handle.db.insert(knowledgeDocuments).values({ id: "d1", path: "a", title: "A", createdBy: "m1" });
    await handle.db.insert(knowledgeSections).values([
      { id: "s1", documentId: "d1", position: 1, heading: "H", body: "B", embedding: [0.6, 0.8] },
      { id: "s2", documentId: "d1", position: 2, heading: "H", body: "B", embedding: [1, 0, 0] },
    ]);
    const rows = await handle.db.select({ id: knowledgeSections.id, embedding: knowledgeSections.embedding }).from(knowledgeSections).orderBy(knowledgeSections.id);
    expect(rows).toEqual([{ id: "s1", embedding: [0.6, 0.8] }, { id: "s2", embedding: [1, 0, 0] }]);
    // The 0013 migration converts stored real[] values with pgvector's cast.
    const [converted] = await handle.db
      .select({ distance: sql<number>`('{0.6,0.8}'::real[]::vector <#> ${knowledgeSections.embedding})::float8`.mapWith(Number) })
      .from(knowledgeSections)
      .where(eq(knowledgeSections.id, "s1"));
    expect(converted?.distance).toBeCloseTo(-1, 5);
  } finally {
    await handle.close();
  }
});

test("rejects unknown database URLs", () => {
  expect(() => openDatabase("mysql://x")).toThrow("DATABASE_URL");
});
