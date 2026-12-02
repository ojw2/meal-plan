// How web search results are matched against the suggest inputs (SPEC §4.3).

const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * True when some text mentions `term` as whole words, case-insensitively,
 * allowing a plural ("carrot" matches "2 carrots"; "ham" doesn't match
 * "graham crackers").
 */
export function mentionsWord(texts: string[], term: string): boolean {
  const words = term.trim().toLowerCase().split(/\s+/).filter(Boolean).map(escape);
  if (!words.length) return false;
  const pattern = new RegExp(`(?<![\\p{L}\\p{N}])${words.join("\\s+")}(?:e?s)?(?![\\p{L}\\p{N}])`, "iu");
  return texts.some((t) => pattern.test(t));
}

const RIGHT = {
  main: /main|entr[eé]e|dinner|lunch/i,
  side: /side|salad|vegetable|veggie/i,
};
const WRONG = {
  main: /dessert|drink|beverage|cocktail|breakfast|brunch|baking|bread|snack|appetizer|side|sauce|condiment|dressing/i,
  side: /dessert|drink|beverage|cocktail|breakfast|main|entr[eé]e/i,
};

/**
 * True when a recipe's categories clearly say it's something else (a
 * dessert, or a side when looking for a main). No categories, or ones that
 * don't say, are fine.
 */
export function wrongCategory(categories: string[], role: "main" | "side"): boolean {
  if (categories.some((c) => RIGHT[role].test(c))) return false;
  return categories.some((c) => WRONG[role].test(c));
}
