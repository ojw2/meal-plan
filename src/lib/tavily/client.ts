import "server-only";
import { eq, sql } from "drizzle-orm";
import { z } from "zod";
import type { DbOrTx } from "@/db";
import { searchUsage } from "@/db/schema";
import { cached, cacheKey } from "@/lib/search-cache";
import { recipeSites } from "./sites";
import { defaultTransport, type Transport } from "./transport";

// Every Tavily call goes through here (SPEC §6): results are limited to the
// recipe sites, cached for an hour as an ordered URL list, credits are
// counted per month, and failures become one of two errors the suggest
// flow knows how to show.

/** Tavily refused: the plan's credits are used up (HTTP 432/433). */
export class QuotaExhaustedError extends Error {
  constructor() {
    super("Recipe search's monthly credits are used up.");
    this.name = "QuotaExhaustedError";
  }
}

/** Timeout, network failure, a bad key or an unexpected response. Worth a retry. */
export class SearchUnavailableError extends Error {
  constructor(message = "Recipe search isn't responding.") {
    super(message);
    this.name = "SearchUnavailableError";
  }
}

/** Results per query: Tavily's maximum, and 1 credit either way. */
export const MAX_RESULTS = 20;

export type CallOptions = { transport?: Transport; now?: Date };

const responseSchema = z.looseObject({
  results: z
    .array(z.looseObject({ url: z.string(), title: z.string().nullish() }))
    .nullish()
    .transform((r) => r ?? []),
  usage: z.looseObject({ credits: z.number().nullish() }).nullish(),
});

const hitsSchema = z.array(z.object({ url: z.string(), title: z.string() }));
export type SearchHit = z.infer<typeof hitsSchema>[number];

// ---------------------------------------------------------------------------
// Credits

/** Tavily's free plan. Override with TAVILY_MONTHLY_CREDITS. */
const DEFAULT_MONTHLY_CREDITS = 1000;
/** Below this share of the month's credits left, the suggest flow warns. */
const LOW_SHARE = 0.1;

const monthOf = (now: Date) => now.toISOString().slice(0, 7);

export function monthlyCredits(): number {
  const n = Number(process.env.TAVILY_MONTHLY_CREDITS);
  return Number.isInteger(n) && n > 0 ? n : DEFAULT_MONTHLY_CREDITS;
}

/**
 * This month's credits as counted by the app (uncached searches only). Tavily's
 * dashboard has the real balance; this is a guide, and Tavily's own 432 is
 * the hard stop.
 */
export type Usage = { month: string; used: number; limit: number; left: number; low: boolean };

export async function getUsage(db: DbOrTx, now = new Date()): Promise<Usage> {
  const month = monthOf(now);
  const [row] = await db.select().from(searchUsage).where(eq(searchUsage.month, month));
  const used = row?.credits ?? 0;
  const limit = monthlyCredits();
  const left = Math.max(0, limit - used);
  return { month, used, limit, left, low: left < limit * LOW_SHARE };
}

async function addCredits(db: DbOrTx, now: Date, credits: number) {
  await db
    .insert(searchUsage)
    .values({ month: monthOf(now), credits })
    .onConflictDoUpdate({ target: searchUsage.month, set: { credits: sql`${searchUsage.credits} + ${credits}` } });
}

// ---------------------------------------------------------------------------
// Search

// Identical searches in flight share one request (e.g. a double tap).
const inFlight = new Map<string, Promise<SearchHit[]>>();

/**
 * The ordered recipe-site results for `query`, at most MAX_RESULTS. Throws
 * QuotaExhaustedError or SearchUnavailableError.
 */
export async function searchRecipes(
  db: DbOrTx,
  query: string,
  { transport = defaultTransport(), now = new Date() }: CallOptions = {},
): Promise<SearchHit[]> {
  const sites = recipeSites();
  const key = cacheKey("tavily/search", { query, sites: sites.join(","), max: String(MAX_RESULTS) });
  const pending = inFlight.get(key);
  if (pending) return pending;
  const p = cached(db, key, hitsSchema, () => request(db, query, sites, transport, now), now).finally(() =>
    inFlight.delete(key),
  );
  inFlight.set(key, p);
  return p;
}

async function request(
  db: DbOrTx,
  query: string,
  sites: string[],
  transport: Transport,
  now: Date,
): Promise<SearchHit[]> {
  let res;
  try {
    res = await transport({
      query,
      max_results: MAX_RESULTS,
      search_depth: "basic",
      include_domains: sites,
      include_usage: true,
    });
  } catch (e) {
    console.error("Tavily search failed:", e instanceof Error ? e.message : e);
    throw new SearchUnavailableError();
  }
  if (res.status === 432 || res.status === 433) throw new QuotaExhaustedError();
  if (res.status === 429) {
    const wait = Number(res.headers.get("retry-after"));
    throw new SearchUnavailableError(
      Number.isFinite(wait) && wait > 0
        ? `Recipe search is busy. Try again in ${wait < 90 ? `${Math.ceil(wait)} seconds` : `${Math.ceil(wait / 60)} minutes`}.`
        : "Recipe search is busy. Try again in a minute.",
    );
  }
  if (res.status === 401) {
    console.error("Tavily rejected the API key (HTTP 401)");
    throw new SearchUnavailableError("Recipe search isn't set up: the API key was refused.");
  }
  if (res.status !== 200) {
    console.error(`Tavily search returned HTTP ${res.status}`);
    throw new SearchUnavailableError();
  }
  const parsed = responseSchema.safeParse(res.body);
  if (!parsed.success) {
    console.error("Unexpected Tavily response:", parsed.error.issues[0]);
    throw new SearchUnavailableError("Recipe search sent an unexpected response.");
  }
  await addCredits(db, now, parsed.data.usage?.credits ?? 1);
  return parsed.data.results.map((r) => ({ url: r.url, title: r.title ?? "" }));
}
