import corpus from "@/lib/fixtures/recipes.json";
import type { PageFetcher } from "./fetch";

/**
 * Stand-in for fetching recipe pages (used unless TAVILY_LIVE=1). Each
 * corpus recipe is served as a page with schema.org Recipe JSON-LD, the way
 * recipe sites publish it. Anything else fails like a 404, and the
 * "sites-down" results (`/recipes/down-N`) fail like an outage.
 */

const CATEGORY: Record<string, string> = { "main course": "Main Course", "side dish": "Side Dish" };

function page(r: (typeof corpus.recipes)[number]): string {
  const ld = {
    "@context": "https://schema.org",
    "@graph": [
      { "@type": "WebSite", name: r.sourceName },
      {
        "@type": "Recipe",
        name: r.title,
        image: r.image ? [r.image] : undefined,
        totalTime: `PT${r.readyInMinutes}M`,
        recipeYield: [String(r.servings), `${r.servings} servings`],
        recipeCategory: r.dishTypes.flatMap((t) => CATEGORY[t] ?? []),
        recipeIngredient: r.extendedIngredients.map((i) => i.original),
      },
    ],
  };
  return `<!doctype html><html><head><title>${r.title}</title><script type="application/ld+json">${JSON.stringify(ld)}</script></head><body></body></html>`;
}

const pages = new Map(corpus.recipes.map((r) => [r.sourceUrl, page(r)]));

export const fixturePageFetcher: PageFetcher = async (url) => {
  if (/\/recipes\/down-\d+$/.test(url)) return { kind: "failed", reason: "ETIMEDOUT" };
  const html = pages.get(url);
  return html ? { kind: "ok", url, html } : { kind: "failed", reason: "HTTP 404" };
};
