import { describe, expect, it } from "vitest";
import { blockedReason, createPageFetcher, guardedLookup, isPublicAddress, livePageFetcher } from "./fetch";

const SITES = ["seriouseats.com", "budgetbytes.com"];
const reason = (url: string) => blockedReason(new URL(url), SITES);

describe("blockedReason", () => {
  it("allows https pages on the recipe sites and their subdomains", () => {
    expect(reason("https://www.seriouseats.com/roast-chicken")).toBeNull();
    expect(reason("https://budgetbytes.com:443/x")).toBeNull();
    expect(reason("https://BudgetBytes.com./x")).toBeNull();
  });

  it("refuses other schemes, ports, hosts, IP hosts and credentials", () => {
    expect(reason("http://www.seriouseats.com/x")).toBe("not https");
    expect(reason("https://www.seriouseats.com:8443/x")).toBe("not port 443");
    expect(reason("https://evil.example/x")).toBe("not a recipe site");
    expect(reason("https://seriouseats.com.evil.example/x")).toBe("not a recipe site");
    expect(reason("https://notseriouseats.com/x")).toBe("not a recipe site");
    expect(reason("https://127.0.0.1/x")).toBe("IP address host");
    expect(reason("https://[::1]/x")).toBe("IP address host");
    expect(reason("https://user:pw@seriouseats.com/x")).toBe("has credentials");
  });
});

describe("isPublicAddress", () => {
  it.each(["93.184.216.34", "1.1.1.1", "2606:4700:4700::1111"])("%s is public", (ip) =>
    expect(isPublicAddress(ip)).toBe(true),
  );

  it.each([
    "127.0.0.1",
    "10.0.0.5",
    "172.16.3.4",
    "192.168.1.1",
    "169.254.169.254", // cloud metadata
    "100.100.100.100", // Tailscale (CGNAT)
    "0.0.0.0",
    "224.0.0.1",
    "255.255.255.255",
    "::1",
    "fd7a:115c:a1e0::1", // Tailscale ULA
    "fe80::1",
    "::ffff:127.0.0.1", // IPv4-mapped loopback
    "::ffff:10.0.0.1",
    "64:ff9b::a00:1", // NAT64
    "2002:a00:1::", // 6to4
    "not an ip",
  ])("%s is not public", (ip) => expect(isPublicAddress(ip)).toBe(false));
});

describe("guardedLookup", () => {
  it("refuses a name that resolves to a private address", async () => {
    const err = await new Promise<NodeJS.ErrnoException | null>((resolve) =>
      guardedLookup("localhost", {}, (e) => resolve(e)),
    );
    expect(err?.code).toBe("EBLOCKED");
  });
});

describe("livePageFetcher", () => {
  it("refuses blocked URLs before connecting", async () => {
    const signal = new AbortController().signal;
    expect(await livePageFetcher("http://localhost:3000/", signal)).toEqual({ kind: "failed", reason: "not https" });
    expect(await livePageFetcher("https://evil.example/", signal)).toEqual({
      kind: "failed",
      reason: "not a recipe site",
    });
    expect(await livePageFetcher("not a url", signal)).toEqual({ kind: "failed", reason: "bad URL" });
  });
});

describe("createPageFetcher", () => {
  type Reply = { status: number; headers?: Record<string, string>; body?: Buffer[] };
  const fakeSend = (replies: Record<string, Reply>) => {
    const sent: string[] = [];
    const sendRequest = async (url: URL) => {
      sent.push(url.href);
      const r = replies[url.href] ?? { status: 404 };
      const chunks = r.body ?? [];
      return {
        statusCode: r.status,
        headers: r.headers ?? {},
        body: Object.assign(
          (async function* () {
            yield* chunks;
          })(),
          { dump: async () => {}, destroy: () => {} },
        ),
      };
    };
    return { sent, fetcher: createPageFetcher({ sites: SITES, sendRequest }) };
  };
  const html = { "content-type": "text/html; charset=utf-8" };
  const signal = new AbortController().signal;

  it("follows redirects within the recipe sites and reports where it ended up", async () => {
    const { fetcher } = fakeSend({
      "https://seriouseats.com/a": { status: 301, headers: { location: "https://www.seriouseats.com/a" } },
      "https://www.seriouseats.com/a": { status: 302, headers: { location: "/b" } },
      "https://www.seriouseats.com/b": { status: 200, headers: html, body: [Buffer.from("<html>ok</html>")] },
    });
    expect(await fetcher("https://seriouseats.com/a", signal)).toEqual({
      kind: "ok",
      url: "https://www.seriouseats.com/b",
      html: "<html>ok</html>",
    });
  });

  it("re-checks every redirect hop", async () => {
    const { fetcher, sent } = fakeSend({
      "https://seriouseats.com/a": { status: 302, headers: { location: "https://169.254.169.254/latest" } },
      "https://seriouseats.com/b": { status: 302, headers: { location: "http://seriouseats.com/c" } },
      "https://seriouseats.com/d": { status: 302, headers: { location: "https://evil.example/" } },
    });
    expect(await fetcher("https://seriouseats.com/a", signal)).toMatchObject({ reason: "IP address host" });
    expect(await fetcher("https://seriouseats.com/b", signal)).toMatchObject({ reason: "not https" });
    expect(await fetcher("https://seriouseats.com/d", signal)).toMatchObject({ reason: "not a recipe site" });
    expect(sent).not.toContain("https://evil.example/");
  });

  it("gives up after 3 redirects", async () => {
    const loop = (n: number): Reply => ({ status: 302, headers: { location: `https://seriouseats.com/${n + 1}` } });
    const { fetcher } = fakeSend(Object.fromEntries([0, 1, 2, 3, 4].map((n) => [`https://seriouseats.com/${n}`, loop(n)])));
    expect(await fetcher("https://seriouseats.com/0", signal)).toMatchObject({ reason: "too many redirects" });
  });

  it("refuses error statuses, non-HTML and bodies over the cap", async () => {
    const big = Buffer.alloc(1024 * 1024);
    const { fetcher } = fakeSend({
      "https://seriouseats.com/err": { status: 503 },
      "https://seriouseats.com/pdf": { status: 200, headers: { "content-type": "application/pdf" } },
      "https://seriouseats.com/big": { status: 200, headers: html, body: [big, big, big] },
    });
    expect(await fetcher("https://seriouseats.com/err", signal)).toMatchObject({ reason: "HTTP 503" });
    expect(await fetcher("https://seriouseats.com/pdf", signal)).toMatchObject({ reason: "not HTML" });
    expect(await fetcher("https://seriouseats.com/big", signal)).toMatchObject({ reason: "too large" });
  });

  it("reports an abort by the caller as aborted, not failed", async () => {
    const controller = new AbortController();
    const fetcher = createPageFetcher({
      sites: SITES,
      sendRequest: async () => {
        controller.abort();
        throw new DOMException("aborted", "AbortError");
      },
    });
    expect(await fetcher("https://seriouseats.com/x", controller.signal)).toEqual({ kind: "aborted" });
  });
});
