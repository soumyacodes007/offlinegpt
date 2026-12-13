import { and, eq, isNotNull, sql, type SQL } from "drizzle-orm";
import { KIND_BASELINES, loadRules, subjectOf } from "@offlinegpt-platform/access";
import { knowledgeDocuments, knowledgeSections, type Database } from "@offlinegpt-platform/db";
import { decideMany, kindTargets, type Rule, type Subject, type Target } from "@offlinegpt-platform/policy";

export type SearchHit = {
  path: string;
  title: string;
  section: string;
  heading: string;
  text: string;
  sensitivity: "ordinary" | "sensitive" | "restricted";
  /** Page, slide or sheet the text is on, for citations; null when the document has no pages. */
  page: number | null;
  /** Path of the document that replaces this one; null when it is current. */
  supersededBy: string | null;
};

const CANDIDATES = 200;
/** Reciprocal rank fusion constant: how much lower ranks still count. */
const FUSION_K = 60;
/**
 * Keyword ranks count half as much as meaning ranks when both are fused: on
 * SciFact this put the right document in the top 10 for 86% of questions,
 * against 82% at equal weight and 83% for meaning alone.
 */
const KEYWORD_WEIGHT = 0.5;
/** Below this cosine similarity a section isn't about the question at all. */
const MIN_SIMILARITY = 0.2;
export const MAX_RESULTS = 20;

export function sectionId(path: string, position: number): string {
  return `${path}#${position}`;
}

const candidateColumns = {
  path: knowledgeDocuments.path,
  title: knowledgeDocuments.title,
  position: knowledgeSections.position,
  heading: knowledgeSections.heading,
  body: knowledgeSections.body,
  sensitivity: knowledgeSections.sensitivity,
  page: knowledgeSections.page,
  supersededBy: knowledgeDocuments.supersededBy,
};
export type Candidate = { path: string; title: string; position: number; heading: string; body: string; sensitivity: SearchHit["sensitivity"]; page: number | null; supersededBy: string | null };

/** The member's permission rules, loaded once per search. */
export type Readers = { subject: Subject; documentRules: Rule[]; sectionRules: Rule[]; now: Date };

export async function readersFor(db: Database, member: { id: string; role: "owner" | "admin" | "member" }, now: Date): Promise<Readers> {
  return { subject: await subjectOf(db, member), documentRules: await loadRules(db, "knowledge-document"), sectionRules: await loadRules(db, "knowledge-section"), now };
}

/** True when `id` matches any target; one JSON parameter per list, however many rules there are. */
function matchesAny(id: SQL, targets: Target[]): SQL {
  const exact = targets.flatMap((target) => (target.type === "exact" ? [target.id] : []));
  const prefixes = targets.flatMap((target) => (target.type === "prefix" ? [target.prefix] : []));
  if (!exact.length && !prefixes.length) return sql`false`;
  return sql`(${id} in (select jsonb_array_elements_text(${JSON.stringify(exact)}::jsonb)) or exists (select 1 from jsonb_array_elements_text(${JSON.stringify(prefixes)}::jsonb) as prefix(value) where starts_with(${id}, prefix.value)))`;
}

/**
 * What the member may read, as a WHERE clause: the same decision as
 * `decide` (see kindTargets), so LIMIT counts only readable sections and
 * nothing readable is pushed out by sections the member can't see.
 */
function readable(readers: Readers): SQL {
  const documents = kindTargets({ subject: readers.subject, kind: "knowledge-document", rules: readers.documentRules, now: readers.now });
  const sections = kindTargets({ subject: readers.subject, kind: "knowledge-section", rules: readers.sectionRules, now: readers.now });
  const path = sql`${knowledgeDocuments.path}`;
  const section = sql`(${knowledgeDocuments.path} || '#' || ${knowledgeSections.position})`;
  const allowedBy = (id: SQL, targets: ReturnType<typeof kindTargets>, open: boolean) =>
    sql`(not ${matchesAny(id, targets.deny)} and (${matchesAny(id, targets.allow)}${open ? sql` or not ${matchesAny(id, targets.restricting)}` : sql``}))`;
  return and(
    allowedBy(path, documents, KIND_BASELINES["knowledge-document"] === "open"),
    allowedBy(section, sections, KIND_BASELINES["knowledge-section"] === "open"),
    // Restricted text needs an allow rule on the section itself, not just the document audience.
    sql`(${knowledgeSections.sensitivity} <> 'restricted' or ${matchesAny(section, sections.allow)})`,
  ) ?? sql`false`;
}

/**
 * Readable sections sharing any of the question's words, best first. A
 * question rarely holds every word of its answer, so one shared word is enough
 * to be a candidate; rank adds up the shared words, a rare word counting for
 * more than a common one. Words English treats as filler ("the", "what") are left out.
 */
export async function keywordCandidates(db: Database, readers: Readers, query: string, limit = CANDIDATES): Promise<Candidate[]> {
  const lexeme = sql`to_tsquery('simple', quote_literal(word))`;
  const words = await db
    .select({
      word: sql<string>`word`,
      sections: sql`(select count(*) from ${knowledgeSections} where ${knowledgeSections.search} @@ ${lexeme})`.mapWith(Number),
      total: sql`(select count(*) from ${knowledgeSections})`.mapWith(Number),
    })
    .from(sql`unnest(tsvector_to_array(to_tsvector('simple', ${query}))) as word`)
    .where(sql`to_tsvector('english', word) <> ''::tsvector`);
  if (!words.length) return [];
  const weighted = sql`jsonb_to_recordset(${JSON.stringify(words.map((row) => ({ word: row.word, weight: Math.log(1 + row.total / (1 + row.sections)) })))}::jsonb) as weighted(word text, weight float8)`;
  const score = sql`(select sum(weight * ts_rank(${knowledgeSections.search}, ${lexeme})) from ${weighted})`;
  return db
    .select(candidateColumns)
    .from(knowledgeSections)
    .innerJoin(knowledgeDocuments, eq(knowledgeDocuments.id, knowledgeSections.documentId))
    .where(and(sql`${knowledgeSections.search} @@ (select to_tsquery('simple', string_agg(quote_literal(word), ' | ')) from ${weighted})`, readable(readers)))
    .orderBy(sql`${score} desc`, knowledgeDocuments.path, knowledgeSections.position)
    .limit(limit);
}

/**
 * Readable sections nearest in meaning to the question's unit vector, best
 * first, through pgvector's HNSW index for that vector size. Iterative index
 * scans keep reading the index until `limit` sections pass the permission
 * filter, so a member who may read little still gets complete results.
 */
export async function semanticCandidates(db: Database, readers: Readers, queryVector: number[], limit = CANDIDATES): Promise<Candidate[]> {
  const dimensions = queryVector.length;
  if (!Number.isInteger(dimensions) || dimensions < 1 || dimensions > 2000) return [];
  const size = sql.raw(String(dimensions));
  const vector = JSON.stringify(queryVector.map((value) => (Number.isFinite(value) ? value : 0)));
  // `<#>` is the negative inner product; for unit vectors, minus the cosine similarity.
  const distance = sql<number>`((${knowledgeSections.embedding})::vector(${size}) <#> ${vector}::vector(${size}))`;
  const rows = await db.transaction(async (tx) => {
    await tx.execute(sql`set local hnsw.iterative_scan = relaxed_order`);
    await tx.execute(sql.raw(`set local hnsw.ef_search = ${Math.min(1000, Math.max(40, limit))}`));
    return tx
      .select({ ...candidateColumns, distance: distance.mapWith(Number) })
      .from(knowledgeSections)
      .innerJoin(knowledgeDocuments, eq(knowledgeDocuments.id, knowledgeSections.documentId))
      .where(and(isNotNull(knowledgeSections.embedding), sql`vector_dims(${knowledgeSections.embedding}) = ${size}`, readable(readers)))
      .orderBy(distance)
      .limit(limit);
  });
  // Relaxed order can return neighbours slightly out of order; put them back.
  return rows
    .filter((row) => -row.distance >= MIN_SIMILARITY)
    .sort((a, b) => a.distance - b.distance)
    .map(({ distance: _distance, ...row }) => row);
}

/** Merge ranked lists by weighted reciprocal rank fusion, keeping each section once. */
function fuse(lists: { rows: Candidate[]; weight: number }[]): Candidate[] {
  const scores = new Map<string, { row: Candidate; score: number }>();
  for (const list of lists) {
    for (const [rank, row] of list.rows.entries()) {
      const key = sectionId(row.path, row.position);
      const entry = scores.get(key) ?? { row, score: 0 };
      entry.score += list.weight / (FUSION_K + rank + 1);
      scores.set(key, entry);
    }
  }
  return [...scores.values()].sort((a, b) => b.score - a.score).map((entry) => entry.row);
}

/**
 * Keyword search, plus meaning-based search when a query vector is given,
 * both limited in SQL to what this member may read right now. See
 * docs/platform-spec/knowledge.md.
 */
export async function searchKnowledge(db: Database, member: { id: string; role: "owner" | "admin" | "member" }, query: string, now: Date, limit = MAX_RESULTS, queryVector?: number[]): Promise<SearchHit[]> {
  const readers = await readersFor(db, member, now);
  const keyword = await keywordCandidates(db, readers, query);
  const ranked = queryVector ? fuse([{ rows: keyword, weight: KEYWORD_WEIGHT }, { rows: await semanticCandidates(db, readers, queryVector), weight: 1 }]) : keyword;
  if (!ranked.length) return [];
  // Current documents first; replaced ones (an old circular) still show, after them and labelled.
  const candidates = [...ranked.filter((row) => !row.supersededBy), ...ranked.filter((row) => row.supersededBy)];

  // The SQL filter already applied these rules; deciding again here means a bug in one can't leak text.
  const documents = decideMany({ subject: readers.subject, kind: "knowledge-document", ids: [...new Set(candidates.map((row) => row.path))], rules: readers.documentRules, baseline: KIND_BASELINES["knowledge-document"], now });
  const sections = decideMany({ subject: readers.subject, kind: "knowledge-section", ids: candidates.map((row) => sectionId(row.path, row.position)), rules: readers.sectionRules, baseline: KIND_BASELINES["knowledge-section"], now });

  const hits: SearchHit[] = [];
  for (const row of candidates) {
    if (!documents.get(row.path)?.allowed) continue;
    const id = sectionId(row.path, row.position);
    const section = sections.get(id);
    if (!section?.allowed) continue;
    if (row.sensitivity === "restricted" && section.cause.type !== "allow-rule") continue;
    hits.push({ path: row.path, title: row.title, section: id, heading: row.heading, text: row.body, sensitivity: row.sensitivity, page: row.page, supersededBy: row.supersededBy });
    if (hits.length >= limit) break;
  }
  return hits;
}
