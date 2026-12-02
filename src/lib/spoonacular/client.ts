import "server-only";
import { eq } from "drizzle-orm";
import type { z } from "zod";
import type { DbOrTx } from "@/db";
import { apiUsage } from "@/db/schema";
import { defaultTransport, type Transport } from "./transport";
import { parseIngredientsSchema, type ParsedIngredient } from "./types";

// Every Spoonacular call goes through here (SPEC §6). Spoonacular only
// parses ingredient lines now; recipe search is Tavily (src/lib/tavily).
// Quota headers are recorded, and failures become one of two errors.

/** The daily quota is used up (HTTP 402). Resets at midnight UTC. */
export class QuotaExhaustedError extends Error {
  constructor() {
    super("Spoonacular's daily quota is used up.");
    this.name = "QuotaExhaustedError";
  }
}

/** Timeout, network failure or an unexpected response. Worth a retry. */
export class SpoonacularUnavailableError extends Error {
  constructor(message = "Spoonacular isn't responding.") {
    super(message);
    this.name = "SpoonacularUnavailableError";
  }
}

/** Below this many points left, settings warns. */
export const LOW_QUOTA_POINTS = 20;

export type CallOptions = { transport?: Transport; now?: Date };

/** Spoonacular's quota day is the UTC date. */
const quotaDate = (now: Date) => now.toISOString().slice(0, 10);

export type Quota = { date: string; used: number; left: number | null };

/** Today's usage as last reported by Spoonacular, or null before the first call. */
export async function getQuota(db: DbOrTx, now = new Date()): Promise<Quota | null> {
  const [row] = await db.select().from(apiUsage).where(eq(apiUsage.date, quotaDate(now)));
  return row ? { date: row.date, used: row.pointsUsed, left: row.pointsLeft } : null;
}

export const isQuotaExhausted = (q: Quota | null) => q?.left != null && q.left <= 0;
export const isQuotaLow = (q: Quota | null) => q?.left != null && q.left < LOW_QUOTA_POINTS;

async function recordQuota(db: DbOrTx, now: Date, headers: Headers, exhausted: boolean) {
  const used = Number(headers.get("x-api-quota-used"));
  const left = Number(headers.get("x-api-quota-left"));
  const hasUsed = headers.has("x-api-quota-used") && Number.isFinite(used);
  const hasLeft = headers.has("x-api-quota-left") && Number.isFinite(left);
  if (!hasUsed && !hasLeft && !exhausted) return;
  const pointsLeft = exhausted ? 0 : hasLeft ? left : null;
  const date = quotaDate(now);
  await db
    .insert(apiUsage)
    .values({ date, pointsUsed: hasUsed ? used : 0, pointsLeft })
    .onConflictDoUpdate({
      target: apiUsage.date,
      set: { ...(hasUsed && { pointsUsed: used }), ...((hasLeft || exhausted) && { pointsLeft }) },
    });
}

/**
 * One request: checks the quota first, records the quota headers,
 * and validates the response against `schema`.
 */
async function request<T>(
  db: DbOrTx,
  path: string,
  params: URLSearchParams,
  form: URLSearchParams | undefined,
  schema: z.ZodType<T>,
  { transport, now }: { transport: Transport; now: Date },
): Promise<T> {
  // Don't spend a request we know will be refused.
  if (isQuotaExhausted(await getQuota(db, now))) throw new QuotaExhaustedError();

  let res;
  try {
    res = await transport(path, params, form);
  } catch (e) {
    console.error(`Spoonacular ${path} failed:`, e instanceof Error ? e.message : e);
    throw new SpoonacularUnavailableError();
  }
  await recordQuota(db, now, res.headers, res.status === 402);
  if (res.status === 402) throw new QuotaExhaustedError();
  if (res.status !== 200) {
    console.error(`Spoonacular ${path} returned HTTP ${res.status}`);
    throw new SpoonacularUnavailableError(
      res.status === 429 ? "Spoonacular is busy. Try again in a minute." : undefined,
    );
  }

  const parsed = schema.safeParse(res.body);
  if (!parsed.success) {
    console.error(`Unexpected Spoonacular ${path} response:`, parsed.error.issues[0]);
    throw new SpoonacularUnavailableError("Spoonacular sent an unexpected response.");
  }
  return parsed.data;
}
/**
 * `POST /recipes/parseIngredients` (SPEC §4.4): structured name, amount,
 * unit, aisle and ingredient id for each line. Not cached: the results are
 * stored on the household's own ingredient lines.
 */
export async function parseIngredients(
  db: DbOrTx,
  lines: string[],
  { transport = defaultTransport(), now = new Date() }: CallOptions = {},
): Promise<ParsedIngredient[]> {
  // Servings only matter for nutrition, which isn't requested.
  const form = new URLSearchParams({ ingredientList: lines.join("\n"), servings: "1", includeNutrition: "false" });
  return request(db, "/recipes/parseIngredients", new URLSearchParams(), form, parseIngredientsSchema, {
    transport,
    now,
  });
}
