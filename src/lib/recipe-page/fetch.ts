import "server-only";
import { lookup as dnsLookup, type LookupAddress } from "node:dns";
import type { LookupFunction } from "node:net";
import ipaddr from "ipaddr.js";
import { Agent, request } from "undici";
import { isAllowedHost } from "@/lib/tavily/sites";

// Fetches recipe pages from search results (SPEC §6). Search results come
// from the web, so every request is checked: https on port 443, a host on
// the recipe-site allowlist, and a public IP address. The address is checked
// when the socket connects, so a second DNS answer can't slip past.

export type FetchOutcome =
  | { kind: "ok"; url: string; html: string }
  /** Blocked, refused, an error status, too large or not HTML. */
  | { kind: "failed"; reason: string }
  /** The caller's deadline passed first. Not the page's fault. */
  | { kind: "aborted" };

/** One page fetch, given an absolute URL. Fixtures use a stand-in. */
export type PageFetcher = (url: string, signal: AbortSignal) => Promise<FetchOutcome>;

export const MAX_BYTES = 2 * 1024 * 1024;
export const PAGE_TIMEOUT_MS = 6_000;
const MAX_REDIRECTS = 3;
const USER_AGENT = "MealPlan/1.0 (self-hosted household dinner planner; fetches single recipe pages)";

/** True for addresses on the public internet; false for private, loopback, mapped, reserved, etc. */
export function isPublicAddress(address: string): boolean {
  if (!ipaddr.isValid(address)) return false;
  let ip = ipaddr.parse(address);
  if (ip.kind() === "ipv6" && (ip as ipaddr.IPv6).isIPv4MappedAddress()) ip = (ip as ipaddr.IPv6).toIPv4Address();
  return ip.range() === "unicast";
}

/** dns.lookup, but fails unless every address it returns is public. */
export const guardedLookup: LookupFunction = (hostname, options, callback) => {
  dnsLookup(hostname, { ...options, all: true }, (err, addresses: LookupAddress[]) => {
    if (err) return callback(err, "", 0);
    const blocked = addresses.find((a) => !isPublicAddress(a.address));
    if (!addresses.length || blocked) {
      const e = Object.assign(new Error(`Refusing to connect to ${hostname} (${blocked?.address ?? "no address"})`), {
        code: "EBLOCKED",
      });
      return callback(e, "", 0);
    }
    if (options.all) return (callback as unknown as (e: null, a: LookupAddress[]) => void)(null, addresses);
    callback(null, addresses[0].address, addresses[0].family);
  });
};

let agent: Agent | undefined;
const guardedAgent = () => (agent ??= new Agent({ connect: { lookup: guardedLookup, timeout: PAGE_TIMEOUT_MS } }));

/** Why `url` may not be fetched, or null if it may. */
export function blockedReason(url: URL, sites?: string[]): string | null {
  if (url.protocol !== "https:") return "not https";
  if (url.port !== "" && url.port !== "443") return "not port 443";
  if (url.username || url.password) return "has credentials";
  if (ipaddr.isValid(url.hostname.replace(/^\[|\]$/g, ""))) return "IP address host";
  if (!isAllowedHost(url.hostname, sites)) return "not a recipe site";
  return null;
}

/** One GET, no redirects followed. The body must be consumed or dumped. */
export type Send = (
  url: URL,
  signal: AbortSignal,
) => Promise<{
  statusCode: number;
  headers: Record<string, string | string[] | undefined>;
  body: AsyncIterable<Buffer> & { dump(): Promise<void>; destroy(): void };
}>;

const send: Send = (url, signal) =>
  request(url, {
    dispatcher: guardedAgent(),
    method: "GET",
    signal,
    headers: {
      "user-agent": USER_AGENT,
      accept: "text/html,application/xhtml+xml",
      // No compression, so the byte cap is the decoded size.
      "accept-encoding": "identity",
    },
  });

/** Fetches a page with manual redirects, each hop re-checked, and the body capped while streaming. */
export function createPageFetcher({ sites, sendRequest = send }: { sites?: string[]; sendRequest?: Send } = {}) {
  const fetcher: PageFetcher = async (start, outer) => {
    const signal = AbortSignal.any([outer, AbortSignal.timeout(PAGE_TIMEOUT_MS)]);
    let url: URL;
    try {
      url = new URL(start);
    } catch {
      return { kind: "failed", reason: "bad URL" };
    }
    try {
      for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
        const blocked = blockedReason(url, sites);
        if (blocked) return { kind: "failed", reason: blocked };
        const res = await sendRequest(url, signal);
        if (res.statusCode >= 300 && res.statusCode < 400) {
          await res.body.dump();
          const location = res.headers.location;
          if (typeof location !== "string") return { kind: "failed", reason: "redirect without location" };
          url = new URL(location, url);
          continue;
        }
        if (res.statusCode !== 200) {
          await res.body.dump();
          return { kind: "failed", reason: `HTTP ${res.statusCode}` };
        }
        const type = String(res.headers["content-type"] ?? "");
        if (!/text\/html|application\/xhtml/i.test(type)) {
          await res.body.dump();
          return { kind: "failed", reason: "not HTML" };
        }
        const chunks: Buffer[] = [];
        let size = 0;
        for await (const chunk of res.body) {
          size += chunk.length;
          if (size > MAX_BYTES) {
            res.body.destroy();
            return { kind: "failed", reason: "too large" };
          }
          chunks.push(chunk);
        }
        return { kind: "ok", url: url.href, html: Buffer.concat(chunks).toString("utf8") };
      }
      return { kind: "failed", reason: "too many redirects" };
    } catch (e) {
      if (outer.aborted) return { kind: "aborted" };
      return { kind: "failed", reason: e instanceof Error ? e.message : "fetch failed" };
    }
  };
  return fetcher;
}

export const livePageFetcher = createPageFetcher();
