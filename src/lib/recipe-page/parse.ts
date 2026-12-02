import { z } from "zod";

// Reads a recipe page's schema.org Recipe data (JSON-LD), which nearly every
// recipe site publishes for search engines (SPEC §6). Values are trimmed and
// clipped to what the Review step accepts, so every card can be saved as is.

export const pageRecipeSchema = z.object({
  title: z.string(),
  imageUrl: z.string().nullable(),
  readyInMinutes: z.number().nullable(),
  servings: z.number().nullable(),
  ingredients: z.array(z.string()),
  categories: z.array(z.string()),
  siteName: z.string().nullable(),
  /** The page's `<link rel="canonical">`, if it's an https URL. */
  canonicalUrl: z.string().nullable(),
});
export type PageRecipe = z.infer<typeof pageRecipeSchema>;

// The Review step's limits (pickSchema in services/suggest.ts and
// recipeDetailFields in services/planner.ts).
const MAX_TITLE = 200;
const MAX_IMAGE_URL = 2000;
const MAX_INGREDIENTS_TEXT = 5000;
const MAX_LINE = 300;
const MAX_MINUTES = 1440;
const MAX_SERVINGS = 100;

type Json = null | boolean | number | string | Json[] | { [k: string]: Json };
type Node = { [k: string]: Json };

const isNode = (v: Json | undefined): v is Node => typeof v === "object" && v !== null && !Array.isArray(v);
const asArray = (v: Json | undefined): Json[] => (v === undefined || v === null ? [] : Array.isArray(v) ? v : [v]);

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", "#39": "'" };

/** Plain text: HTML entities decoded, tags dropped, whitespace collapsed. */
function text(v: Json | undefined): string {
  if (typeof v !== "string" && typeof v !== "number") return "";
  return String(v)
    .replace(/<[^>]*>/g, " ")
    .replace(/&(#x[0-9a-f]+|#\d+|[a-z]+|#39);/gi, (m, e: string) => {
      if (ENTITIES[e.toLowerCase()]) return ENTITIES[e.toLowerCase()];
      const code = e[0] === "#" ? (e[1].toLowerCase() === "x" ? parseInt(e.slice(2), 16) : Number(e.slice(1))) : NaN;
      return Number.isFinite(code) && code > 0 && code < 0x110000 ? String.fromCodePoint(code) : m;
    })
    .replace(/\s+/g, " ")
    .trim();
}

/** Minutes in an ISO-8601 duration ("PT1H30M", "P0DT0H45M"), or null. */
export function parseDuration(v: Json | undefined): number | null {
  if (typeof v !== "string") return null;
  const m = v.trim().match(/^P(?:(\d+(?:\.\d+)?)D)?(?:T(?:(\d+(?:\.\d+)?)H)?(?:(\d+(?:\.\d+)?)M)?(?:(\d+(?:\.\d+)?)S)?)?$/i);
  if (!m || m.slice(1).every((x) => x === undefined)) return null;
  const [d, h, min, s] = m.slice(1).map((x) => Number(x ?? 0));
  const total = Math.round(d * 1440 + h * 60 + min + s / 60);
  return total > 0 ? total : null;
}

function imageUrl(v: Json | undefined): string | null {
  for (const item of asArray(v)) {
    const url = typeof item === "string" ? item : isNode(item) ? item.url ?? item.contentUrl : null;
    if (typeof url !== "string") continue;
    try {
      const u = new URL(url.trim());
      if (u.protocol === "https:" && u.href.length <= MAX_IMAGE_URL) return u.href;
    } catch {
      // try the next one
    }
  }
  return null;
}

/** The first whole number in `recipeYield` ("4", "4 servings", ["4", "4 servings"]). */
function servings(v: Json | undefined): number | null {
  for (const item of asArray(v)) {
    const m = text(item).match(/\d+/);
    if (m) {
      const n = Number(m[0]);
      if (n >= 1 && n <= MAX_SERVINGS) return n;
    }
  }
  return null;
}

/** Ingredient lines that fit the Review textarea together; trailing lines are dropped. */
function ingredients(v: Json | undefined): string[] {
  const lines: string[] = [];
  let length = 0;
  for (const item of asArray(v)) {
    const line = text(item).slice(0, MAX_LINE);
    if (!line) continue;
    if (length + line.length + 1 > MAX_INGREDIENTS_TEXT) break;
    lines.push(line);
    length += line.length + 1;
  }
  return lines;
}

const isRecipe = (n: Node) => asArray(n["@type"]).some((t) => typeof t === "string" && t.toLowerCase() === "recipe");

/** Every object in the JSON-LD, including `@graph` members and nested arrays. */
function* nodes(v: Json): Generator<Node> {
  if (Array.isArray(v)) for (const x of v) yield* nodes(x);
  else if (isNode(v)) {
    yield v;
    if (v["@graph"] !== undefined) yield* nodes(v["@graph"]);
  }
}

function siteName(all: Node[]): string | null {
  for (const n of all) {
    if (asArray(n["@type"]).some((t) => t === "WebSite" || t === "Organization")) {
      const name = text(n.name);
      if (name) return name.slice(0, 100);
    }
  }
  return null;
}

const LINK = /<link\b[^>]*>/gi;

/** The https URL in the page's `<link rel="canonical">`, or null. */
function canonicalUrl(html: string): string | null {
  for (const [tag] of html.matchAll(LINK)) {
    if (!/\brel\s*=\s*["']?canonical["'\s>]/i.test(tag)) continue;
    const href = tag.match(/\bhref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i);
    const raw = href && text(href[1] ?? href[2] ?? href[3]);
    try {
      const url = raw ? new URL(raw) : null;
      if (url?.protocol === "https:") return url.href;
    } catch {
      // ignore
    }
    return null;
  }
  return null;
}

const SCRIPT = /<script\b[^>]*\btype\s*=\s*["']?application\/ld\+json["']?[^>]*>([\s\S]*?)<\/script\s*>/gi;

/** The page's first schema.org Recipe, or null if it has none. */
export function parseRecipePage(html: string): PageRecipe | null {
  const all: Node[] = [];
  for (const [, body] of html.matchAll(SCRIPT)) {
    try {
      all.push(...nodes(JSON.parse(body.trim())));
    } catch {
      // Malformed blocks are common; skip them.
    }
  }
  const recipe = all.find(isRecipe);
  if (!recipe) return null;
  const title = text(recipe.name).slice(0, MAX_TITLE);
  if (!title) return null;

  const total = parseDuration(recipe.totalTime);
  const prep = parseDuration(recipe.prepTime);
  const cook = parseDuration(recipe.cookTime);
  const minutes = total ?? (prep !== null || cook !== null ? (prep ?? 0) + (cook ?? 0) : null);

  return {
    title,
    imageUrl: imageUrl(recipe.image),
    readyInMinutes: minutes !== null && minutes <= MAX_MINUTES ? minutes : null,
    servings: servings(recipe.recipeYield),
    ingredients: ingredients(recipe.recipeIngredient ?? recipe.ingredients),
    categories: asArray(recipe.recipeCategory).map(text).filter(Boolean),
    siteName: siteName(all),
    canonicalUrl: canonicalUrl(html),
  };
}
