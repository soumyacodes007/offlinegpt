import { asc, count, desc, eq, inArray } from "drizzle-orm";
import type { Hono } from "hono";
import { accessRules, knowledgeDocuments, knowledgeSections, members, teams } from "@offlinegpt-platform/db";
import { z } from "zod";
import { audit } from "../audit";
import { newId } from "../crypto";
import type { Deps } from "../deps";
import { access, fail, readJson, type AppEnv } from "../http";
import { newestFirstAfter, newestFirstNext, readPage } from "../paging";
import { splitIntoSections } from "../knowledge/chunk";
import { extractUpload, type ExtractedPage } from "../knowledge/extract";
import { OcrTooLargeError } from "../knowledge/ocr";
import { MAX_RESULTS, searchKnowledge, type SearchHit } from "../knowledge/search";
import { clearEmbeddings, embedMissingSections, embedTexts } from "../knowledge/embed";
import type { Member } from "../sessions";

const audienceSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("everyone") }),
  z.object({ type: z.literal("member"), id: z.string().min(1) }),
  z.object({ type: z.literal("team"), id: z.string().min(1) }),
  z.object({ type: z.literal("role"), id: z.enum(["owner", "admin", "member"]) }),
]);

const uploadSchema = z.object({
  path: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9/_.-]{0,254}$/, "Use letters, numbers, `/`, `-`, `_` and `.` for the path."),
  title: z.string().trim().min(1).max(300),
  /** Plain text or Markdown. Give this, or `file` for PDF, Word, Excel, PowerPoint or an email. */
  content: z.string().min(1).max(2_000_000).optional(),
  file: z.object({ format: z.enum(["pdf", "docx", "xlsx", "pptx", "eml", "text"]), base64: z.string().min(1).max(28_000_000) }).optional(),
  audience: z.array(audienceSchema).max(50).default([]),
  /** Paths of documents this one replaces, e.g. the circular it supersedes. */
  supersedes: z.array(z.string().min(1).max(255)).max(50).default([]),
}).refine((body) => (body.content === undefined) !== (body.file === undefined), "Send either `content` or `file`.");
const reindexSchema = z.object({ all: z.boolean().default(false) });
const sensitivitySchema = z.object({ sensitivity: z.enum(["ordinary", "sensitive", "restricted"]) });
const searchSchema = z.object({ query: z.string().trim().min(1).max(500), limit: z.number().int().min(1).max(MAX_RESULTS).default(10) });

/** Admins need to know when meaning-based search is silently degraded; never logs the query or the text. */
function logEmbeddingsFailure(message: string, error: unknown): void {
  console.warn(JSON.stringify({ level: "warn", service: "control", message: `embeddings model unavailable: ${message}`, error: error instanceof Error ? error.message : String(error) }));
}

/** Search as a member and audit any sensitive or restricted text it returns. Shared with the MCP tool. */
export async function searchAsMember(deps: Deps, member: Member, query: string, limit: number): Promise<SearchHit[]> {
  // Meaning-based search when an embeddings model is set up; keyword search alone (logged) if it's unavailable.
  const queryVector = deps.config.embeddings
    ? (await embedTexts(deps, [query]).catch((error: unknown) => {
        logEmbeddingsFailure("search fell back to keywords", error);
        return [];
      }))[0]
    : undefined;
  const hits = await searchKnowledge(deps.db, member, query, deps.now(), limit, queryVector);
  const sensitive = hits.filter((hit) => hit.sensitivity !== "ordinary").map((hit) => hit.section);
  if (sensitive.length) await audit(deps, member.id, "knowledge.sensitive_read", { query, sections: sensitive });
  return hits;
}

export function registerKnowledgeRoutes(app: Hono<AppEnv>, deps: Deps) {
  app.post("/v1/knowledge/documents", access(deps, { permission: "knowledge" }), async (c) => {
    const body = await readJson(c, uploadSchema);
    let pages: ExtractedPage[] = [{ page: null, text: body.content ?? "" }];
    let ocrPages = 0;
    if (body.file) {
      try {
        ({ pages, ocrPages } = await extractUpload(body.file.format, Buffer.from(body.file.base64, "base64"), deps.ocr));
      } catch (error) {
        if (error instanceof OcrTooLargeError) fail(413, "too_many_scanned_pages", error.message);
        fail(400, "unreadable_file", `This ${body.file.format.toUpperCase()} file couldn't be read. Check that it isn't damaged or password-protected.`);
      }
    }
    // A heading carries over to the next page until a new one starts.
    const sections: Array<{ heading: string; body: string; page: number | null }> = [];
    let heading = body.title;
    for (const page of pages) {
      const split = splitIntoSections(heading, page.text);
      sections.push(...split.map((section) => ({ ...section, page: page.page })));
      heading = split.at(-1)?.heading ?? heading;
    }
    if (!sections.length) {
      fail(400, "empty_document", body.file?.format === "pdf" && !deps.ocr
        ? "The document has no text. If it is a scan, turn on OCR (OCR_ENGINE) so scanned pages can be read."
        : "The document has no text.");
    }
    const replaced = body.supersedes.filter((path) => path !== body.path);
    const memberIds = body.audience.flatMap((entry) => (entry.type === "member" ? [entry.id] : []));
    const teamIds = body.audience.flatMap((entry) => (entry.type === "team" ? [entry.id] : []));
    if (memberIds.length && (await deps.db.select({ id: members.id }).from(members).where(inArray(members.id, memberIds))).length !== new Set(memberIds).size) fail(400, "unknown_member", "An audience member doesn't exist.");
    if (teamIds.length && (await deps.db.select({ id: teams.id }).from(teams).where(inArray(teams.id, teamIds))).length !== new Set(teamIds).size) fail(400, "unknown_team", "An audience team doesn't exist.");

    const actor = c.get("member").id;
    const now = deps.now();
    const id = newId("doc");
    await deps.db.transaction(async (tx) => {
      // Uploading the same path replaces the document; its access rules stay.
      await tx.delete(knowledgeDocuments).where(eq(knowledgeDocuments.path, body.path));
      await tx.insert(knowledgeDocuments).values({ id, path: body.path, title: body.title, createdBy: actor, createdAt: now });
      await tx.insert(knowledgeSections).values(sections.map((section, index) => ({ id: newId("sec"), documentId: id, position: index + 1, heading: section.heading, body: section.body, page: section.page })));
      if (replaced.length) await tx.update(knowledgeDocuments).set({ supersededBy: body.path }).where(inArray(knowledgeDocuments.path, replaced));
      if (body.audience.length) {
        await tx.insert(accessRules).values(body.audience.map((entry) => ({
          id: newId("rule"), kind: "knowledge-document", target: body.path, effect: "allow" as const, principalType: entry.type,
          principalRef: entry.type === "everyone" ? null : entry.id, expiresAt: null, reason: `Audience of "${body.title}"`, createdBy: actor, createdAt: now,
        })));
      }
    });
    // The document is searchable by keyword at once; a failed embedding only delays meaning-based search until a re-index.
    const embedded = deps.config.embeddings
      ? await embedMissingSections(deps, id).then(() => true, (error: unknown) => {
          logEmbeddingsFailure(`document ${id} is keyword-only until a re-index`, error);
          return false;
        })
      : null;
    await audit(deps, actor, "knowledge.document.uploaded", { documentId: id, path: body.path, sections: sections.length, ocrPages, supersedes: replaced });
    return c.json({ document: { id, path: body.path, title: body.title, sections: sections.length, ocrPages, embedded } }, 201);
  });

  /** Embed sections that have no vector yet, or every section again with `{ "all": true }` (after changing models). */
  app.post("/v1/knowledge/reindex", access(deps, { permission: "knowledge" }), async (c) => {
    if (!deps.config.embeddings) fail(409, "embeddings_off", "No embeddings model is set up (EMBEDDINGS_URL).");
    const body = await readJson(c, reindexSchema);
    if (body.all) await clearEmbeddings(deps);
    let embedded: number;
    try {
      embedded = await embedMissingSections(deps);
    } catch (error) {
      fail(409, "embeddings_failed", error instanceof Error ? error.message : "The embeddings model failed.");
    }
    await audit(deps, c.get("member").id, "knowledge.reindexed", { all: body.all, sections: embedded });
    return c.json({ embedded });
  });

  app.get("/v1/knowledge/documents", access(deps, { permission: "knowledge" }), async (c) => {
    const page = readPage(c);
    const rows = await deps.db
      .select({ id: knowledgeDocuments.id, path: knowledgeDocuments.path, title: knowledgeDocuments.title, createdAt: knowledgeDocuments.createdAt, sections: count(knowledgeSections.id) })
      .from(knowledgeDocuments)
      .leftJoin(knowledgeSections, eq(knowledgeSections.documentId, knowledgeDocuments.id))
      .where(newestFirstAfter(knowledgeDocuments.createdAt, knowledgeDocuments.id, page.after))
      .groupBy(knowledgeDocuments.id)
      .orderBy(desc(knowledgeDocuments.createdAt), desc(knowledgeDocuments.id))
      .limit(page.limit);
    return c.json({ documents: rows, next: newestFirstNext(rows, page) });
  });

  app.get("/v1/knowledge/documents/:id", access(deps, { permission: "knowledge" }), async (c) => {
    const [document] = await deps.db.select().from(knowledgeDocuments).where(eq(knowledgeDocuments.id, c.req.param("id"))).limit(1);
    if (!document) fail(404, "not_found", "No document with that id.");
    const sections = await deps.db
      .select({ id: knowledgeSections.id, position: knowledgeSections.position, heading: knowledgeSections.heading, body: knowledgeSections.body, sensitivity: knowledgeSections.sensitivity })
      .from(knowledgeSections)
      .where(eq(knowledgeSections.documentId, document.id))
      .orderBy(asc(knowledgeSections.position));
    return c.json({ document, sections: sections.map((section) => ({ ...section, resourceId: `${document.path}#${section.position}` })) });
  });

  app.delete("/v1/knowledge/documents/:id", access(deps, { permission: "knowledge" }), async (c) => {
    const deleted = await deps.db.delete(knowledgeDocuments).where(eq(knowledgeDocuments.id, c.req.param("id"))).returning({ id: knowledgeDocuments.id, path: knowledgeDocuments.path });
    if (!deleted[0]) fail(404, "not_found", "No document with that id.");
    await audit(deps, c.get("member").id, "knowledge.document.deleted", { documentId: deleted[0].id, path: deleted[0].path });
    return c.body(null, 204);
  });

  app.patch("/v1/knowledge/sections/:id", access(deps, { permission: "knowledge" }), async (c) => {
    const body = await readJson(c, sensitivitySchema);
    const updated = await deps.db.update(knowledgeSections).set({ sensitivity: body.sensitivity }).where(eq(knowledgeSections.id, c.req.param("id"))).returning({ id: knowledgeSections.id });
    if (!updated[0]) fail(404, "not_found", "No section with that id.");
    await audit(deps, c.get("member").id, "knowledge.section.labelled", { sectionId: updated[0].id, sensitivity: body.sensitivity });
    return c.json({ id: updated[0].id, sensitivity: body.sensitivity });
  });

  app.post("/v1/knowledge/search", access(deps, "member"), async (c) => {
    const body = await readJson(c, searchSchema);
    return c.json({ results: await searchAsMember(deps, c.get("member"), body.query, body.limit) });
  });
}
