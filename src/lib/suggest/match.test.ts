import { describe, expect, it } from "vitest";
import { mentionsWord, wrongCategory } from "./match";

describe("mentionsWord", () => {
  it("matches whole words, any case, with plurals", () => {
    expect(mentionsWord(["2 lb Chicken thighs"], "chicken")).toBe(true);
    expect(mentionsWord(["3 carrots, sliced"], "carrot")).toBe(true);
    expect(mentionsWord(["2 tomatoes"], "tomato")).toBe(true);
    expect(mentionsWord(["1.5 lb chicken breasts"], "chicken breast")).toBe(true);
    expect(mentionsWord(["1 lb chicken  breast"], "Chicken Breast")).toBe(true);
    expect(mentionsWord(["crème fraîche"], "crème fraîche")).toBe(true);
  });

  it("doesn't match inside other words", () => {
    expect(mentionsWord(["1 cup graham crackers"], "ham")).toBe(false);
    expect(mentionsWord(["2 scallions"], "scallop")).toBe(false);
    expect(mentionsWord(["chickpeas"], "chick")).toBe(false);
    expect(mentionsWord(["chicken broth"], "chicken breast")).toBe(false);
  });

  it("treats the term literally", () => {
    expect(mentionsWord(["a.b"], "a.b")).toBe(true);
    expect(mentionsWord(["axb"], "a.b")).toBe(false);
    expect(mentionsWord(["anything"], "  ")).toBe(false);
  });
});

describe("wrongCategory", () => {
  it("drops recipes that clearly aren't the role", () => {
    expect(wrongCategory(["Dessert"], "main")).toBe(true);
    expect(wrongCategory(["Side Dish"], "main")).toBe(true);
    expect(wrongCategory(["Main Course"], "side")).toBe(true);
    expect(wrongCategory(["Cocktails"], "side")).toBe(true);
  });

  it("keeps recipes with no category, an unrelated one, or the right one among others", () => {
    expect(wrongCategory([], "main")).toBe(false);
    expect(wrongCategory(["Italian"], "main")).toBe(false);
    expect(wrongCategory(["Dinner", "Side Dish"], "main")).toBe(false);
    expect(wrongCategory(["Salad"], "side")).toBe(false);
  });
});
