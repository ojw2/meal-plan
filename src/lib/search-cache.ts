import "server-only";
import { createHash } from "node:crypto";
import { and, eq, gte, lt } from "drizzle-orm";
import type { z } from "zod";
import type { DbOrTx } from "@/db";
import { searchCache } from "@/db/schema";

// Search responses are cached by normalized request hash for an hour
// (SPEC §6), so repeating a search costs nothing.

export const CACHE_TTL_MS = 60 * 60 * 1000;

/** Stable cache key: a namespace plus the request's parts in sorted order. */
export function cacheKey(namespace: string, params: Record<string, string>): string {
  const sorted = Object.entries(params).sort(([a], [b]) => a.localeCompare(b));
  return createHash("sha256").update(`${namespace}?${new URLSearchParams(sorted)}`).digest("hex");
}

/**
 * The cached value for `key`, validated against `schema`, or `fetch()`'s
 * result, which is then cached. Expired entries are deleted, not just
 * ignored. Errors from `fetch` are never cached.
 */
export async function cached<T>(
  db: DbOrTx,
  key: string,
  schema: z.ZodType<T>,
  fetch: () => Promise<T>,
  now = new Date(),
): Promise<T> {
  const freshAfter = new Date(now.getTime() - CACHE_TTL_MS);
  await db.delete(searchCache).where(lt(searchCache.fetchedAt, freshAfter));
  const [hit] = await db
    .select({ response: searchCache.response })
    .from(searchCache)
    .where(and(eq(searchCache.queryHash, key), gte(searchCache.fetchedAt, freshAfter)));
  if (hit) {
    const parsed = schema.safeParse(hit.response);
    if (parsed.success) return parsed.data;
  }

  const value = await fetch();
  await db
    .insert(searchCache)
    .values({ queryHash: key, response: value as object, fetchedAt: now })
    .onConflictDoUpdate({ target: searchCache.queryHash, set: { response: value as object, fetchedAt: now } });
  return value;
}
