import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  getQuota,
  isQuotaLow,
  parseIngredients,
  QuotaExhaustedError,
  SpoonacularUnavailableError,
} from "@/lib/spoonacular/client";
import type { SpoonacularResponse, Transport } from "@/lib/spoonacular/transport";
import { db, resetDb } from "./helpers/db";

// Spoonacular only parses ingredient lines now (recipe search is Tavily).
const NOW = new Date("2026-10-12T16:00:00Z");

const parsed = [{ id: 1, original: "1 lb chicken", name: "chicken", amount: 1, unit: "lb", aisle: "Meat" }];

function ok(body: unknown = parsed, quota = { used: "12.5", left: "137.5" }): SpoonacularResponse {
  return {
    status: 200,
    headers: new Headers({ "x-api-quota-used": quota.used, "x-api-quota-left": quota.left }),
    body,
  };
}

function fakeTransport(...responses: (SpoonacularResponse | Error)[]) {
  const forms: URLSearchParams[] = [];
  const transport: Transport = vi.fn(async (_path, _params, form) => {
    if (form) forms.push(form);
    const next = responses.shift() ?? ok();
    if (next instanceof Error) throw next;
    return next;
  });
  return { transport, forms };
}

beforeEach(resetDb);

describe("parseIngredients", () => {
  it("posts the lines as a form", async () => {
    const { transport, forms } = fakeTransport(ok());
    expect(await parseIngredients(db(), ["1 lb chicken"], { transport, now: NOW })).toEqual(parsed);
    expect(Object.fromEntries(forms[0])).toEqual({
      ingredientList: "1 lb chicken",
      servings: "1",
      includeNutrition: "false",
    });
  });

  it("records the quota headers under the UTC date", async () => {
    // 22:00 in New York on Oct 12 is already Oct 13 in UTC.
    const lateEvening = new Date("2026-10-13T02:00:00Z");
    const { transport } = fakeTransport(ok(parsed, { used: "140", left: "10" }));
    await parseIngredients(db(), ["1 lb chicken"], { transport, now: lateEvening });
    const quota = await getQuota(db(), lateEvening);
    expect(quota).toEqual({ date: "2026-10-13", used: 140, left: 10 });
    expect(isQuotaLow(quota)).toBe(true);
    expect(await getQuota(db(), NOW)).toBeNull();
  });

  it("treats HTTP 402 as an exhausted quota and stops calling until tomorrow (UTC)", async () => {
    const { transport } = fakeTransport({ status: 402, headers: new Headers(), body: { code: 402 } });
    await expect(parseIngredients(db(), ["x"], { transport, now: NOW })).rejects.toThrow(QuotaExhaustedError);
    expect((await getQuota(db(), NOW))?.left).toBe(0);

    await expect(parseIngredients(db(), ["y"], { transport, now: NOW })).rejects.toThrow(QuotaExhaustedError);
    expect(transport).toHaveBeenCalledTimes(1);

    // A new UTC day starts fresh.
    await parseIngredients(db(), ["y"], { transport, now: new Date("2026-10-13T00:30:00Z") });
    expect(transport).toHaveBeenCalledTimes(2);
  });

  it("turns timeouts, HTTP errors and malformed bodies into a retryable error", async () => {
    const { transport } = fakeTransport(
      new DOMException("timed out", "TimeoutError"),
      { status: 500, headers: new Headers(), body: "oops" },
      ok({ unexpected: true }),
    );
    for (let i = 0; i < 3; i++) {
      await expect(parseIngredients(db(), ["x"], { transport, now: NOW })).rejects.toThrow(
        SpoonacularUnavailableError,
      );
    }
  });
});
