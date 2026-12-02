import { describe, expect, it } from "vitest";
import {
  collectWithRelaxation,
  newLadderCursor,
  queryFor,
  relaxationSteps,
  type Loaded,
  type RelaxStep,
} from "./relax";

type R = { id: number; minutes: number; hasIngredient?: boolean };

/**
 * A fake search: q1/q2 result lists of URLs, and a page for each URL. Pages
 * named in `failing` fail to load; `budget` limits pages read.
 */
function fake(lists: { q1?: number[]; q2: number[] }, recipes: R[], opts: { failing?: number[]; budget?: number } = {}) {
  const listCalls: string[] = [];
  const loaded: string[] = [];
  let budget = opts.budget ?? Infinity;
  const byId = new Map(recipes.map((r) => [r.id, r]));
  return {
    listCalls,
    loaded,
    list: async (step: RelaxStep) => {
      const q = queryFor(step);
      listCalls.push(q);
      return (lists[q] ?? []).map((id) => `https://example.com/${id}`);
    },
    load: async (urls: string[]) =>
      new Map(
        urls.map((url): [string, Loaded<R>] => {
          const id = Number(url.split("/").pop());
          if (budget <= 0) return [url, { outcome: "aborted" }];
          budget--;
          loaded.push(url);
          if (opts.failing?.includes(id)) return [url, { outcome: "failed" }];
          const r = byId.get(id);
          return [url, r ? { outcome: "ok", recipe: r, key: `k${id}` } : { outcome: "no_recipe" }];
        }),
      ),
  };
}

const accepts = (step: RelaxStep, r: R) => r.minutes <= step.maxReadyTime && (step.by === "query" || r.hasIngredient !== false);

const run = (f: ReturnType<typeof fake>, steps: RelaxStep[], cursor = newLadderCursor(steps.length), exclude = new Set<string>()) =>
  collectWithRelaxation({ steps, cursor, exclude, list: f.list, load: f.load, accepts });

const ids = (found: { recipe: R }[]) => found.map((f) => f.recipe.id);

describe("relaxationSteps", () => {
  it("loosens time ×1.5 then ×2, then drops the ingredient requirement", () => {
    expect(relaxationSteps(20)).toEqual([
      { by: "include", maxReadyTime: 20, withExtras: false },
      { by: "include", maxReadyTime: 30, withExtras: false },
      { by: "include", maxReadyTime: 40, withExtras: false },
      { by: "query", maxReadyTime: 40, withExtras: false },
    ]);
    expect(relaxationSteps(45)[1].maxReadyTime).toBe(68); // rounded
  });

  it("with extra ingredients, requires them first (their own search), then drops them before loosening time", () => {
    const withExtras = relaxationSteps(20, true);
    expect(withExtras).toHaveLength(5);
    expect(withExtras[0]).toEqual({ by: "include", maxReadyTime: 20, withExtras: true });
    expect(withExtras.slice(1)).toEqual(relaxationSteps(20));
    expect(withExtras.map(queryFor)).toEqual(["q1", "q2", "q2", "q2", "q2"]);
  });
});

describe("collectWithRelaxation", () => {
  const steps = relaxationSteps(20);
  const recipes: R[] = [
    { id: 1, minutes: 15 },
    { id: 2, minutes: 25 },
    { id: 3, minutes: 20 },
    { id: 4, minutes: 35 },
    { id: 5, minutes: 10, hasIngredient: false },
    { id: 6, minutes: 20 },
  ];

  it("stops once it has 3, leaving the offset right after the last one looked at", async () => {
    const f = fake({ q2: [1, 2, 3, 6] }, recipes);
    const { found, cursor } = await run(f, steps);
    // 2 is over 20 min: looked at, not taken.
    expect(ids(found)).toEqual([1, 3, 6]);
    expect(cursor).toEqual({ offsets: [4, 0, 0, 0], done: [true, false, false, false] });
  });

  it("relaxes time over the same list without searching again, skipping what it already took", async () => {
    const f = fake({ q2: [1, 2, 4, 5] }, recipes);
    const { found } = await run(f, steps);
    expect(found.map((x) => [x.recipe.id, x.step.maxReadyTime, x.step.by])).toEqual([
      [1, 20, "include"],
      [2, 30, "include"],
      [4, 40, "include"],
    ]);
    expect(f.listCalls).toEqual(["q2", "q2", "q2"]);
  });

  it("finds the rest without the ingredient as a last step", async () => {
    const f = fake({ q2: [5, 1] }, recipes);
    const { found } = await run(f, steps);
    expect(found.map((x) => [x.recipe.id, x.step.by])).toEqual([
      [1, "include"],
      [5, "query"],
    ]);
  });

  it("uses the extras search first, then the plain one", async () => {
    const f = fake({ q1: [1], q2: [1, 3, 6] }, recipes);
    const { found } = await run(f, relaxationSteps(20, true));
    expect(found.map((x) => [x.recipe.id, x.step.withExtras])).toEqual([
      [1, true],
      [3, false],
      [6, false],
    ]);
    expect(f.listCalls).toEqual(["q1", "q2"]);
  });

  it("continues from the cursor on 'show more', never repeating a recipe", async () => {
    const f = fake({ q2: [1, 3, 6, 2, 4] }, recipes);
    const first = await run(f, steps);
    expect(ids(first.found)).toEqual([1, 3, 6]);
    const exclude = new Set(first.found.map((x) => `k${x.recipe.id}`));
    const more = await run(f, steps, first.cursor, exclude);
    expect(ids(more.found)).toEqual([2, 4]);
    expect(more.cursor.done).toEqual([true, true, true, true]);
  });

  it("keeps unread candidates when a page fills up mid-batch", async () => {
    // The batch reads 1, 3, 6 and 2; the page fills at 6, so 2 isn't consumed.
    const f = fake({ q2: [1, 3, 6, 2] }, [...recipes.slice(0, 3), { id: 6, minutes: 20 }, { id: 2, minutes: 15 }]);
    const first = await run(f, steps);
    expect(first.cursor.offsets[0]).toBe(3);
    const more = await run(f, steps, first.cursor, new Set(["k1", "k3", "k6"]));
    expect(ids(more.found)).toEqual([2]);
  });

  it("stops when the budget runs out, keeping the unread candidates for next time", async () => {
    const f = fake({ q2: [1, 2, 3, 6] }, recipes, { budget: 2 });
    const res = await run(f, steps);
    expect(res).toMatchObject({ budgetHit: true });
    expect(ids(res.found)).toEqual([1]);
    expect(res.cursor.offsets[0]).toBe(2);
  });

  it("treats a page matching an alias of one already taken (same site and title) as already shown", async () => {
    const res = await collectWithRelaxation<R>({
      steps,
      cursor: newLadderCursor(4),
      exclude: new Set(),
      accepts,
      list: async () => ["https://example.com/a", "https://example.com/a/comment-page-1", "https://example.com/b"],
      load: async (urls) =>
        new Map(
          urls.map((u): [string, Loaded<R>] => [
            u,
            {
              outcome: "ok",
              recipe: { id: u.endsWith("/b") ? 2 : 1, minutes: 10 },
              key: u,
              aliases: [u.endsWith("/b") ? "title:b" : "title:a"],
            },
          ]),
        ),
    });
    expect(ids(res.found)).toEqual([1, 2]);
  });

  it("counts failed pages so the caller can tell 'sites down' from 'no matches'", async () => {
    const f = fake({ q2: [1, 2] }, recipes, { failing: [1, 2] });
    const res = await run(f, steps);
    expect(res.found).toEqual([]);
    expect(res.failed).toBe(res.scanned);
    expect(res.scanned).toBeGreaterThan(0);
  });

  it("returns what it has and a resumable cursor when a search fails", async () => {
    const err = new Error("down");
    let calls = 0;
    const res = await collectWithRelaxation<R>({
      steps,
      cursor: newLadderCursor(4),
      exclude: new Set(),
      accepts,
      list: async () => {
        if (calls++ > 0) throw err;
        return ["https://example.com/1"];
      },
      load: async (urls) => new Map(urls.map((u) => [u, { outcome: "ok", recipe: recipes[0], key: "k1" }])),
    });
    expect(res.error).toBe(err);
    expect(ids(res.found)).toEqual([1]);
    expect(res.cursor.done).toEqual([true, false, false, false]);
  });
});
