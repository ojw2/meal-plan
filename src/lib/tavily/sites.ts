// The recipe sites search is limited to (SPEC §6). Search only returns
// pages on these sites, and the page reader refuses any other host.

export const DEFAULT_RECIPE_SITES = [
  "seriouseats.com",
  "simplyrecipes.com",
  "bbcgoodfood.com",
  "bonappetit.com",
  "budgetbytes.com",
  "allrecipes.com",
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

/** True when `host` is one of `sites` or a subdomain of one. */
export function isAllowedHost(host: string, sites = recipeSites()): boolean {
  const h = normalizeHost(host);
  return sites.some((site) => h === site || h.endsWith(`.${site}`));
}
