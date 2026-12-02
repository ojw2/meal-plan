import { describe, expect, it } from "vitest";
import { normalizeRecipeUrl } from "./normalize-url";

describe("normalizeRecipeUrl", () => {
  it.each([
    ["https://www.seriouseats.com/the-food-lab-best-roast-chicken", "https://seriouseats.com/the-food-lab-best-roast-chicken"],
    ["https://www.simplyrecipes.com/recipes/roast_chicken/", "https://simplyrecipes.com/recipes/roast_chicken"],
    ["https://www.bbcgoodfood.com/recipes/easy-chicken-curry", "https://bbcgoodfood.com/recipes/easy-chicken-curry"],
    ["https://www.bonappetit.com/recipe/crispy-chicken-thighs", "https://bonappetit.com/recipe/crispy-chicken-thighs"],
    ["https://www.budgetbytes.com/chicken-fajitas/", "https://budgetbytes.com/chicken-fajitas"],
    ["https://www.allrecipes.com/recipe/8495/chicken-fajitas/", "https://allrecipes.com/recipe/8495/chicken-fajitas"],
  ])("normalizes %s", (url, key) => {
    expect(normalizeRecipeUrl(url)).toBe(key);
  });

  it("treats http, www, case of the host, a trailing slash and dot, fragments and tracking as the same page", () => {
    const key = "https://budgetbytes.com/chicken-fajitas";
    for (const url of [
      "http://budgetbytes.com/chicken-fajitas",
      "https://WWW.BudgetBytes.com./chicken-fajitas/",
      "https://www.budgetbytes.com/chicken-fajitas/#recipe",
      "https://www.budgetbytes.com/chicken-fajitas/?utm_source=x&fbclid=y&gclid=z",
      "https://www.budgetbytes.com/chicken-fajitas/?_kx=abc.123",
    ]) {
      expect(normalizeRecipeUrl(url)).toBe(key);
    }
  });

  it("keeps meaningful query parameters, sorted", () => {
    expect(normalizeRecipeUrl("https://example.com/recipe?r=2&id=10&utm_medium=email")).toBe(
      "https://example.com/recipe?id=10&r=2",
    );
  });

  it("rejects what isn't an http(s) URL", () => {
    expect(normalizeRecipeUrl("javascript:alert(1)")).toBeNull();
    expect(normalizeRecipeUrl("not a url")).toBeNull();
    expect(normalizeRecipeUrl("")).toBeNull();
    expect(normalizeRecipeUrl(null)).toBeNull();
  });
});
