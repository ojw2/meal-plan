import { createHash } from "node:crypto";
import { and, asc, desc, eq, exists, ilike, inArray, isNotNull, isNull, lt, lte, or } from "drizzle-orm";
import { z } from "zod";
import type { Db, DbOrTx } from "@/db";
import { recipeIngredients, recipes, suggestSessions } from "@/db/schema";
import type { SessionUser } from "@/lib/auth/session";
import { ServiceError } from "@/lib/errors";
import { readRecipePages, type WebRecipe } from "@/lib/recipe-page";
import type { PageFetcher } from "@/lib/recipe-page/fetch";
import { normalizeRecipeUrl } from "@/lib/recipe-page/normalize-url";
import { mentionsWord, wrongCategory } from "@/lib/suggest/match";
import {
  collectWithRelaxation,
  MAX_EXTRAS,
  newLadderCursor,
  queryFor,
  relaxationSteps,
  type Loaded,
  type RelaxStep,
} from "@/lib/suggest/relax";
import { getUsage, QuotaExhaustedError, searchRecipes, type CallOptions } from "@/lib/tavily/client";
import { isAllowedHost, isListingPage } from "@/lib/tavily/sites";
import { appendDish, editDinner, markPlanned, recipeDetailFields, type Tx } from "./planner";
import { parsePendingIngredients } from "./ingredients";
import { assertAdult } from "./permissions";

// The suggest flow (SPEC §4.3): library matches first, then recipes found by
// web search on the recipe sites (Tavily), read from each page's schema.org
// data and filtered here with constraint relaxation, then commit. A chosen
// recipe's details are the household's own copy, confirmed and edited by an
// adult before saving (SPEC §9).

const role = z.enum(["main", "side"], { error: "Pick main or side" });

/** Pages read per request, so one tap can't run away (SPEC §6). */
const MAX_PAGE_FETCHES = 16;
const REQUEST_DEADLINE_MS = 12_000;
/** A search's result lists are pinned this long; then it must start again. */
const SESSION_TTL_MS = 60 * 60 * 1000;

export type SearchOptions = CallOptions & { fetcher?: PageFetcher };

// ---------------------------------------------------------------------------
// Search

export type LibraryMatch = {
  recipeId: string;
  title: string;
  imageUrl: string | null;
  readyInMinutes: number | null;
  sourceUrl: string | null;
  isFavorite: boolean;
  /** Extra ingredients this recipe doesn't mention. */
  missingExtras: string[];
};

export type Suggestion = {
  /** The recipe's identity (normalized URL); see `normalizeRecipeUrl`. */
  key: string;
  /** The recipe page, credited on the card as `siteName`. */
  url: string;
  siteName: string | null;
  title: string;
  imageUrl: string | null;
  readyInMinutes: number | null;
  servings: number | null;
  /** Prefill for the confirm step; not stored unless an adult saves it. */
  ingredients: string[];
  /** Over the time budget (found by relaxing it). */
  overBudget: boolean;
  /** Found without requiring the ingredient. */
  similarTo: string | null;
  /** Extra ingredients this recipe doesn't use (found once they were dropped). */
  missingExtras: string[];
  /** Already in the library (not archived): picking it reuses that recipe. */
  libraryRecipeId: string | null;
};

// One entry per relaxation step: 4, or 5 with extra ingredients.
const cursorSchema = z.object({
  sessionId: z.uuid(),
  offsets: z.array(z.number().int().min(0).max(100)).min(4).max(5),
  done: z.array(z.boolean()).min(4).max(5),
  shownKeys: z.array(z.string().max(2100)).max(200),
});
export type SuggestCursor = z.infer<typeof cursorSchema>;

const ingredientName = z.string().trim().min(1, "Enter an ingredient").max(60, "That ingredient is too long");

export const suggestRequestSchema = z.object({
  role,
  /** The main protein, or the side's main ingredient. Always required. */
  ingredient: ingredientName,
  /** Ingredients to cook it with ("lemon", "garlic"). Required at first, dropped if too few match. */
  extras: z
    .array(ingredientName)
    .max(MAX_EXTRAS, `Add at most ${MAX_EXTRAS} extra ingredients`)
    .default([]),
  maxTime: z
    .number({ error: "Pick a time budget" })
    .int("Time must be whole minutes")
    .min(5, "Allow at least 5 minutes")
    .max(600, "Keep it under 10 hours"),
  /** Absent for the first page; echoed back for "Show 3 more". */
  cursor: cursorSchema.nullish(),
});
export type SuggestRequest = z.input<typeof suggestRequestSchema>;

export type SuggestResponse = {
  /** Library matches; only on the first page. */
  library: LibraryMatch[];
  results: Suggestion[];
  cursor: SuggestCursor;
  hasMore: boolean;
  status: "ok" | "quota_exhausted" | "unavailable";
  /** For "unavailable": what went wrong. */
  message?: string;
  /** This month's search credits, as counted by the app. */
  quota: { left: number | null; low: boolean };
};

const escapeLike = (s: string) => s.replace(/[\\%_]/g, (c) => `\\${c}`);

/** Case-insensitive "does this text mention the ingredient". */
const mentions = (texts: string[], ingredient: string) => {
  const needle = ingredient.toLowerCase();
  return texts.some((t) => t.toLowerCase().includes(needle));
};

/**
 * Library recipes of the right role that mention the ingredient (in the
 * title or an ingredient line) and fit the time budget. Recipes with no
 * ready time are included. Those mentioning more of the extras come first,
 * then favorites. They cost no API points.
 */
export async function libraryMatches(
  db: DbOrTx,
  input: { role: "main" | "side"; ingredient: string; extras?: string[]; maxTime: number },
  limit = 5,
): Promise<LibraryMatch[]> {
  const pattern = `%${escapeLike(input.ingredient)}%`;
  const extras = input.extras ?? [];
  const candidates = await db
    .select({
      recipeId: recipes.id,
      title: recipes.title,
      imageUrl: recipes.imageUrl,
      readyInMinutes: recipes.readyInMinutes,
      sourceUrl: recipes.sourceUrl,
      isFavorite: recipes.isFavorite,
    })
    .from(recipes)
    .where(
      and(
        eq(recipes.dishType, input.role),
        isNull(recipes.archivedAt),
        or(isNull(recipes.readyInMinutes), lte(recipes.readyInMinutes, input.maxTime)),
        or(
          ilike(recipes.title, pattern),
          exists(
            db
              .select({ one: recipeIngredients.id })
              .from(recipeIngredients)
              .where(
                and(
                  eq(recipeIngredients.recipeId, recipes.id),
                  or(ilike(recipeIngredients.rawText, pattern), ilike(recipeIngredients.name, pattern)),
                ),
              ),
          ),
        ),
      ),
    )
    .orderBy(desc(recipes.isFavorite), asc(recipes.title))
    // Without extras the order above is final; with them, rank a wider pool.
    .limit(extras.length ? 50 : limit);
  if (!extras.length) return candidates.map((c) => ({ ...c, missingExtras: [] }));

  const lines = candidates.length
    ? await db
        .select({
          recipeId: recipeIngredients.recipeId,
          rawText: recipeIngredients.rawText,
          name: recipeIngredients.name,
        })
        .from(recipeIngredients)
        .where(
          inArray(
            recipeIngredients.recipeId,
            candidates.map((c) => c.recipeId),
          ),
        )
    : [];
  return candidates
    .map((c) => {
      const own = lines.filter((l) => l.recipeId === c.recipeId);
      const texts = [c.title, ...own.flatMap((l) => [l.rawText, l.name ?? ""])];
      return { ...c, missingExtras: extras.filter((e) => !mentions(texts, e)) };
    })
    // Stable sort: keeps favorites-then-title within each group.
    .sort((a, b) => a.missingExtras.length - b.missingExtras.length)
    .slice(0, limit);
}

/** What the search needs to stay the same between pages. */
const inputsHash = (i: { role: string; ingredient: string; extras: string[]; maxTime: number }) =>
  createHash("sha256")
    .update(JSON.stringify([i.role, i.ingredient.toLowerCase(), i.extras.map((e) => e.toLowerCase()), i.maxTime]))
    .digest("hex");

/**
 * The two searches: with the extras (q1), and without (q2). Mains say
 * "dinner": "main dish" mostly finds sites' main-dish category pages.
 */
function queryText(q: "q1" | "q2", i: { role: "main" | "side"; ingredient: string; extras: string[] }) {
  const words = q === "q1" ? [i.ingredient, ...i.extras] : [i.ingredient];
  return `${words.join(" ")} ${i.role === "main" ? "dinner" : "side dish"} recipe`;
}

/** Search results worth reading (https, on a recipe site, not a listing page), deduplicated. */
function fetchableUrls(urls: string[]): string[] {
  const seen = new Set<string>();
  return urls.filter((raw) => {
    try {
      const url = new URL(raw);
      if (url.protocol !== "https:" || !isAllowedHost(url.hostname) || isListingPage(url) || seen.has(url.href)) {
        return false;
      }
      seen.add(url.href);
      return true;
    } catch {
      return false;
    }
  });
}

/** The same recipe at another URL on its site (a print or comment-page copy) has the same title. */
const titleKey = (r: WebRecipe) =>
  `title:${new URL(r.url).hostname.replace(/^www\./, "")}:${r.title.toLowerCase().replace(/\s+/g, " ")}`;

/** The pinned session for "Show 3 more", or a new one for a first page. */
async function openSession(db: DbOrTx, hash: string, sessionId: string | undefined, now: Date) {
  if (sessionId) {
    const [row] = await db.select().from(suggestSessions).where(eq(suggestSessions.id, sessionId));
    if (row && row.inputsHash !== hash) throw new ServiceError("The search changed. Start it again.");
    if (!row || now.getTime() - row.createdAt.getTime() > SESSION_TTL_MS) {
      throw new ServiceError("The search expired. Start it again.");
    }
    return row;
  }
  await db.delete(suggestSessions).where(lt(suggestSessions.createdAt, new Date(now.getTime() - SESSION_TTL_MS)));
  const [row] = await db.insert(suggestSessions).values({ inputsHash: hash, lists: {}, createdAt: now }).returning();
  return row;
}

/** Normalized URLs of active library recipes, by recipe id (SPEC §3 `sourceKey`). */
async function libraryKeys(db: DbOrTx): Promise<Map<string, string>> {
  const rows = await db
    .select({ id: recipes.id, sourceKey: recipes.sourceKey, sourceUrl: recipes.sourceUrl })
    .from(recipes)
    .where(and(isNull(recipes.archivedAt), or(isNotNull(recipes.sourceKey), isNotNull(recipes.sourceUrl))));
  const byKey = new Map<string, string>();
  for (const r of rows) {
    const key = r.sourceKey ?? normalizeRecipeUrl(r.sourceUrl);
    if (key && !byKey.has(key)) byKey.set(key, r.id);
  }
  return byKey;
}

/**
 * One row of suggestions: library matches (first page only), then up to 3
 * recipes from the recipe sites, relaxing constraints as needed. Never throws
 * for search trouble; it reports it in `status` so library matches still show.
 */
export async function suggestDishes(
  db: Db,
  actor: SessionUser,
  request: SuggestRequest,
  opts: SearchOptions = {},
): Promise<SuggestResponse> {
  // Searching spends the household's search credits, so it's adults-only too.
  assertAdult(actor);
  const parsed = suggestRequestSchema.parse(request);
  // Repeats of the main ingredient or of each other add nothing.
  const seen = new Set([parsed.ingredient.toLowerCase()]);
  const extras = parsed.extras.filter((e) => !seen.has(e.toLowerCase()) && seen.add(e.toLowerCase()));
  const input = { ...parsed, extras };
  const now = opts.now ?? new Date();
  const steps = relaxationSteps(input.maxTime, extras.length > 0);
  if (input.cursor && input.cursor.offsets.length !== steps.length) {
    throw new ServiceError("The search changed. Start it again.");
  }
  const session = await openSession(db, inputsHash(input), input.cursor?.sessionId, now);
  const firstPage = !input.cursor;
  const library = firstPage ? await libraryMatches(db, input) : [];
  const inLibrary = await libraryKeys(db);

  // Library matches shouldn't show up again as search results.
  const libraryShown = [...inLibrary].flatMap(([key, id]) => (library.some((l) => l.recipeId === id) ? [key] : []));
  const exclude = new Set([...(input.cursor?.shownKeys ?? []), ...libraryShown]);
  const ladder = input.cursor ?? newLadderCursor(steps.length);
  const lists = { ...session.lists };
  const budget = { fetchesLeft: MAX_PAGE_FETCHES, signal: AbortSignal.timeout(REQUEST_DEADLINE_MS) };
  // Pages read during this request, failures included: later steps re-scan
  // the same list without re-fetching a page that just failed.
  const read = new Map<string, Loaded<WebRecipe>>();

  const accepts = (step: RelaxStep, r: WebRecipe) => {
    if (wrongCategory(r.categories, input.role)) return false;
    // A recipe that doesn't say how long it takes can't be held to the budget.
    if (r.readyInMinutes === null || r.readyInMinutes > step.maxReadyTime) return false;
    if (step.by === "query") return true;
    const needed = [input.ingredient, ...(step.withExtras ? extras : [])];
    return needed.every((term) => mentionsWord(r.ingredients, term));
  };

  const collected = await collectWithRelaxation<WebRecipe>({
    steps,
    cursor: ladder,
    exclude,
    accepts,
    list: async (step) => {
      const q = queryFor(step);
      if (!lists[q]) {
        const hits = await searchRecipes(db, queryText(q, input), { ...opts, now });
        lists[q] = fetchableUrls(hits.map((h) => h.url));
        await db.update(suggestSessions).set({ lists }).where(eq(suggestSessions.id, session.id));
      }
      return lists[q];
    },
    load: async (urls) => {
      const pages = await readRecipePages(
        db,
        urls.filter((u) => !read.has(u)),
        { budget, fetcher: opts.fetcher, now },
      );
      for (const [url, p] of pages) {
        if (p.outcome !== "aborted") {
          read.set(url, p.outcome === "ok" ? { ...p, key: p.recipe.key, aliases: [titleKey(p.recipe)] } : p);
        }
      }
      return new Map(urls.map((u) => [u, read.get(u) ?? { outcome: "aborted" }]));
    },
  });
  const { found, error } = collected;

  // Every page failed (rather than not matching): the sites are down, not
  // empty. Keep the old position so Retry reads them again.
  const sitesDown = !error && found.length === 0 && collected.scanned > 0 && collected.failed === collected.scanned;
  const cursor = sitesDown ? ladder : collected.cursor;

  const results: Suggestion[] = found.map(({ recipe: r, step }) => {
    const texts = [r.title, ...r.ingredients];
    return {
      key: r.key,
      url: r.url,
      siteName: r.siteName,
      title: r.title,
      imageUrl: r.imageUrl,
      readyInMinutes: r.readyInMinutes,
      servings: r.servings,
      ingredients: r.ingredients,
      overBudget: r.readyInMinutes !== null && r.readyInMinutes > input.maxTime,
      similarTo: step.by === "query" ? input.ingredient : null,
      missingExtras: step.withExtras ? [] : extras.filter((e) => !mentionsWord(texts, e)),
      libraryRecipeId: inLibrary.get(r.key) ?? null,
    };
  });

  const usage = await getUsage(db, now);
  const status =
    error instanceof QuotaExhaustedError ? "quota_exhausted" : error || sitesDown ? "unavailable" : "ok";
  return {
    library,
    results,
    cursor: { sessionId: session.id, ...cursor, shownKeys: [...exclude].slice(-200) },
    hasMore: status === "ok" && (collected.budgetHit || cursor.done.some((d) => !d)),
    status,
    message:
      status !== "unavailable"
        ? undefined
        : sitesDown
          ? "The recipe sites aren't responding."
          : error instanceof Error
            ? error.message
            : undefined,
    quota: { left: usage.left, low: usage.low },
  };
}

// ---------------------------------------------------------------------------
// Commit

const servings = z
  .string()
  .trim()
  .transform((v) => (v === "" ? null : Number(v)))
  .pipe(
    z
      .number({ error: "Servings must be a number" })
      .int("Servings must be a whole number")
      .min(1, "At least 1 serving")
      .max(100, "At most 100 servings")
      .nullable(),
  );

const pickSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("library"), recipeId: z.uuid(), role }),
  z.object({
    kind: z.literal("web"),
    role,
    /** The recipe page the search found; the server derives its identity from it. */
    url: z.url({ protocol: /^https$/ }).max(2000),
    title: z.string().trim().min(1).max(200),
    imageUrl: z.url({ protocol: /^https$/ }).max(2000).nullable(),
    // The household's own copy, as confirmed in the confirm step.
    ...recipeDetailFields,
    servings,
  }),
]);

export const picksSchema = z
  .array(pickSchema)
  .min(1, "Pick at least one dish")
  .refine((picks) => ["main", "side"].every((r) => picks.filter((p) => p.role === r).length <= 1), {
    error: "Pick at most one main and one side",
  });
export type Pick = z.input<typeof pickSchema>;

/**
 * Adds the chosen dishes to a night. Web picks are saved to the library
 * first, deduplicated by `sourceKey`. Returns the number of dishes added.
 */
export async function addSuggestedDishes(
  db: Db,
  actor: SessionUser,
  date: string,
  input: Pick[],
  now = new Date(),
): Promise<number> {
  assertAdult(actor);
  const picks = picksSchema.parse(input);
  const recipeIds: string[] = [];
  await editDinner(db, actor, date, now, async (tx, dinner) => {
    for (const pick of picks) {
      const recipeId = pick.kind === "library" ? await libraryRecipe(tx, pick.recipeId) : await saveWebCopy(tx, pick);
      await appendDish(tx, dinner, { recipeId, role: pick.role });
      recipeIds.push(recipeId);
    }
    await markPlanned(tx, dinner);
  });
  await parsePendingIngredients(db, { recipeIds, now });
  return picks.length;
}

async function libraryRecipe(tx: Tx, recipeId: string): Promise<string> {
  const [row] = await tx
    .select({ id: recipes.id })
    .from(recipes)
    .where(and(eq(recipes.id, recipeId), isNull(recipes.archivedAt)));
  if (!row) throw new ServiceError("That recipe is no longer in the library.", "not_found");
  return row.id;
}

type WebPick = Extract<z.output<typeof pickSchema>, { kind: "web" }>;

/**
 * Saves a web pick to the library. If the same page is already there, the
 * existing recipe wins; if it was archived, it comes back with the newly
 * confirmed copy. Recipes saved before `sourceKey` existed are matched by
 * their link and given the key.
 */
async function saveWebCopy(tx: Tx, pick: WebPick): Promise<string> {
  const url = new URL(pick.url);
  const key = normalizeRecipeUrl(pick.url);
  if (!key || !isAllowedHost(url.hostname)) throw new ServiceError("That recipe isn't from one of the recipe sites.");
  const details = {
    title: pick.title,
    imageUrl: pick.imageUrl,
    readyInMinutes: pick.readyInMinutes,
    servings: pick.servings,
    sourceUrl: pick.sourceUrl,
  };

  let existing = (
    await tx
      .select({ id: recipes.id, archivedAt: recipes.archivedAt })
      .from(recipes)
      .where(eq(recipes.sourceKey, key))
  )[0];
  if (!existing) {
    const legacy = await tx
      .select({ id: recipes.id, archivedAt: recipes.archivedAt, sourceUrl: recipes.sourceUrl })
      .from(recipes)
      .where(and(isNull(recipes.sourceKey), isNotNull(recipes.sourceUrl)))
      .orderBy(asc(recipes.createdAt), asc(recipes.id));
    const match = legacy.find((r) => normalizeRecipeUrl(r.sourceUrl) === key);
    if (match) {
      await tx.update(recipes).set({ sourceKey: key }).where(eq(recipes.id, match.id));
      existing = match;
    }
  }
  if (!existing) {
    const [inserted] = await tx
      .insert(recipes)
      .values({ source: "web", sourceKey: key, dishType: pick.role, ...details })
      .onConflictDoNothing({ target: recipes.sourceKey })
      .returning({ id: recipes.id });
    if (inserted) {
      await insertIngredients(tx, inserted.id, pick.ingredients);
      return inserted.id;
    }
    // Saved by someone else a moment ago.
    [existing] = await tx
      .select({ id: recipes.id, archivedAt: recipes.archivedAt })
      .from(recipes)
      .where(eq(recipes.sourceKey, key));
  }

  if (existing.archivedAt) {
    await tx.update(recipes).set({ ...details, archivedAt: null }).where(eq(recipes.id, existing.id));
    await tx.delete(recipeIngredients).where(eq(recipeIngredients.recipeId, existing.id));
    await insertIngredients(tx, existing.id, pick.ingredients);
  }
  return existing.id;
}

async function insertIngredients(tx: Tx, recipeId: string, lines: string[]) {
  // Stored raw; parsed after the commit (see ./ingredients.ts).
  if (!lines.length) return;
  await tx.insert(recipeIngredients).values(lines.map((rawText, position) => ({ recipeId, rawText, position })));
}
