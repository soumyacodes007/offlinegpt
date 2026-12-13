/**
 * Runs the shipped knowledge search (schema, migrations, permission filter,
 * HNSW index, keyword and hybrid ranking) over a lab corpus, so the inference
 * lab measures the code we ship rather than a stand-in. Used by lane G
 * (bench/modal/lanes/g_docs.py, experiments #23, #31 and the RAG answer tests #45, #46).
 *
 *   bun scripts/knowledge-lab.ts <postgres-url> <corpus.jsonl> <queries.jsonl> <out.json>
 *
 * corpus.jsonl:  {"id", "text", "group", "embedding", "title"?, "supersededBy"?} per line; `group` (0-99) decides
 *                who may read it, `supersededBy` is the id of the corpus document that replaces this one.
 * queries.jsonl: {"id", "text", "embedding"} per line, embeddings unit length.
 * The database must be empty or a previous lab run; this script resets the knowledge tables.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { notLike } from "drizzle-orm";
import { accessRules, knowledgeDocuments, knowledgeSections, members, openDatabase } from "@offlinegpt-platform/db";
import { z } from "zod";
import { ensureEmbeddingIndex } from "../src/knowledge/embed";
import { keywordCandidates, readersFor, searchKnowledge, semanticCandidates, type Candidate } from "../src/knowledge/search";

const corpusLine = z.object({
  id: z.string().min(1), text: z.string(), group: z.number().int().min(0).max(99), embedding: z.array(z.number()).min(1),
  title: z.string().min(1).optional(), supersededBy: z.string().min(1).optional(),
});
const queryLine = z.object({ id: z.string().min(1), text: z.string().min(1), embedding: z.array(z.number()).min(1) });

/** Shares of the corpus a member may read in the permission experiment (#31): groups 0..share-1. */
const SHARES = [100, 50, 10, 1];
const DEPTH = 100;
const FILTERED_QUERIES = 100;
const FILTERED_K = 10;

function lines<T>(path: string, schema: z.ZodType<T>): T[] {
  return readFileSync(path, "utf8").split("\n").filter((line) => line.trim()).map((line) => schema.parse(JSON.parse(line)));
}

const pathOf = (group: number, id: string) => `lab/g${String(group).padStart(2, "0")}/${id}`;
const idOf = (row: { path: string }) => row.path.split("/").slice(2).join("/");

async function timed<T>(work: () => Promise<T>): Promise<{ value: T; ms: number }> {
  const began = performance.now();
  const value = await work();
  return { value, ms: performance.now() - began };
}

const [url, corpusPath, queriesPath, outPath] = process.argv.slice(2);
if (!url || !corpusPath || !queriesPath || !outPath) throw new Error("Usage: bun scripts/knowledge-lab.ts <postgres-url> <corpus.jsonl> <queries.jsonl> <out.json>");
const corpus = lines(corpusPath, corpusLine);
const queries = lines(queriesPath, queryLine);
const dimensions = corpus[0]?.embedding.length ?? 0;
const groupOf = new Map(corpus.map((doc) => [doc.id, doc.group]));
/** Path of the replacing document, as an admin's upload would record it; null when it is not in the corpus. */
function replacement(id: string | undefined): string | null {
  const group = id === undefined ? undefined : groupOf.get(id);
  return id === undefined || group === undefined ? null : pathOf(group, id);
}

const database = openDatabase(url);
try {
  await database.migrate();
  await ensureEmbeddingIndex(database.db, dimensions);
  const db = database.db;
  // Never point this at a real deployment: it refuses any database that has people in it.
  const [person] = await db.select({ email: members.email }).from(members).where(notLike(members.email, "%@lab.invalid")).limit(1);
  if (person) throw new Error("This database has real members; the knowledge lab only runs on a throwaway database.");
  await db.delete(knowledgeDocuments);
  await db.delete(accessRules);
  await db.delete(members);
  const now = new Date();

  // Load through the shipped schema; the HNSW index is maintained as rows arrive, as it is on upload.
  const load = await timed(async () => {
    for (let start = 0; start < corpus.length; start += 500) {
      const batch = corpus.slice(start, start + 500);
      await db.insert(knowledgeDocuments).values(batch.map((doc) => ({ id: `doc-${doc.id}`, path: pathOf(doc.group, doc.id), title: doc.title ?? doc.id, supersededBy: replacement(doc.supersededBy), createdBy: "lab" })));
      await db.insert(knowledgeSections).values(batch.map((doc) => ({ id: `sec-${doc.id}`, documentId: `doc-${doc.id}`, position: 1, heading: "", body: doc.text, embedding: doc.embedding })));
    }
  });

  // One member per share, each allowed groups 0..share-1 by document prefix rules, as an admin would grant them.
  const readers = new Map<number, Awaited<ReturnType<typeof readersFor>>>();
  for (const share of SHARES) {
    const id = `lab-share-${share}`;
    await db.insert(members).values({ id, email: `${id}@lab.invalid`, name: id });
    const rules: Array<typeof accessRules.$inferInsert> = Array.from({ length: share }, (_, group) => ({
      id: `rule-${share}-${group}`, kind: "knowledge-document", target: `lab/g${String(group).padStart(2, "0")}/*`, effect: "allow",
      principalType: "member", principalRef: id, reason: "lab", createdBy: "lab",
    }));
    await db.insert(accessRules).values(rules);
    readers.set(share, await readersFor(db, { id, role: "member" }, now));
  }
  const everyone = readers.get(100);
  if (!everyone) throw new Error("no full-access reader");

  type Ranked = Record<string, { ids: string[]; ms: number }>;
  const ids = (rows: Candidate[]) => rows.map(idOf);
  const keyword: Ranked = {};
  const vector: Ranked = {};
  const hybrid: Ranked = {};
  for (const query of queries) {
    const byKeyword = await timed(() => keywordCandidates(db, everyone, query.text, DEPTH));
    const byVector = await timed(() => semanticCandidates(db, everyone, query.embedding, DEPTH));
    // The whole shipped path, as the MCP tool runs it (limit raised to the lab's depth).
    const byBoth = await timed(() => searchKnowledge(db, { id: "lab-share-100", role: "member" }, query.text, now, DEPTH, query.embedding));
    keyword[query.id] = { ids: ids(byKeyword.value), ms: byKeyword.ms };
    vector[query.id] = { ids: ids(byVector.value), ms: byVector.ms };
    hybrid[query.id] = { ids: byBoth.value.map(idOf), ms: byBoth.ms };
  }
  const methods = { keyword, vector, hybrid };

  const filtered: Record<string, Ranked> = {};
  for (const share of SHARES) {
    const reader = readers.get(share);
    if (!reader) continue;
    const ranked: Ranked = {};
    for (const query of queries.slice(0, FILTERED_QUERIES)) {
      const result = await timed(() => semanticCandidates(db, reader, query.embedding, FILTERED_K));
      ranked[query.id] = { ids: ids(result.value), ms: result.ms };
    }
    filtered[share] = ranked;
  }

  writeFileSync(outPath, JSON.stringify({ documents: corpus.length, dimensions, loadSeconds: load.ms / 1000, depth: DEPTH, methods, filtered }));
} finally {
  await database.close();
}
