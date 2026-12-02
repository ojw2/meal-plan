import "server-only";
import { and, gt, inArray, lte } from "drizzle-orm";
import { z } from "zod";
import type { DbOrTx } from "@/db";
import { recipePageCache } from "@/db/schema";
import { isLive } from "@/lib/tavily/transport";
import { livePageFetcher, type PageFetcher } from "./fetch";
import { fixturePageFetcher } from "./fixtures";
import { normalizeRecipeUrl } from "./normalize-url";
import { pageRecipeSchema, parseRecipePage, type PageRecipe } from "./parse";

// Recipe pages read during a search, cached for a day so "Show 3 more" and
// the relaxation steps re-read them for free (SPEC §6). Failed fetches
// aren't stored, so Retry really tries again.

/** A recipe read from a page, with where it ended up after redirects. */
export type WebRecipe = PageRecipe & { url: string; key: string };

export type PageResult =
  | { outcome: "ok"; recipe: WebRecipe }
  | { outcome: "no_recipe" }
  | { outcome: "failed" }
  /** Out of budget before it was fetched. Not cached; try again later. */
  | { outcome: "aborted" };

/** Shared by every page read in one request. */
export type FetchBudget = { fetchesLeft: number; signal: AbortSignal };

const TTL_MS = 24 * 60 * 60 * 1000;

export const defaultPageFetcher = (): PageFetcher => (isLive() ? livePageFetcher : fixturePageFetcher);

const webRecipeSchema = pageRecipeSchema.extend({ url: z.string(), key: z.string() });

const siteOf = (url: URL) => url.hostname.toLowerCase().replace(/\.$/, "").replace(/^www\./, "");

/**
 * The URL that identifies a page: its declared canonical when that's on the
 * same site (it drops tracking parameters and comment-page copies), else
 * where the fetch ended up.
 */
export function identityUrl(fetchedUrl: string, canonical: string | null): string {
  if (!canonical) return fetchedUrl;
  try {
    return siteOf(new URL(canonical)) === siteOf(new URL(fetchedUrl)) ? canonical : fetchedUrl;
  } catch {
    return fetchedUrl;
  }
}

/** Reads `urls` (from cache where possible), fetching uncached ones in parallel. */
export async function readRecipePages(
  db: DbOrTx,
  urls: string[],
  { budget, fetcher = defaultPageFetcher(), now = new Date() }: { budget: FetchBudget; fetcher?: PageFetcher; now?: Date },
): Promise<Map<string, PageResult>> {
  const results = new Map<string, PageResult>();
  if (!urls.length) return results;
  await db.delete(recipePageCache).where(lte(recipePageCache.expiresAt, now));
  const rows = await db
    .select()
    .from(recipePageCache)
    .where(and(inArray(recipePageCache.url, urls), gt(recipePageCache.expiresAt, now)));
  for (const row of rows) {
    if (row.outcome === "no_recipe") results.set(row.url, { outcome: "no_recipe" });
    else {
      const recipe = webRecipeSchema.safeParse(row.recipe);
      if (recipe.success) results.set(row.url, { outcome: "ok", recipe: recipe.data });
    }
  }

  const missing = urls.filter((u) => !results.has(u));
  await Promise.all(
    missing.map(async (url) => {
      if (budget.signal.aborted || budget.fetchesLeft <= 0) return results.set(url, { outcome: "aborted" });
      budget.fetchesLeft--;
      const fetched = await fetcher(url, budget.signal);
      if (fetched.kind === "aborted") return results.set(url, { outcome: "aborted" });
      if (fetched.kind === "failed") {
        console.warn(`Recipe page ${url} failed: ${fetched.reason}`);
        return results.set(url, { outcome: "failed" });
      }
      const recipe = parseRecipePage(fetched.html);
      const pageUrl = recipe ? identityUrl(fetched.url, recipe.canonicalUrl) : fetched.url;
      const key = normalizeRecipeUrl(pageUrl);
      const result: PageResult =
        recipe && key ? { outcome: "ok", recipe: { ...recipe, url: pageUrl, key } } : { outcome: "no_recipe" };
      results.set(url, result);
      const expiresAt = new Date(now.getTime() + TTL_MS);
      const values = { outcome: result.outcome, recipe: result.outcome === "ok" ? result.recipe : null, expiresAt };
      await db
        .insert(recipePageCache)
        .values({ url, ...values })
        .onConflictDoUpdate({ target: recipePageCache.url, set: values });
    }),
  );
  return results;
}
