// The recipe sites search is limited to (SPEC §6). Search only returns
// pages on these sites, and the page reader refuses any other host.

// Picked from live checks (SPEC decision 62): Tavily covers each one, and
// their pages serve schema.org recipe data with times. Sites Tavily returns
// nothing for, or that block page fetches, only crowd out real results.
export const DEFAULT_RECIPE_SITES = [
  "bbcgoodfood.com",
  "budgetbytes.com",
  "recipetineats.com",
  "skinnytaste.com",
  "pinchofyum.com",
  "themediterraneandish.com",
  "cafedelites.com",
  "delish.com",
  "loveandlemons.com",
];

/** Where the fixture corpus lives (src/lib/fixtures/recipes.json). */
export const FIXTURE_SITE = "example.com";

const normalizeHost = (host: string) => host.trim().toLowerCase().replace(/\.$/, "").replace(/^www\./, "");

/** `RECIPE_SITES` (comma-separated hosts) or the defaults; plus the fixture host unless live. */
export function recipeSites(): string[] {
  const configured = (process.env.RECIPE_SITES ?? "")
    .split(",")
    .map(normalizeHost)
    .filter(Boolean);
  const sites = configured.length ? configured : DEFAULT_RECIPE_SITES;
  return process.env.TAVILY_LIVE === "1" ? sites : [...sites, FIXTURE_SITE];
}

const LISTING = /\/(category|categories|collection|collections|gallery|slideshow|ingredient|tag|tags|page|feed|search)(\/|$)/i;

/** True for index pages (categories, collections, galleries, paging) that never hold one recipe. */
export function isListingPage(url: URL): boolean {
  return LISTING.test(url.pathname);
}

/** True when `host` is one of `sites` or a subdomain of one. */
export function isAllowedHost(host: string, sites = recipeSites()): boolean {
  const h = normalizeHost(host);
  return sites.some((site) => h === site || h.endsWith(`.${site}`));
}
