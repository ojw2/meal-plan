import { describe, expect, it } from "vitest";
import { isAllowedHost, isListingPage } from "./sites";

describe("isListingPage", () => {
  it.each([
    "https://www.budgetbytes.com/category/recipes/main-dish/page/2",
    "https://www.bbcgoodfood.com/recipes/collection/chicken-recipes",
    "https://www.bonappetit.com/gallery/potato-recipes",
    "https://www.bonappetit.com/ingredient/chicken",
    "https://www.budgetbytes.com/chili-garlic-tofu-bowls/feed",
  ])("%s is a listing page", (url) => expect(isListingPage(new URL(url))).toBe(true));

  it.each([
    "https://www.budgetbytes.com/marry-me-chicken/",
    "https://www.bbcgoodfood.com/recipes/roasted-broccoli",
    "https://www.recipetineats.com/chicken-piccata/",
  ])("%s is a recipe page", (url) => expect(isListingPage(new URL(url))).toBe(false));
});

describe("isAllowedHost", () => {
  it("matches a site and its subdomains, not look-alikes", () => {
    expect(isAllowedHost("www.budgetbytes.com", ["budgetbytes.com"])).toBe(true);
    expect(isAllowedHost("budgetbytes.com.evil.example", ["budgetbytes.com"])).toBe(false);
    expect(isAllowedHost("notbudgetbytes.com", ["budgetbytes.com"])).toBe(false);
  });
});
