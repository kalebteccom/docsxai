// Headers bound to one origin: which requests get them, and how the route composes with the request
// guard's. The fake context runs handlers the way Playwright does: last registered first, `fallback`
// hands the request and its overrides on, and no handler is called for a redirect hop.

import { describe, expect, it } from "vitest";
import { installEgressGuard, type GuardableContext, type HostLookup } from "../src/egress-guard.js";
import { installOriginHeaders, type HeaderRoutableContext } from "../src/origin-headers.js";

const lookup: HostLookup = (host) =>
  Promise.resolve([host === "refused.test" ? "169.254.169.254" : "93.184.216.34"]);

type Headers = Record<string, string>;
interface FakeRoute {
  request(): { url(): string; headers(): Headers };
  abort(code?: string): Promise<void>;
  continue(): Promise<void>;
  fallback(options?: { headers?: Headers }): Promise<void>;
}
type Matcher = RegExp | ((url: URL) => boolean);

function fakeContext() {
  const routes: Array<{ matches: Matcher; handler: (route: FakeRoute) => Promise<void> }> = [];
  const context = {
    route: (matches: Matcher, handler: (route: FakeRoute) => Promise<void>) => {
      routes.unshift({ matches, handler });
      return Promise.resolve();
    },
    routeWebSocket: () => Promise.resolve(),
  };
  /** Fire one request; resolves to the headers it is sent with, or the abort. */
  const request = async (url: string, sent: Headers = {}): Promise<Headers | string> => {
    let headers = sent;
    for (const { matches, handler } of routes) {
      if (!(matches instanceof RegExp ? matches.test(url) : matches(new URL(url)))) continue;
      let outcome: "next" | "sent" | `abort:${string}` = "next";
      await handler({
        // Playwright's `request.headers()` is what the page sent, not an earlier override.
        request: () => ({ url: () => url, headers: () => sent }),
        abort: (code) => {
          outcome = `abort:${code}`;
          return Promise.resolve();
        },
        continue: () => {
          outcome = "sent";
          return Promise.resolve();
        },
        fallback: (options) => {
          headers = options?.headers ?? headers;
          return Promise.resolve();
        },
      });
      if ((outcome as string) === "sent") return headers;
      if ((outcome as string) !== "next") return outcome;
    }
    return headers;
  };
  return {
    headersOn: context as unknown as HeaderRoutableContext,
    guardOn: context as unknown as GuardableContext,
    request,
    count: () => routes.length,
  };
}

const spec = { origin: "https://app.test", headers: { Authorization: "Bearer pat" } };

describe("installOriginHeaders", () => {
  it("adds the headers to requests to the origin, over the page's own of that name", async () => {
    const fake = fakeContext();
    await installOriginHeaders(fake.headersOn, spec);
    expect(await fake.request("https://app.test/api?x=1", { accept: "a/b" })).toEqual({
      accept: "a/b",
      authorization: "Bearer pat",
    });
    expect(await fake.request("https://app.test:443/", { authorization: "Bearer page" })).toEqual({
      authorization: "Bearer pat",
    });
  });

  it.each([
    "https://cdn.test/lib.js",
    "https://api.app.test/",
    "https://app.test.other.test/",
    "http://app.test/",
    "https://app.test:8443/",
  ])("leaves a request to %s alone", async (url) => {
    const fake = fakeContext();
    await installOriginHeaders(fake.headersOn, spec);
    expect(await fake.request(url, { accept: "a/b" })).toEqual({ accept: "a/b" });
  });

  it("registers no route without a spec", async () => {
    const fake = fakeContext();
    await installOriginHeaders(fake.headersOn, undefined);
    expect(fake.count()).toBe(0);
  });

  it("hands the request on to the guard, which still decides", async () => {
    const fake = fakeContext();
    await installEgressGuard(fake.guardOn, { lookup, onBlock: () => undefined });
    await installOriginHeaders(fake.headersOn, spec);
    expect(await fake.request("https://app.test/")).toEqual({ authorization: "Bearer pat" });
    expect(await fake.request("https://refused.test/")).toBe("abort:blockedbyclient");

    const both = fakeContext();
    await installEgressGuard(both.guardOn, { lookup, onBlock: () => undefined });
    await installOriginHeaders(both.headersOn, { ...spec, origin: "https://refused.test" });
    expect(await both.request("https://refused.test/")).toBe("abort:blockedbyclient");
  });
});
