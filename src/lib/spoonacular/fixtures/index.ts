import { parseLine } from "./parse";
import type { SpoonacularResponse, Transport } from "../transport";

/**
 * Stand-in for the Spoonacular API (used unless SPOONACULAR_LIVE=1).
 * `parseIngredients` uses a small rule-based parser (./parse.ts), and
 * responses carry quota headers for a 150-point free tier.
 *
 * Two magic words exercise the failure paths in dev and e2e: a line
 * containing "quota-exhausted" answers 402, and "spoonacular-down" times out.
 */

const DAILY_POINTS = 150;
const usedByDay = new Map<string, number>();

function quotaHeaders(cost: number): Headers {
  const day = new Date().toISOString().slice(0, 10); // quota resets at midnight UTC
  const used = (usedByDay.get(day) ?? 0) + cost;
  usedByDay.set(day, used);
  return new Headers({
    "content-type": "application/json",
    "x-api-quota-request": String(cost),
    "x-api-quota-used": String(Math.round(used * 100) / 100),
    "x-api-quota-left": String(Math.max(0, Math.round((DAILY_POINTS - used) * 100) / 100)),
  });
}

const QUOTA_EXHAUSTED: SpoonacularResponse = {
  status: 402,
  headers: new Headers({ "content-type": "application/json" }),
  body: { status: "failure", code: 402, message: "Your daily points limit of 150 has been reached." },
};

const timeout = () => new DOMException("The operation was aborted due to timeout", "TimeoutError");

function parseIngredients(form: URLSearchParams): SpoonacularResponse {
  const lines = (form.get("ingredientList") ?? "").split("\n").filter((l) => l.trim());
  if (lines.some((l) => l.includes("quota-exhausted"))) return QUOTA_EXHAUSTED;
  if (lines.some((l) => l.includes("spoonacular-down"))) throw timeout();
  // Like the real endpoint, lines it can't make sense of are left out.
  const body = lines.flatMap((l) => parseLine(l) ?? []);
  return { status: 200, headers: quotaHeaders(1 + lines.length * 0.5), body };
}

export const fixtureTransport: Transport = async (path, _params, form) => {
  if (path === "/recipes/parseIngredients" && form) return parseIngredients(form);
  return {
    status: 404,
    headers: new Headers({ "content-type": "application/json" }),
    body: { status: "failure", code: 404, message: `No fixture for ${path}` },
  };
};
