import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";
import { ZodError } from "zod";
import { recipeIngredients, recipes, searchUsage } from "@/db/schema";
import { ForbiddenError, ServiceError } from "@/lib/errors";
import { subscribe, type AppEvent } from "@/lib/events";
import { setCookSchedule } from "@/lib/services/household";
import { getDinner } from "@/lib/services/planner";
import type { FetchOutcome, PageFetcher } from "@/lib/recipe-page/fetch";
import { addSuggestedDishes, suggestDishes, type Pick, type SearchOptions } from "@/lib/services/suggest";
import type { Transport } from "@/lib/tavily/transport";
import { db, resetDb, seedHousehold, seedRecipe, seedUser } from "./helpers/db";

// These run against the fixture corpus (TAVILY_LIVE is unset in tests): the
// Tavily stand-in ranks it like a web search, and each recipe is served as a
// page with schema.org data.
// Monday 2026-10-12, noon in New York; weeks start on Sunday.
const NOW = new Date("2026-10-12T16:00:00Z");
const TUESDAY = "2026-10-13";
const WEDNESDAY = "2026-10-14";
const LAST_WEEK = "2026-10-08";

const search = (
  actor: Awaited<ReturnType<typeof seedUser>>,
  ingredient: string,
  extra: object = {},
  opts: SearchOptions = {},
) => suggestDishes(db(), actor, { role: "main", ingredient, maxTime: 30, ...extra }, { now: NOW, ...opts });

const FAJITAS_URL = "https://example.com/recipes/chicken-fajitas";
const FAJITAS_KEY = "https://example.com/recipes/chicken-fajitas";

const fajitas = (overrides: Partial<Extract<Pick, { kind: "web" }>> = {}): Pick => ({
  kind: "web",
  role: "main",
  url: FAJITAS_URL,
  title: "Chicken Fajitas",
  imageUrl: "https://img.example.com/fajitas.jpg",
  ingredients: "1.5 lb chicken breast\n8 flour tortillas",
  servings: "4",
  readyInMinutes: "25",
  sourceUrl: "https://example.com/recipes/chicken-fajitas",
  ...overrides,
});

beforeEach(async () => {
  await resetDb();
  await seedHousehold("America/New_York");
});

describe("permissions", () => {
  it("kids can't search (it spends quota) or add suggested dishes", async () => {
    const kid = await seedUser({ username: "sam", role: "kid" });
    await expect(search(kid, "chicken")).rejects.toThrow(ForbiddenError);
    await expect(addSuggestedDishes(db(), kid, TUESDAY, [fajitas()], NOW)).rejects.toThrow(ForbiddenError);
  });
});

describe("suggestDishes", () => {
  it("returns 3 mains within the time budget, then 3 different ones on 'show more'", async () => {
    const alex = await seedUser({ username: "alex" });
    const first = await search(alex, "chicken");
    expect(first.status).toBe("ok");
    expect(first.results).toHaveLength(3);
    for (const s of first.results) {
      expect(s.readyInMinutes).toBeLessThanOrEqual(30);
      expect(s).toMatchObject({ overBudget: false, similarTo: null, libraryRecipeId: null });
      expect(s.ingredients.length).toBeGreaterThan(0);
    }
    expect(first.results[0].ingredients).toContain("2 lb bone-in chicken thighs");
    expect(first.hasMore).toBe(true);

    const more = await search(alex, "chicken", { cursor: first.cursor });
    expect(more.results).toHaveLength(3);
    const keys = [...first.results, ...more.results].map((s) => s.key);
    expect(new Set(keys).size).toBe(6);
    expect(first.results[0]).toMatchObject({
      url: "https://example.com/recipes/lemon-garlic-chicken-thighs",
      siteName: "Example Kitchen",
      servings: 4,
    });
  });

  it("relaxes constraints and labels each relaxed result", async () => {
    const alex = await seedUser({ username: "alex" });
    // Fixtures: one tofu main within 30 min, one at 40 min, and one that only
    // mentions tofu in its title, not its ingredients.
    const res = await search(alex, "tofu");
    expect(res.results.map((s) => [s.title, s.overBudget, s.similarTo])).toEqual([
      ["Crispy Tofu Stir-Fry", false, null],
      ["Baked Sesame Tofu", true, null],
      ["Tofu-Style Crispy Cauliflower Bites", false, "tofu"],
    ]);
  });

  it("returns nothing (no error) when even relaxed searches find nothing", async () => {
    const alex = await seedUser({ username: "alex" });
    const res = await search(alex, "ostrich");
    expect(res).toMatchObject({ status: "ok", results: [], library: [], hasMore: false });
  });

  it("searches sides as side dishes", async () => {
    const alex = await seedUser({ username: "alex" });
    const res = await search(alex, "broccoli", { role: "side", maxTime: 15 });
    expect(res.results.map((s) => s.title)).toEqual([
      "Garlic Parmesan Broccoli",
      "Broccoli Salad",
      "Steamed Broccoli with Lemon",
    ]);
  });

  it("shows matching library recipes first and doesn't repeat them as search results", async () => {
    const alex = await seedUser({ username: "alex" });
    await seedRecipe({ title: "Chicken Pot Pie", readyInMinutes: 30, isFavorite: false });
    await seedRecipe({ title: "Grandma's Pie", readyInMinutes: null }, ["2 cups shredded chicken"]);
    await seedRecipe({ title: "Favorite Chicken Soup", readyInMinutes: 20, isFavorite: true });
    // Saved before web search: matched by its link.
    await seedRecipe({
      title: "Chicken Fajitas",
      source: "spoonacular",
      spoonacularId: 900002,
      readyInMinutes: 25,
      sourceUrl: "http://www.example.com/recipes/chicken-fajitas/",
    });
    // Not matches: too slow, a side, archived, no chicken.
    await seedRecipe({ title: "Slow Chicken Stew", readyInMinutes: 90 });
    await seedRecipe({ title: "Chicken Salad", dishType: "side" });
    await seedRecipe({ title: "Old Chicken Bake", archivedAt: NOW });
    await seedRecipe({ title: "Veggie Tacos", readyInMinutes: 20 });

    const res = await search(alex, "chicken");
    expect(res.library.map((l) => l.title)).toEqual([
      "Favorite Chicken Soup",
      "Chicken Fajitas",
      "Chicken Pot Pie",
      "Grandma's Pie",
    ]);
    expect(res.results.map((s) => s.key)).not.toContain(FAJITAS_KEY);
    // Library matches only come with the first page.
    expect((await search(alex, "chicken", { cursor: res.cursor })).library).toEqual([]);
  });

  it("requires the extra ingredients first, then drops them and says which are missing", async () => {
    const alex = await seedUser({ username: "alex" });
    // Only one chicken main within 30 min uses both lemon and garlic.
    const res = await search(alex, "chicken", { extras: ["lemon", "garlic"] });
    expect(res.results.map((s) => [s.title, s.missingExtras])).toEqual([
      ["Lemon Garlic Chicken Thighs", []],
      ["Chicken Fajitas", ["lemon", "garlic"]],
      ["Honey Soy Chicken Stir-Fry", ["lemon", "garlic"]],
    ]);
    // Dropping extras comes before loosening time: nothing is over budget yet.
    expect(res.results.every((s) => !s.overBudget)).toBe(true);
    expect(res.cursor.offsets).toHaveLength(5);

    const more = await search(alex, "chicken", { extras: ["lemon", "garlic"], cursor: res.cursor });
    expect(more.results).toHaveLength(3);
    // "Show 3 more" must keep the same extras.
    await expect(search(alex, "chicken", { cursor: res.cursor })).rejects.toThrow("The search changed");
  });

  it("does the same for a side's extra ingredients", async () => {
    const alex = await seedUser({ username: "alex" });
    const res = await search(alex, "broccoli", { role: "side", maxTime: 15, extras: ["garlic"] });
    expect(res.results.map((s) => [s.title, s.missingExtras])).toEqual([
      ["Garlic Parmesan Broccoli", []],
      ["Broccoli Salad", ["garlic"]],
      ["Steamed Broccoli with Lemon", ["garlic"]],
    ]);
  });

  it("ignores extras that repeat the main ingredient, and allows at most 3", async () => {
    const alex = await seedUser({ username: "alex" });
    const res = await search(alex, "chicken", { extras: ["Chicken", "lemon", "LEMON"] });
    // Deduplicated to one real extra: 4 steps plus the one with extras.
    expect(res.cursor.offsets).toHaveLength(5);
    expect(res.results[0]).toMatchObject({ title: "Lemon Garlic Chicken Thighs", missingExtras: [] });
    await expect(search(alex, "chicken", { extras: ["a", "b", "c", "d"] })).rejects.toThrow(ZodError);
  });

  it("ranks library recipes that use more of the extras first", async () => {
    const alex = await seedUser({ username: "alex" });
    await seedRecipe({ title: "Chicken Pot Pie", readyInMinutes: 30 });
    await seedRecipe({ title: "Lemon Chicken", readyInMinutes: 25 });
    await seedRecipe({ title: "Chicken Soup", readyInMinutes: 20, isFavorite: true }, ["1 chicken", "1 lemon, juiced"]);
    const res = await search(alex, "chicken", { extras: ["lemon"] });
    expect(res.library.map((l) => [l.title, l.missingExtras])).toEqual([
      ["Chicken Soup", []],
      ["Lemon Chicken", []],
      ["Chicken Pot Pie", ["lemon"]],
    ]);
  });

  it("falls back to library-only matches when search credits are used up", async () => {
    const alex = await seedUser({ username: "alex" });
    await seedRecipe({ title: "Chicken Pot Pie", readyInMinutes: 30 });
    // The fixture answers 432 (plan limit) to a search naming "quota-exhausted".
    const res = await search(alex, "chicken", { extras: ["quota-exhausted"] });
    expect(res).toMatchObject({ status: "quota_exhausted", results: [], hasMore: false });
    expect(res.library.map((l) => l.title)).toEqual(["Chicken Pot Pie"]);
  });

  it("reports a search timeout as retryable", async () => {
    const alex = await seedUser({ username: "alex" });
    const down = await search(alex, "search-down");
    expect(down).toMatchObject({ status: "unavailable", message: "Recipe search isn't responding.", hasMore: false });
  });

  it("tells recipe sites being down apart from no matches, and retries from the same place", async () => {
    const alex = await seedUser({ username: "alex" });
    const down = await search(alex, "sites-down");
    expect(down).toMatchObject({
      status: "unavailable",
      message: "The recipe sites aren't responding.",
      results: [],
      hasMore: false,
    });
    expect(down.cursor.offsets.every((o) => o === 0)).toBe(true);
  });

  it("reports search credits left and flags them when low", async () => {
    const alex = await seedUser({ username: "alex" });
    const res = await search(alex, "chicken");
    // One search (the plain one) was enough for the first page.
    expect(res.quota).toEqual({ left: 999, low: false });
    await db().update(searchUsage).set({ credits: 950 }).where(eq(searchUsage.month, "2026-10"));
    // The repeat is served from the cache, so the count stands.
    expect((await search(alex, "chicken")).quota).toEqual({ left: 50, low: true });
  });

  it("only offers recipes with a known time, of the right kind, from the recipe sites", async () => {
    const alex = await seedUser({ username: "alex" });
    const urls = ["noTime", "dessert", "side", "good", "offsite"].map((p) => `https://example.com/${p}`);
    urls[4] = "https://evil.example/chicken";
    const transport: Transport = async () => ({
      status: 200,
      headers: new Headers(),
      body: { results: urls.map((url) => ({ url, title: url })), usage: { credits: 1 } },
    });
    const fetched: string[] = [];
    const ld = (extra: object) =>
      `<script type="application/ld+json">${JSON.stringify({
        "@type": "Recipe",
        name: "Chicken thing",
        recipeIngredient: ["1 lb chicken"],
        totalTime: "PT20M",
        ...extra,
      })}</script>`;
    const pages: Record<string, string> = {
      noTime: ld({ totalTime: undefined }),
      dessert: ld({ recipeCategory: "Dessert" }),
      side: ld({ recipeCategory: "Side Dish" }),
      good: ld({ name: "Good Chicken", recipeCategory: "Main Course" }),
    };
    const fetcher: PageFetcher = async (url): Promise<FetchOutcome> => {
      fetched.push(url);
      return { kind: "ok", url, html: pages[url.split("/").pop()!] };
    };
    const res = await search(alex, "chicken", {}, { transport, fetcher });
    expect(res.results.map((s) => s.title)).toEqual(["Good Chicken"]);
    expect(fetched).not.toContain("https://evil.example/chicken");
  });

  it("pins the search's results so 'show 3 more' outlives the cache, until it expires", async () => {
    const alex = await seedUser({ username: "alex" });
    const first = await search(alex, "chicken");
    const twoHours = new Date(NOW.getTime() + 2 * 60 * 60 * 1000);
    await expect(
      suggestDishes(db(), alex, { role: "main", ingredient: "chicken", maxTime: 30, cursor: first.cursor }, { now: twoHours }),
    ).rejects.toThrow("The search expired. Start it again.");
    // A different time budget is a different search.
    await expect(search(alex, "chicken", { maxTime: 45, cursor: first.cursor })).rejects.toThrow("The search changed");
  });

  it("rejects bad input", async () => {
    const alex = await seedUser({ username: "alex" });
    await expect(search(alex, "  ")).rejects.toThrow(ZodError);
    await expect(search(alex, "chicken", { maxTime: 0 })).rejects.toThrow(ZodError);
  });
});

describe("addSuggestedDishes", () => {
  it("saves the household's own copy and plans the night with the default cook", async () => {
    const alex = await seedUser({ username: "alex" });
    await setCookSchedule(db(), alex, { 2: alex.id }, NOW); // Tuesday
    const rice = await seedRecipe({ title: "Cilantro Rice", dishType: "side" });

    const added = await addSuggestedDishes(
      db(),
      alex,
      TUESDAY,
      [fajitas(), { kind: "library", recipeId: rice.id, role: "side" }],
      NOW,
    );
    expect(added).toBe(2);

    const dinner = await getDinner(db(), TUESDAY);
    expect(dinner).toMatchObject({ status: "planned", cook: { id: alex.id }, cookManuallySet: false });
    expect(dinner.dishes.map((d) => [d.name, d.role])).toEqual([
      ["Chicken Fajitas", "main"],
      ["Cilantro Rice", "side"],
    ]);

    const [saved] = await db().select().from(recipes).where(eq(recipes.sourceKey, FAJITAS_KEY));
    expect(saved).toMatchObject({
      source: "web",
      title: "Chicken Fajitas",
      dishType: "main",
      servings: 4,
      readyInMinutes: 25,
      sourceUrl: "https://example.com/recipes/chicken-fajitas",
      archivedAt: null,
    });
    const lines = await db()
      .select({ rawText: recipeIngredients.rawText })
      .from(recipeIngredients)
      .where(eq(recipeIngredients.recipeId, saved.id))
      .orderBy(recipeIngredients.position);
    expect(lines.map((l) => l.rawText)).toEqual(["1.5 lb chicken breast", "8 flour tortillas"]);
  });

  it("deduplicates by the page's key, keeping the existing library copy", async () => {
    const alex = await seedUser({ username: "alex" });
    await addSuggestedDishes(db(), alex, TUESDAY, [fajitas()], NOW);
    await addSuggestedDishes(
      db(),
      alex,
      WEDNESDAY,
      // The same page, reached another way.
      [fajitas({ url: "https://www.example.com/recipes/chicken-fajitas/?utm_source=x", ingredients: "x", servings: "8" })],
      NOW,
    );

    const rows = await db().select().from(recipes).where(eq(recipes.sourceKey, FAJITAS_KEY));
    expect(rows).toHaveLength(1);
    expect(rows[0].servings).toBe(4);
    expect((await getDinner(db(), WEDNESDAY)).dishes[0].recipe?.id).toBe(rows[0].id);
  });

  it("reuses a recipe saved before web search, matched by its link, and gives it the key", async () => {
    const alex = await seedUser({ username: "alex" });
    const old = await seedRecipe({
      title: "Fajitas (old)",
      source: "spoonacular",
      spoonacularId: 900002,
      sourceUrl: "https://www.example.com/recipes/chicken-fajitas",
    });
    await addSuggestedDishes(db(), alex, TUESDAY, [fajitas()], NOW);
    expect(await db().select().from(recipes)).toHaveLength(1);
    const [row] = await db().select().from(recipes).where(eq(recipes.id, old.id));
    expect(row).toMatchObject({ sourceKey: FAJITAS_KEY, title: "Fajitas (old)" });
  });

  it("saves one recipe when the same page is picked for two nights at once", async () => {
    const alex = await seedUser({ username: "alex" });
    await Promise.all([
      addSuggestedDishes(db(), alex, TUESDAY, [fajitas()], NOW),
      addSuggestedDishes(db(), alex, WEDNESDAY, [fajitas()], NOW),
    ]);
    const rows = await db().select().from(recipes);
    expect(rows).toHaveLength(1);
    expect((await getDinner(db(), TUESDAY)).dishes[0].recipe?.id).toBe(rows[0].id);
    expect((await getDinner(db(), WEDNESDAY)).dishes[0].recipe?.id).toBe(rows[0].id);
  });

  it("brings back an archived recipe with the newly confirmed copy", async () => {
    const alex = await seedUser({ username: "alex" });
    const old = await seedRecipe(
      { title: "Chicken Fajitas", source: "web", sourceKey: FAJITAS_KEY, servings: 2, archivedAt: NOW },
      ["old line"],
    );
    await addSuggestedDishes(db(), alex, TUESDAY, [fajitas()], NOW);
    const [row] = await db().select().from(recipes).where(eq(recipes.id, old.id));
    expect(row).toMatchObject({ archivedAt: null, servings: 4 });
    const lines = await db().select().from(recipeIngredients).where(eq(recipeIngredients.recipeId, old.id));
    expect(lines.map((l) => l.rawText).sort()).toEqual(["1.5 lb chicken breast", "8 flour tortillas"]);
  });

  it("stores a pick with no details as a recipe with no ingredients", async () => {
    const alex = await seedUser({ username: "alex" });
    await addSuggestedDishes(
      db(),
      alex,
      TUESDAY,
      [fajitas({ ingredients: "", servings: "", readyInMinutes: "", sourceUrl: "", imageUrl: null })],
      NOW,
    );
    const [row] = await db().select().from(recipes).where(eq(recipes.sourceKey, FAJITAS_KEY));
    expect(row).toMatchObject({ servings: null, readyInMinutes: null, sourceUrl: null, imageUrl: null });
    expect(await db().select().from(recipeIngredients)).toHaveLength(0);
  });

  it("rejects archived library picks, bad details, empty picks and locked weeks", async () => {
    const alex = await seedUser({ username: "alex" });
    const archived = await seedRecipe({ title: "Gone", archivedAt: NOW });
    await expect(
      addSuggestedDishes(db(), alex, TUESDAY, [{ kind: "library", recipeId: archived.id, role: "main" }], NOW),
    ).rejects.toThrow("That recipe is no longer in the library.");
    await expect(addSuggestedDishes(db(), alex, TUESDAY, [fajitas({ servings: "lots" })], NOW)).rejects.toThrow(
      ZodError,
    );
    await expect(
      addSuggestedDishes(db(), alex, TUESDAY, [fajitas({ sourceUrl: "javascript:alert(1)" })], NOW),
    ).rejects.toThrow(ZodError);
    // The recipe page must be an https page on a recipe site.
    await expect(
      addSuggestedDishes(db(), alex, TUESDAY, [fajitas({ url: "http://example.com/recipes/x" })], NOW),
    ).rejects.toThrow(ZodError);
    await expect(
      addSuggestedDishes(db(), alex, TUESDAY, [fajitas({ url: "https://evil.example/recipes/x" })], NOW),
    ).rejects.toThrow("That recipe isn't from one of the recipe sites.");
    await expect(addSuggestedDishes(db(), alex, TUESDAY, [], NOW)).rejects.toThrow(ZodError);
    // One main and one side at most.
    await expect(
      addSuggestedDishes(
        db(),
        alex,
        TUESDAY,
        [fajitas(), fajitas({ url: "https://example.com/recipes/honey-soy-chicken-stir-fry", title: "Stir-Fry" })],
        NOW,
      ),
    ).rejects.toThrow("Pick at most one main and one side");
    await expect(addSuggestedDishes(db(), alex, LAST_WEEK, [fajitas()], NOW)).rejects.toThrow(ServiceError);
    // Nothing was half-saved.
    expect(await db().select().from(recipes).where(eq(recipes.sourceKey, FAJITAS_KEY))).toHaveLength(0);
    expect((await getDinner(db(), TUESDAY)).status).toBe("unplanned");
  });

  it("publishes the night's change, then the grocery list's once ingredients are parsed", async () => {
    const alex = await seedUser({ username: "alex" });
    const events: AppEvent[] = [];
    const unsubscribe = subscribe((e) => events.push(e));
    try {
      await addSuggestedDishes(db(), alex, TUESDAY, [fajitas()], NOW);
    } finally {
      unsubscribe();
    }
    expect(events).toEqual([
      { type: "dinner.updated", date: TUESDAY, weekStart: "2026-10-11" },
      { type: "grocery.updated", weekStart: "2026-10-11" },
    ]);
  });

  it("marks a search result that's already in the library, by key or by an older recipe's link", async () => {
    const alex = await seedUser({ username: "alex" });
    // Both are in the library, but their titles don't match "breast", so they
    // come back from search, annotated.
    const stirFry = await seedRecipe({
      title: "Honey Soy Stir-Fry",
      source: "web",
      sourceKey: "https://example.com/recipes/honey-soy-chicken-stir-fry",
    });
    const fajitasRecipe = await seedRecipe({
      title: "Fajitas",
      source: "spoonacular",
      spoonacularId: 900002,
      sourceUrl: "https://example.com/recipes/chicken-fajitas",
    });
    const res = await search(alex, "chicken breast");
    const byTitle = Object.fromEntries(res.results.map((s) => [s.title, s.libraryRecipeId]));
    expect(byTitle["Honey Soy Chicken Stir-Fry"]).toBe(stirFry.id);
    expect(byTitle["Chicken Fajitas"]).toBe(fajitasRecipe.id);
  });
});
