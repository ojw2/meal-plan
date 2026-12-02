import { describe, expect, it } from "vitest";
import { parseDuration, parseRecipePage } from "./parse";

const page = (...blocks: unknown[]) =>
  `<html><head>${blocks
    .map((b) => `<script type="application/ld+json">${typeof b === "string" ? b : JSON.stringify(b)}</script>`)
    .join("")}</head></html>`;

const recipe = {
  "@type": "Recipe",
  name: "Lemon &amp; Garlic Chicken",
  image: { "@type": "ImageObject", url: "https://img.example.com/chicken.jpg" },
  totalTime: "PT1H5M",
  recipeYield: ["4", "4 servings"],
  recipeCategory: ["Dinner", "Main Course"],
  recipeIngredient: ["2 lb chicken thighs", "  1 <b>lemon</b>  ", "", "4 cloves garlic"],
};

describe("parseRecipePage", () => {
  it("reads a plain Recipe block", () => {
    expect(parseRecipePage(page(recipe))).toEqual({
      title: "Lemon & Garlic Chicken",
      imageUrl: "https://img.example.com/chicken.jpg",
      readyInMinutes: 65,
      servings: 4,
      ingredients: ["2 lb chicken thighs", "1 lemon", "4 cloves garlic"],
      categories: ["Dinner", "Main Course"],
      siteName: null,
      canonicalUrl: null,
    });
  });

  it("reads the page's https canonical link, whatever the attribute order", () => {
    const withLink = (tag: string) => `<html><head>${tag}</head>${page(recipe)}</html>`;
    expect(parseRecipePage(withLink(`<link rel="canonical" href="https://a.example/r/">`))?.canonicalUrl).toBe("https://a.example/r/");
    expect(parseRecipePage(withLink(`<link href='https://a.example/r' rel='canonical' />`))?.canonicalUrl).toBe("https://a.example/r");
    expect(parseRecipePage(withLink(`<link rel="canonical" href="http://a.example/r">`))?.canonicalUrl).toBeNull();
    expect(parseRecipePage(withLink(`<link rel="alternate" href="https://a.example/amp">`))?.canonicalUrl).toBeNull();
  });

  it("finds the recipe in an @graph or array, with @type as a list, and the site's name", () => {
    const graph = {
      "@context": "https://schema.org",
      "@graph": [
        { "@type": "WebSite", name: "Serious Eats" },
        { "@type": "BreadcrumbList" },
        { ...recipe, "@type": ["Recipe", "NewsArticle"] },
      ],
    };
    expect(parseRecipePage(page(graph))).toMatchObject({ title: "Lemon & Garlic Chicken", siteName: "Serious Eats" });
    expect(parseRecipePage(page([{ "@type": "Organization", name: "BBC" }, recipe]))).toMatchObject({ siteName: "BBC" });
  });

  it("skips malformed blocks and pages without a recipe", () => {
    expect(parseRecipePage(page("{not json", recipe))).toMatchObject({ title: "Lemon & Garlic Chicken" });
    expect(parseRecipePage(page({ "@type": "Article", name: "Not a recipe" }))).toBeNull();
    expect(parseRecipePage("<html><body>No data</body></html>")).toBeNull();
    expect(parseRecipePage(page({ ...recipe, name: "  " }))).toBeNull();
  });

  it("adds prep and cook time when there's no total, and leaves time out when there's none", () => {
    const noTotal = { ...recipe, totalTime: undefined };
    expect(parseRecipePage(page({ ...noTotal, prepTime: "PT10M", cookTime: "PT25M" }))?.readyInMinutes).toBe(35);
    expect(parseRecipePage(page({ ...noTotal, cookTime: "PT25M" }))?.readyInMinutes).toBe(25);
    expect(parseRecipePage(page(noTotal))?.readyInMinutes).toBeNull();
    expect(parseRecipePage(page({ ...recipe, totalTime: "P2D" }))?.readyInMinutes).toBeNull(); // over a day
  });

  it("keeps only https images and sensible servings", () => {
    expect(parseRecipePage(page({ ...recipe, image: "http://img.example.com/a.jpg" }))?.imageUrl).toBeNull();
    expect(parseRecipePage(page({ ...recipe, image: ["javascript:x", "https://a.example/b.jpg"] }))?.imageUrl).toBe(
      "https://a.example/b.jpg",
    );
    expect(parseRecipePage(page({ ...recipe, recipeYield: "Makes 6 tacos" }))?.servings).toBe(6);
    expect(parseRecipePage(page({ ...recipe, recipeYield: "0" }))?.servings).toBeNull();
    expect(parseRecipePage(page({ ...recipe, recipeYield: 500 }))?.servings).toBeNull();
  });

  it("clips the ingredient list to what the Review step accepts", () => {
    const lines = Array.from({ length: 100 }, (_, i) => `${i} ${"x".repeat(100)}`);
    const parsed = parseRecipePage(page({ ...recipe, recipeIngredient: lines }))!;
    expect(parsed.ingredients.join("\n").length).toBeLessThanOrEqual(5000);
    expect(parsed.ingredients.length).toBeGreaterThan(40);
    expect(parseRecipePage(page({ ...recipe, name: "t".repeat(500) }))!.title).toHaveLength(200);
  });
});

describe("parseDuration", () => {
  it.each([
    ["PT30M", 30],
    ["PT1H", 60],
    ["PT1H30M", 90],
    ["P0DT0H45M", 45],
    ["PT90S", 2],
    ["P1D", 1440],
  ])("%s is %i minutes", (v, n) => expect(parseDuration(v)).toBe(n));

  it.each(["", "30 minutes", "PT", "P", "PT0M"])("%j is not a duration", (v) => expect(parseDuration(v)).toBeNull());
});
