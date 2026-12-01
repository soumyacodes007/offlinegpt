import { sql, type AnyColumn, type SQL } from "drizzle-orm";
import type { Context } from "hono";
import { z } from "zod";
import { fail } from "./http";

/**
 * Keyset paging for admin lists: `?limit=` (default 500, at most 1000) and
 * `?after=` the `next` value of the previous page. A page never loads the
 * whole table, and rows added meanwhile never shift what comes next.
 */
const pageSchema = z.object({ limit: z.coerce.number().int().min(1).max(1000).default(500), after: z.string().min(1).max(1000).optional() });
export type Page = z.infer<typeof pageSchema>;

export function readPage(c: Context): Page {
  const parsed = pageSchema.safeParse(c.req.query());
  if (!parsed.success) fail(400, "invalid_query", "`limit` must be 1 to 1000; `after` must be the `next` value of the previous page.");
  return parsed.data;
}

const newestCursor = z.tuple([z.iso.datetime({ offset: true }), z.string().min(1)]);

/** Rows after the cursor in `createdAt desc, id desc` order. */
export function newestFirstAfter(createdAt: AnyColumn, id: AnyColumn, after: string | undefined): SQL | undefined {
  if (after === undefined) return undefined;
  let value: unknown = null;
  try {
    value = JSON.parse(Buffer.from(after, "base64url").toString("utf8"));
  } catch {
    value = null;
  }
  const cursor = newestCursor.safeParse(value);
  if (!cursor.success) fail(400, "invalid_query", "`after` must be the `next` value of the previous page.");
  return sql`(${createdAt}, ${id}) < (${new Date(cursor.data[0])}, ${cursor.data[1]})`;
}

/** The `next` value for a page in `createdAt desc, id desc` order, or null on the last page. */
export function newestFirstNext(rows: Array<{ createdAt: Date; id: string }>, page: Page): string | null {
  const last = rows.at(-1);
  return rows.length === page.limit && last ? Buffer.from(JSON.stringify([last.createdAt.toISOString(), last.id])).toString("base64url") : null;
}
