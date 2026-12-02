import { describe, expect, it } from "vitest";
import { identityUrl } from "./index";

describe("identityUrl", () => {
  it("uses a same-site canonical link, so copies of a page share one identity", () => {
    const canonical = "https://www.loveandlemons.com/grilled-broccoli/";
    expect(identityUrl("https://www.loveandlemons.com/grilled-broccoli/comment-page-1/", canonical)).toBe(canonical);
    expect(identityUrl("https://loveandlemons.com/grilled-broccoli/?_kx=1", canonical)).toBe(canonical);
  });

  it("ignores a canonical on another site, a bad one, or none", () => {
    const fetched = "https://www.budgetbytes.com/chicken-fajitas/";
    expect(identityUrl(fetched, "https://evil.example/fajitas")).toBe(fetched);
    expect(identityUrl(fetched, "not a url")).toBe(fetched);
    expect(identityUrl(fetched, null)).toBe(fetched);
  });
});
