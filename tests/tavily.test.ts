import { beforeEach, describe, expect, it, vi } from "vitest";
import { searchCache, searchUsage } from "@/db/schema";
import { CACHE_TTL_MS } from "@/lib/search-cache";
import {
  getUsage,
  MAX_RESULTS,
  QuotaExhaustedError,
  SearchUnavailableError,
  searchRecipes,
} from "@/lib/tavily/client";
import { DEFAULT_RECIPE_SITES, FIXTURE_SITE } from "@/lib/tavily/sites";
import type { TavilyRequest, TavilyResponse, Transport } from "@/lib/tavily/transport";
import { db, resetDb } from "./helpers/db";

const NOW = new Date("2026-10-12T16:00:00Z");
const later = (ms: number) => new Date(NOW.getTime() + ms);

const body = {
  query: "chicken main dish recipe",
  results: [
    { url: "https://www.seriouseats.com/lemon-chicken", title: "Lemon Chicken", content: "…", score: 0.9 },
    { url: "https://www.budgetbytes.com/chicken-fajitas/", title: "Fajitas", content: "…", score: 0.8 },
  ],
  usage: { credits: 1 },
};

const ok = (b: unknown = body): TavilyResponse => ({ status: 200, headers: new Headers(), body: b });

function fakeTransport(...responses: (TavilyResponse | Error)[]) {
  const calls: TavilyRequest[] = [];
  const transport: Transport = vi.fn(async (req) => {
    calls.push(req);
    const next = responses.shift() ?? ok();
    if (next instanceof Error) throw next;
    return next;
  });
  return { transport, calls };
}

beforeEach(resetDb);

describe("searchRecipes", () => {
  it("searches the recipe sites only, for the most results a basic search allows", async () => {
    const { transport, calls } = fakeTransport(ok());
    const hits = await searchRecipes(db(), "chicken main dish recipe", { transport, now: NOW });
    expect(hits).toEqual([
      { url: "https://www.seriouseats.com/lemon-chicken", title: "Lemon Chicken" },
      { url: "https://www.budgetbytes.com/chicken-fajitas/", title: "Fajitas" },
    ]);
    expect(calls[0]).toEqual({
      query: "chicken main dish recipe",
      max_results: MAX_RESULTS,
      search_depth: "basic",
      include_domains: [...DEFAULT_RECIPE_SITES, FIXTURE_SITE],
      include_usage: true,
    });
  });

  it("serves repeats from the cache for an hour, keeping only URLs and titles", async () => {
    const { transport } = fakeTransport(ok(), ok());
    await searchRecipes(db(), "q", { transport, now: NOW });
    await searchRecipes(db(), "q", { transport, now: later(CACHE_TTL_MS - 1000) });
    expect(transport).toHaveBeenCalledTimes(1);
    const [row] = await db().select().from(searchCache);
    expect(JSON.stringify(row.response)).not.toContain("content");

    await searchRecipes(db(), "q", { transport, now: later(CACHE_TTL_MS + 1000) });
    expect(transport).toHaveBeenCalledTimes(2);
  });

  it("shares one request between identical searches in flight", async () => {
    const { transport } = fakeTransport(ok());
    await Promise.all([1, 2, 3].map(() => searchRecipes(db(), "same", { transport, now: NOW })));
    expect(transport).toHaveBeenCalledTimes(1);
  });

  it("counts credits per UTC month for uncached searches", async () => {
    const { transport } = fakeTransport(ok(), ok({ ...body, usage: { credits: 2 } }), ok({ results: [] }));
    await searchRecipes(db(), "a", { transport, now: NOW });
    await searchRecipes(db(), "a", { transport, now: NOW }); // cached: free
    await searchRecipes(db(), "b", { transport, now: NOW });
    // No usage reported: assume one credit.
    await searchRecipes(db(), "c", { transport, now: new Date("2026-11-01T00:30:00Z") });
    expect(await getUsage(db(), NOW)).toMatchObject({ month: "2026-10", used: 3, limit: 1000, left: 997, low: false });
    expect((await getUsage(db(), new Date("2026-11-02T00:00:00Z"))).used).toBe(1);
  });

  it("flags low credits under a tenth of the month's allowance", async () => {
    await db().insert(searchUsage).values({ month: "2026-10", credits: 901 });
    expect(await getUsage(db(), NOW)).toMatchObject({ left: 99, low: true });
    vi.stubEnv("TAVILY_MONTHLY_CREDITS", "4000");
    try {
      expect(await getUsage(db(), NOW)).toMatchObject({ limit: 4000, low: false });
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("treats 432 and 433 as used-up credits", async () => {
    for (const status of [432, 433]) {
      const { transport } = fakeTransport({ status, headers: new Headers(), body: {} });
      await expect(searchRecipes(db(), `q${status}`, { transport, now: NOW })).rejects.toThrow(QuotaExhaustedError);
    }
  });

  it("turns rate limits, bad keys, timeouts, errors and bad bodies into retryable errors, uncached", async () => {
    const { transport } = fakeTransport(
      { status: 429, headers: new Headers({ "retry-after": "30" }), body: {} },
      { status: 401, headers: new Headers(), body: {} },
      new DOMException("timed out", "TimeoutError"),
      { status: 500, headers: new Headers(), body: "oops" },
      ok({ results: "nope" }),
    );
    const search = (q: string) => searchRecipes(db(), q, { transport, now: NOW });
    await expect(search("1")).rejects.toThrow("Recipe search is busy. Try again in 30 seconds.");
    await expect(search("2")).rejects.toThrow("the API key was refused");
    await expect(search("3")).rejects.toThrow(SearchUnavailableError);
    await expect(search("4")).rejects.toThrow(SearchUnavailableError);
    await expect(search("5")).rejects.toThrow("unexpected response");
    expect(await db().select().from(searchCache)).toHaveLength(0);
    expect((await getUsage(db(), NOW)).used).toBe(0);
  });

  it("treats a missing results list as no results", async () => {
    const { transport } = fakeTransport(ok({ query: "x" }));
    expect(await searchRecipes(db(), "x", { transport, now: NOW })).toEqual([]);
  });
});
