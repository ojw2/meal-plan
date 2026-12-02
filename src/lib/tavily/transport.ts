import "server-only";
import { fixtureTransport } from "./fixtures";

export type TavilyRequest = {
  query: string;
  max_results: number;
  search_depth: "basic";
  include_domains: string[];
  include_usage: true;
};

export type TavilyResponse = { status: number; headers: Headers; body: unknown };

/** One `POST /search`. Throws on network failure or timeout. */
export type Transport = (request: TavilyRequest) => Promise<TavilyResponse>;

const URL = "https://api.tavily.com/search";
export const TIMEOUT_MS = 8_000;

/** The real API. The key goes in a header, so it can't leak into logs or fixtures. */
export const liveTransport: Transport = async (request) => {
  const apiKey = process.env.TAVILY_API_KEY;
  if (!apiKey) throw new Error("TAVILY_API_KEY is not set");
  const res = await fetch(URL, {
    method: "POST",
    headers: { authorization: `Bearer ${apiKey}`, "content-type": "application/json" },
    body: JSON.stringify(request),
    signal: AbortSignal.timeout(TIMEOUT_MS),
    cache: "no-store",
  });
  const body = res.headers.get("content-type")?.includes("json") ? await res.json() : await res.text();
  return { status: res.status, headers: res.headers, body };
};

export function isLive() {
  return process.env.TAVILY_LIVE === "1";
}

/** Fixtures unless TAVILY_LIVE=1 (CLAUDE.md: mock by default). */
export function defaultTransport(): Transport {
  return isLive() ? liveTransport : fixtureTransport;
}
