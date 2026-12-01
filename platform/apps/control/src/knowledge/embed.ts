import { and, eq, isNull, sql } from "drizzle-orm";
import { knowledgeSections, type Database } from "@offlinegpt-platform/db";
import { z } from "zod";
import type { Deps } from "../deps";

/**
 * Meaning-based search support: texts become unit-length vectors from the
 * deployment's OpenAI-compatible embeddings endpoint, so the inner product is
 * the cosine similarity. Optional: without EMBEDDINGS_URL search is keyword-only.
 */
const BATCH = 32;
/** Sections embedded per round of `embedMissingSections`, so a re-index never loads the whole knowledge base. */
const PAGE = BATCH * 8;
const MAX_CHARS = 8000;
const responseSchema = z.object({ data: z.array(z.object({ index: z.number().int(), embedding: z.array(z.number()) })) });

function unit(vector: number[]): number[] {
  const length = Math.sqrt(vector.reduce((sum, value) => sum + value * value, 0));
  return length ? vector.map((value) => value / length) : vector;
}

/** The HNSW index search uses: one per vector size, so changing models never breaks the table. Safe to call on each start. */
export async function ensureEmbeddingIndex(db: Database, dimensions: number): Promise<void> {
  if (!Number.isInteger(dimensions) || dimensions < 1 || dimensions > 2000) throw new Error("Embedding dimensions must be a whole number from 1 to 2000.");
  await db.execute(sql.raw(`CREATE INDEX IF NOT EXISTS "knowledge_sections_embedding_${dimensions}_idx" ON "knowledge_sections" USING hnsw (("embedding"::vector(${dimensions})) vector_ip_ops) WHERE vector_dims("embedding") = ${dimensions}`));
}

export async function embedTexts(deps: Deps, texts: string[]): Promise<number[][]> {
  const embeddings = deps.config.embeddings;
  if (!embeddings) throw new Error("No embeddings model is set up.");
  const vectors: number[][] = [];
  for (let start = 0; start < texts.length; start += BATCH) {
    const input = texts.slice(start, start + BATCH).map((text) => text.slice(0, MAX_CHARS));
    const response = await deps.fetch(`${embeddings.url}/embeddings`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: embeddings.model, input }),
      signal: AbortSignal.timeout(60_000),
    });
    if (!response.ok) throw new Error(`The embeddings model answered HTTP ${response.status}.`);
    const parsed = responseSchema.parse(await response.json());
    const ordered = [...parsed.data].sort((a, b) => a.index - b.index);
    if (ordered.length !== input.length) throw new Error("The embeddings model returned the wrong number of vectors.");
    if (ordered.some((item) => item.embedding.length !== embeddings.dimensions)) {
      throw new Error(`The embeddings model returned vectors that aren't ${embeddings.dimensions} long; check EMBEDDINGS_DIMENSIONS.`);
    }
    vectors.push(...ordered.map((item) => unit(item.embedding)));
  }
  return vectors;
}

/** Embed sections that have no vector yet (all of a document's, or every missing one), a page at a time. Returns how many were embedded. */
export async function embedMissingSections(deps: Deps, documentId?: string): Promise<number> {
  if (!deps.config.embeddings) return 0;
  let embedded = 0;
  for (;;) {
    const missing = await deps.db
      .select({ id: knowledgeSections.id, heading: knowledgeSections.heading, body: knowledgeSections.body })
      .from(knowledgeSections)
      .where(and(isNull(knowledgeSections.embedding), ...(documentId ? [eq(knowledgeSections.documentId, documentId)] : [])))
      .orderBy(knowledgeSections.id)
      .limit(PAGE);
    if (!missing.length) return embedded;
    const vectors = await embedTexts(deps, missing.map((section) => `${section.heading}\n${section.body}`));
    // One statement per page instead of one per section.
    const rows = missing.map((section, index) => sql`(${section.id}, ${JSON.stringify(vectors[index])}::vector)`);
    await deps.db.execute(sql`update ${knowledgeSections} set embedding = page.embedding from (values ${sql.join(rows, sql`, `)}) as page(id, embedding) where ${knowledgeSections.id} = page.id`);
    embedded += missing.length;
  }
}

/** Drop every vector, e.g. after switching models (vectors from different models can't be compared). */
export async function clearEmbeddings(deps: Deps): Promise<void> {
  await deps.db.update(knowledgeSections).set({ embedding: null });
}
