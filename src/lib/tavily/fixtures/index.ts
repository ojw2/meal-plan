import corpus from "@/lib/fixtures/recipes.json";
import type { TavilyResponse, Transport } from "../transport";

/**
 * Stand-in for Tavily search (used unless TAVILY_LIVE=1). It ranks the
 * fixture corpus by how many query words each recipe's title and
 * ingredients mention, roughly like a web search would, and doesn't filter
 * by dish type or time: the suggest flow does that from the recipe pages
 * (see src/lib/recipe-page/fixtures.ts).
 *
 * Magic words exercise the failure paths in dev and e2e:
 * "quota-exhausted" answers 432 (plan limit), "search-busy" answers 429,
 * "search-down" times out, and "sites-down" returns pages that fail to load.
 */

const IGNORED = new Set(["recipe", "recipes", "dinner", "side", "dish", "with", "and"]);

const json = (status: number, body: unknown, headers: Record<string, string> = {}): TavilyResponse => ({
  status,
  headers: new Headers({ "content-type": "application/json", ...headers }),
  body,
});

const timeout = () => new DOMException("The operation was aborted due to timeout", "TimeoutError");

const hostOf = (url: string) => new URL(url).hostname;

export const fixtureTransport: Transport = async ({ query, max_results, include_domains }) => {
  const q = query.toLowerCase();
  if (q.includes("quota-exhausted")) return json(432, { detail: { error: "This request exceeds your plan's set usage limit." } });
  if (q.includes("search-busy")) return json(429, { detail: { error: "Too many requests." } }, { "retry-after": "30" });
  if (q.includes("search-down")) throw timeout();
  if (q.includes("sites-down")) {
    const results = [1, 2, 3].map((n) => ({ url: `https://example.com/recipes/down-${n}`, title: `Down ${n}`, score: 1 }));
    return json(200, { query, results, usage: { credits: 1 } });
  }

  const words = q.split(/\s+/).filter((w) => w && !IGNORED.has(w));
  const scored = corpus.recipes
    .filter((r) => include_domains.some((d) => hostOf(r.sourceUrl) === d || hostOf(r.sourceUrl).endsWith(`.${d}`)))
    .map((r, i) => {
      const text = [r.title, ...r.extendedIngredients.map((x) => x.name)].join(" ").toLowerCase();
      return { r, i, score: words.filter((w) => text.includes(w)).length };
    })
    .filter((s) => s.score > 0)
    .sort((a, b) => b.score - a.score || a.i - b.i)
    .slice(0, max_results);
  const results = scored.map(({ r, score }) => ({
    url: r.sourceUrl,
    title: r.title,
    content: "",
    score: score / Math.max(1, words.length),
  }));
  return json(200, { query, results, response_time: 0.01, usage: { credits: 1 } });
};
