/**
 * The constraint-relaxation ladder (SPEC §4.3): the main ingredient plus any
 * extras, then the main ingredient alone, then a looser time budget (×1.5,
 * ×2), then any result of the search without requiring the ingredient
 * ("Similar to"). Steps with extras use the search that names them (q1);
 * the rest share the plainer search (q2), so loosening time costs no new
 * search.
 */
export type RelaxStep = { by: "include" | "query"; maxReadyTime: number; withExtras: boolean };

export function relaxationSteps(maxTime: number, hasExtras = false): RelaxStep[] {
  return [
    ...(hasExtras ? [{ by: "include" as const, maxReadyTime: maxTime, withExtras: true }] : []),
    { by: "include", maxReadyTime: maxTime, withExtras: false },
    { by: "include", maxReadyTime: Math.round(maxTime * 1.5), withExtras: false },
    { by: "include", maxReadyTime: maxTime * 2, withExtras: false },
    { by: "query", maxReadyTime: maxTime * 2, withExtras: false },
  ];
}

export const queryFor = (step: RelaxStep): "q1" | "q2" => (step.withExtras ? "q1" : "q2");

/** Where each step left off in its search's result list, so "Show 3 more" continues. */
export type LadderCursor = { offsets: number[]; done: boolean[] };

export const newLadderCursor = (steps: number): LadderCursor => ({
  offsets: Array(steps).fill(0),
  done: Array(steps).fill(false),
});

/** A candidate page as read: a recipe with its identity, or why there's none. */
export type Loaded<R> =
  /** `aliases` are other identities that also count as "already shown" (e.g. site + title). */
  | { outcome: "ok"; recipe: R; key: string; aliases?: string[] }
  | { outcome: "no_recipe" }
  | { outcome: "failed" }
  /** Not read (out of time or fetches). The candidate stays for next time. */
  | { outcome: "aborted" };

export type Found<R> = { recipe: R; step: RelaxStep };

export const PAGE_SIZE = 3;
/** Candidate pages read in parallel. */
export const BATCH_SIZE = 4;

/** Extra ingredients per dish (SPEC §4.3). Pure module, so the suggest form can import it too. */
export const MAX_EXTRAS = 3;

export type CollectResult<R> = {
  found: Found<R>[];
  cursor: LadderCursor;
  /** Stopped early (budget), with candidates left unread. */
  budgetHit: boolean;
  /** Candidate pages that failed to load, and pages looked at in all. */
  failed: number;
  scanned: number;
  /** A search failed; `cursor` is left at that step so a retry resumes there. */
  error?: unknown;
};

/**
 * Walks the ladder until `want` new recipes are collected. Each step scans
 * its search's result list from its offset, reading pages in batches. A
 * recipe whose key is in `exclude` (already shown) is skipped, and `exclude`
 * gains whatever is returned. Offsets only move past candidates actually
 * looked at, so nothing unread is lost when a page fills up or the budget
 * runs out.
 */
export async function collectWithRelaxation<R>(opts: {
  steps: RelaxStep[];
  cursor: LadderCursor;
  exclude: Set<string>;
  /** The step's search results (candidate URLs), in order. */
  list: (step: RelaxStep) => Promise<string[]>;
  load: (urls: string[]) => Promise<Map<string, Loaded<R>>>;
  accepts: (step: RelaxStep, recipe: R) => boolean;
  want?: number;
}): Promise<CollectResult<R>> {
  const { steps, exclude, list, load, accepts, want = PAGE_SIZE } = opts;
  const cursor: LadderCursor = { offsets: [...opts.cursor.offsets], done: [...opts.cursor.done] };
  const found: Found<R>[] = [];
  let failed = 0;
  let scanned = 0;
  const result = (extra: Partial<CollectResult<R>> = {}): CollectResult<R> => ({
    found,
    cursor,
    budgetHit: false,
    failed,
    scanned,
    ...extra,
  });

  for (const [i, step] of steps.entries()) {
    if (cursor.done[i]) continue;
    let urls: string[];
    try {
      urls = await list(step);
    } catch (error) {
      return result({ error });
    }
    while (found.length < want && cursor.offsets[i] < urls.length) {
      const batch = urls.slice(cursor.offsets[i], cursor.offsets[i] + BATCH_SIZE);
      const pages = await load(batch);
      for (const url of batch) {
        if (found.length >= want) break;
        const page = pages.get(url) ?? { outcome: "aborted" };
        if (page.outcome === "aborted") return result({ budgetHit: true });
        cursor.offsets[i]++;
        scanned++;
        if (page.outcome === "failed") failed++;
        if (page.outcome !== "ok") continue;
        const keys = [page.key, ...(page.aliases ?? [])];
        if (keys.some((k) => exclude.has(k)) || !accepts(step, page.recipe)) continue;
        for (const k of keys) exclude.add(k);
        found.push({ recipe: page.recipe, step });
      }
    }
    if (cursor.offsets[i] >= urls.length) cursor.done[i] = true;
    if (found.length >= want) break;
  }
  return result();
}
