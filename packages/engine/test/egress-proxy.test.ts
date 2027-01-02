// The guard's forward proxy at HTTP level: a Node client, the proxy and servers on loopback, with a
// resolver the test injects. A name that answers with a loopback address and a metadata address is
// refused, and since a server really listens at its loopback address, "zero requests" is observable.
// The last block drives real Chromium and skips without a binary.

import { existsSync, readFileSync } from "node:fs";
import * as http from "node:http";
import * as https from "node:https";
import * as net from "node:net";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright-core";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  installEgressGuard,
  type EgressGuardOptions,
  type GuardableContext,
  type GuardRoute,
  type HostLookup,
} from "../src/egress-guard.js";
import { startEgressProxy, type EgressProxy } from "../src/egress-proxy.js";
import { launchPlaywrightSession, type SessionContextOptions } from "../src/playwright-driver.js";

const tlsDir = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures", "tls");

const NAMES: Record<string, string[]> = {
  "app.test": ["127.0.0.1"],
  "two-addresses.test": ["::1", "127.0.0.1"],
  "refused.test": ["127.0.0.1", "169.254.169.254"],
};
const lookup: HostLookup = (hostname) => {
  const answer = NAMES[hostname];
  return answer
    ? Promise.resolve(answer)
    : Promise.reject(new Error(`getaddrinfo ENOTFOUND ${hostname}`));
};

interface Hit {
  method: string;
  url: string;
  headers: http.IncomingHttpHeaders;
  body: string;
}

const portOf = (server: net.Server): number => (server.address() as net.AddressInfo).port;
const listen = (server: net.Server): Promise<void> =>
  new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const stop = (server: http.Server): Promise<void> =>
  new Promise((resolve) => {
    server.close(() => resolve());
    server.closeAllConnections();
  });

/** The app the browser may reach. */
const appHits: Hit[] = [];
/** The server behind `refused.test`. */
const refusedHits: string[] = [];
let app: http.Server;
let refused: http.Server;

beforeAll(async () => {
  refused = http.createServer((req, res) => {
    refusedHits.push(req.url ?? "");
    res.end("reached");
  });
  refused.on("connection", () => refusedHits.push("connection"));
  await listen(refused);
  app = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const { method = "", url = "", headers } = req;
      appHits.push({ method, url, headers, body: Buffer.concat(chunks).toString("utf8") });
      if (url === "/to-refused") {
        const location = `http://refused.test:${portOf(refused)}/secret?x=1`;
        res.writeHead(302, { location }).end();
      } else if (url === "/to-final") {
        res.writeHead(302, { location: "/final" }).end();
      } else if (url === "/cookies") {
        res.writeHead(201, "Made", ["Set-Cookie", "a=1", "Set-Cookie", "b=2", "X-Case", "Kept"]);
        res.end("made");
      } else {
        res.writeHead(200, { "content-type": "text/html" });
        res.end("<!doctype html><title>App</title><h1>Hello</h1>");
      }
    });
  });
  app.on("upgrade", (req, socket, head) => {
    socket.on("error", () => undefined);
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\n\r\n${req.url} `);
    socket.write(head);
    socket.pipe(socket);
  });
  await listen(app);
});
afterAll(async () => {
  await stop(app);
  await stop(refused);
});
beforeEach(() => {
  appHits.length = 0;
  refusedHits.length = 0;
});

let proxy: EgressProxy | undefined;
afterEach(async () => {
  await proxy?.close();
  proxy = undefined;
  vi.restoreAllMocks();
});

const proxyPort = (p: EgressProxy): number => Number(new URL(p.settings.server).port);
const authOf = (p: EgressProxy): Record<string, string> => ({
  "proxy-authorization": `Basic ${Buffer.from(`${p.settings.username}:${p.settings.password}`).toString("base64")}`,
});

interface Reply {
  status: number;
  reason: string;
  headers: http.IncomingHttpHeaders;
  body: string;
}

/** Send one absolute-form request through `p`, the way a browser sends plain HTTP to a proxy. */
function send(
  p: EgressProxy,
  url: string,
  init: {
    method?: string;
    headers?: Record<string, string>;
    body?: string;
    anonymous?: boolean;
  } = {},
): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: "127.0.0.1",
        port: proxyPort(p),
        method: init.method ?? "GET",
        path: url,
        agent: false,
        headers: {
          host: new URL(url).host,
          ...(init.anonymous ? {} : authOf(p)),
          ...(init.body ? { "content-length": String(Buffer.byteLength(init.body)) } : {}),
          ...init.headers,
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("error", reject);
        res.on("end", () =>
          resolve({
            status: res.statusCode ?? 0,
            reason: res.statusMessage ?? "",
            headers: res.headers,
            body: Buffer.concat(chunks).toString("utf8"),
          }),
        );
      },
    );
    req.on("error", reject);
    req.end(init.body);
  });
}

/** Ask `p` for a tunnel; resolves to the status and, for a 200, the open socket. */
function connect(
  p: EgressProxy,
  authority: string,
  headers: Record<string, string> = authOf(p),
): Promise<{ status: number; headers: http.IncomingHttpHeaders; socket: net.Socket }> {
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: "127.0.0.1",
      port: proxyPort(p),
      method: "CONNECT",
      path: authority,
      agent: false,
      headers,
    });
    req.on("connect", (res, socket: net.Socket) => {
      socket.on("error", () => undefined);
      resolve({ status: res.statusCode ?? 0, headers: res.headers, socket });
    });
    req.on("error", reject);
    req.end();
  });
}

/** Read from `socket` until what arrived contains `text`. */
function readUntil(socket: net.Socket, text: string): Promise<string> {
  return new Promise((resolve, reject) => {
    let seen = "";
    const onData = (c: Buffer): void => {
      seen += c.toString("latin1");
      if (!seen.includes(text)) return;
      socket.off("data", onData);
      resolve(seen);
    };
    socket.on("data", onData);
    socket.on("close", () => reject(new Error(`closed after ${JSON.stringify(seen)}`)));
  });
}

describe("plain HTTP through the proxy", () => {
  it("passes the request on with its own path, headers and body, and without the proxy's", async () => {
    proxy = await startEgressProxy({ lookup });
    const res = await send(proxy, `http://app.test:${portOf(app)}/submit?a=1&b=%20`, {
      method: "POST",
      headers: { "x-page": "yes", "proxy-connection": "keep-alive" },
      body: "hello",
    });
    expect(res.status).toBe(200);
    expect(res.body).toContain("<h1>Hello</h1>");
    expect(appHits).toHaveLength(1);
    const [hit] = appHits;
    expect(hit).toMatchObject({ method: "POST", url: "/submit?a=1&b=%20", body: "hello" });
    expect(hit!.headers.host).toBe(`app.test:${portOf(app)}`);
    expect(hit!.headers["x-page"]).toBe("yes");
    expect(Object.keys(hit!.headers).filter((h) => h.startsWith("proxy-"))).toEqual([]);
  });

  it("returns the status line, repeated headers and body as the server sent them", async () => {
    proxy = await startEgressProxy({ lookup });
    const res = await send(proxy, `http://app.test:${portOf(app)}/cookies`);
    expect(res).toMatchObject({ status: 201, reason: "Made", body: "made" });
    expect(res.headers["set-cookie"]).toEqual(["a=1", "b=2"]);
    expect(res.headers["x-case"]).toBe("Kept");
  });

  it("resolves the name once and moves to the next address when one does not answer", async () => {
    const asked: string[] = [];
    proxy = await startEgressProxy({
      lookup: (h) => {
        asked.push(h);
        return lookup(h);
      },
    });
    // The server listens on 127.0.0.1 only, and the name answers ::1 first.
    const res = await send(proxy, `http://two-addresses.test:${portOf(app)}/`);
    expect(res.status).toBe(200);
    expect(asked).toEqual(["two-addresses.test"]);
  });

  it("returns a redirect to the browser and does not follow it", async () => {
    proxy = await startEgressProxy({ lookup });
    const res = await send(proxy, `http://app.test:${portOf(app)}/to-final`);
    expect(res.status).toBe(302);
    expect(res.headers.location).toBe("/final");
    expect(appHits.map((h) => h.url)).toEqual(["/to-final"]);
  });

  it("answers a refused target with an empty 403 and opens no connection to it", async () => {
    const seen: string[][] = [];
    proxy = await startEgressProxy({ lookup, onBlock: (...args) => seen.push(args) });
    const url = `http://refused.test:${portOf(refused)}/secret`;
    const res = await send(proxy, `${url}?token=abc`);
    expect(res).toMatchObject({ status: 403, body: "" });
    expect(refusedHits).toEqual([]);
    expect(seen).toEqual([
      [
        url,
        "address not allowed",
        "refused.test resolves to 169.254.169.254, a link-local or cloud-metadata address",
      ],
    ]);
  });

  it("refuses a name that does not resolve, and loopback under denyPrivate", async () => {
    const onBlock = vi.fn();
    proxy = await startEgressProxy({ lookup, onBlock, denyPrivate: true });
    expect((await send(proxy, "http://unknown.test/")).status).toBe(403);
    expect((await send(proxy, `http://127.0.0.1:${portOf(app)}/`)).status).toBe(403);
    expect(onBlock).toHaveBeenCalledTimes(2);
    expect(appHits).toEqual([]);
  });

  it("ends the connection when the target does not accept one", async () => {
    const gone = net.createServer();
    await listen(gone);
    const port = portOf(gone);
    await new Promise<void>((resolve) => gone.close(() => resolve()));
    proxy = await startEgressProxy({ lookup });
    await expect(send(proxy, `http://app.test:${port}/`)).rejects.toThrow();
    // The proxy itself keeps serving.
    expect((await send(proxy, `http://app.test:${portOf(app)}/`)).status).toBe(200);
  });

  it("answers a request that is not in absolute form with 400", async () => {
    proxy = await startEgressProxy({ lookup });
    const res = await new Promise<number>((resolve, reject) => {
      http
        .get(
          { host: "127.0.0.1", port: proxyPort(proxy!), path: "/", headers: authOf(proxy!) },
          (r) => {
            r.resume();
            resolve(r.statusCode ?? 0);
          },
        )
        .on("error", reject);
    });
    expect(res).toBe(400);
  });
});

describe("tunnels and WebSockets through the proxy", () => {
  it("tunnels bytes both ways to an allowed host", async () => {
    proxy = await startEgressProxy({ lookup });
    const { status, socket } = await connect(proxy, `app.test:${portOf(app)}`);
    expect(status).toBe(200);
    socket.write("GET /in-tunnel HTTP/1.1\r\nHost: app.test\r\nConnection: close\r\n\r\n");
    expect(await readUntil(socket, "</h1>")).toContain("HTTP/1.1 200");
    expect(appHits.map((h) => h.url)).toEqual(["/in-tunnel"]);
    socket.destroy();
  });

  it("refuses a tunnel to a refused host before connecting, and reports it without a detail", async () => {
    const seen: string[] = [];
    proxy = await startEgressProxy({
      lookup,
      onBlock: (url, reason) => seen.push(`${url} ${reason}`),
    });
    const { status } = await connect(proxy, `refused.test:${portOf(refused)}`);
    expect(status).toBe(403);
    expect(refusedHits).toEqual([]);
    expect(seen).toEqual([`https://refused.test:${portOf(refused)}/ address not allowed`]);
  });

  it("answers 400 to a malformed authority and 502 to a target that gives no connection", async () => {
    proxy = await startEgressProxy({ lookup }, { connectTimeoutMs: 50 });
    expect((await connect(proxy, "app.test")).status).toBe(400);
    // A documentation address: nothing answers there, or the machine has no route to it.
    expect((await connect(proxy, "192.0.2.1:443")).status).toBe(502);
  });

  it("relays a WebSocket upgrade over plain HTTP", async () => {
    proxy = await startEgressProxy({ lookup });
    const socket = net.connect(proxyPort(proxy), "127.0.0.1");
    const auth = authOf(proxy)["proxy-authorization"];
    socket.write(
      `GET ws://app.test:${portOf(app)}/live?x=1 HTTP/1.1\r\nHost: app.test\r\n` +
        `Proxy-Authorization: ${auth}\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\nping`,
    );
    const seen = await readUntil(socket, "ping");
    expect(seen).toContain("HTTP/1.1 101");
    expect(seen).toContain("/live?x=1");
    socket.destroy();
  });

  it("closes a tunnel that carries no data for the idle limit", async () => {
    proxy = await startEgressProxy({ lookup }, { idleTimeoutMs: 50 });
    const { status, socket } = await connect(proxy, `app.test:${portOf(app)}`);
    expect(status).toBe(200);
    socket.resume();
    await new Promise<void>((resolve) => socket.on("close", () => resolve()));
  });
});

describe("who may use the proxy", () => {
  it("asks for the session's credentials on requests and tunnels", async () => {
    proxy = await startEgressProxy({ lookup });
    const res = await send(proxy, `http://app.test:${portOf(app)}/`, { anonymous: true });
    expect(res.status).toBe(407);
    expect(res.headers["proxy-authenticate"]).toBe('Basic realm="docsxai"');
    const wrong = {
      "proxy-authorization": `Basic ${Buffer.from("docsxai:no").toString("base64")}`,
    };
    const tunnel = await connect(proxy, `app.test:${portOf(app)}`, wrong);
    expect(tunnel.status).toBe(407);
    expect(tunnel.headers["proxy-authenticate"]).toBe('Basic realm="docsxai"');
    expect(appHits).toEqual([]);
  });

  it("makes new credentials for each session", async () => {
    proxy = await startEgressProxy({ lookup });
    const other = await startEgressProxy({ lookup });
    try {
      expect(proxy.settings.password).toMatch(/^[\w-]{32}$/);
      expect(other.settings.password).not.toBe(proxy.settings.password);
      const url = `http://app.test:${portOf(app)}/`;
      expect((await send(other, url)).status).toBe(200);
      const borrowed = await send(other, url, { anonymous: true, headers: authOf(proxy) });
      expect(borrowed.status).toBe(407);
    } finally {
      await other.close();
    }
  });

  it("drops open connections and stops listening on close", async () => {
    const own = await startEgressProxy({ lookup });
    const { socket } = await connect(own, `app.test:${portOf(app)}`);
    const dropped = new Promise<void>((resolve) => socket.on("close", () => resolve()));
    socket.resume();
    await own.close();
    await dropped;
    await expect(send(own, `http://app.test:${portOf(app)}/`)).rejects.toThrow(/ECONNREFUSED/);
    await own.close(); // a second close is harmless
  });
});

describe("the route and the proxy together", () => {
  /**
   * Navigate the way Playwright and Chromium do: the route handler sees the first URL only, and
   * every request it lets through, redirect hops included, goes through the proxy.
   */
  async function navigate(start: string, guard: EgressGuardOptions): Promise<string[]> {
    let handler: ((route: GuardRoute) => Promise<void>) | undefined;
    const context: GuardableContext = {
      route: (_pattern, h) => {
        handler = h;
        return Promise.resolve();
      },
      routeWebSocket: () => Promise.resolve(),
    };
    await installEgressGuard(context, guard);
    proxy = await startEgressProxy(guard);
    let outcome = "unanswered";
    await handler!({
      request: () => ({ url: () => start }),
      abort: (code) => {
        outcome = `abort:${code}`;
        return Promise.resolve();
      },
      continue: () => {
        outcome = "continue";
        return Promise.resolve();
      },
    });
    if (outcome !== "continue") return [`${outcome} ${start}`];
    const log: string[] = [];
    let url = start;
    for (let hop = 0; hop < 5; hop++) {
      const res = await send(proxy, url);
      log.push(`${res.status} ${url}`);
      if (res.status < 300 || res.status >= 400 || !res.headers.location) break;
      url = new URL(res.headers.location, url).href;
    }
    return log;
  }

  it("refuses a redirect hop to a refused address, which gets no request", async () => {
    const blocked: string[] = [];
    const log = await navigate(`http://app.test:${portOf(app)}/to-refused`, {
      lookup,
      onBlock: (url, reason) => blocked.push(`${url} ${reason}`),
    });
    expect(log).toEqual([
      `302 http://app.test:${portOf(app)}/to-refused`,
      `403 http://refused.test:${portOf(refused)}/secret?x=1`,
    ]);
    expect(refusedHits).toEqual([]);
    expect(blocked).toEqual([`http://refused.test:${portOf(refused)}/secret address not allowed`]);
  });

  it("follows a redirect that stays on the allowed host", async () => {
    const log = await navigate(`http://app.test:${portOf(app)}/to-final`, { lookup });
    expect(log).toEqual([
      `302 http://app.test:${portOf(app)}/to-final`,
      `200 http://app.test:${portOf(app)}/final`,
    ]);
  });

  it("aborts a refused first URL in the route, and reports it once", async () => {
    const onBlock = vi.fn();
    const url = `http://refused.test:${portOf(refused)}/`;
    expect(await navigate(url, { lookup, onBlock })).toEqual([`abort:blockedbyclient ${url}`]);
    expect(onBlock).toHaveBeenCalledTimes(1);
    expect(refusedHits).toEqual([]);
  });

  it("prints one generic stderr line for a target the browser asks for twice", async () => {
    const write = vi.spyOn(process.stderr, "write").mockReturnValue(true);
    proxy = await startEgressProxy({ lookup });
    const target = `refused.test:${portOf(refused)}`;
    await connect(proxy, target);
    await connect(proxy, target);
    expect(write.mock.calls.map((c) => String(c[0]))).toEqual([
      `egress-guard: blocked https://${target}/: address not allowed\n`,
    ]);
  });
});

describe("launchPlaywrightSession with the guard", () => {
  const isListening = (server: string): Promise<boolean> =>
    new Promise((resolve) => {
      const socket = net.connect(Number(new URL(server).port), "127.0.0.1");
      socket.on("connect", () => {
        socket.destroy();
        resolve(true);
      });
      socket.on("error", () => resolve(false));
    });

  type Launch = { proxy?: EgressProxy["settings"] };

  /** Launch with a stub for Chromium; returns the launch options and whether the proxy was up then. */
  async function launchWith(
    opts: Parameters<typeof launchPlaywrightSession>[0],
    browser: () => Promise<unknown>,
  ): Promise<{ launch: Launch; upAtLaunch: boolean; error: Error }> {
    let launch: Launch = {};
    let upAtLaunch = false;
    vi.spyOn(chromium, "launch").mockImplementation(async (o) => {
      launch = o as Launch;
      upAtLaunch = launch.proxy ? await isListening(launch.proxy.server) : false;
      return (await browser()) as never;
    });
    const error = await launchPlaywrightSession(opts).then(
      () => new Error("expected a failure"),
      (e: Error) => e,
    );
    return { launch, upAtLaunch, error };
  }
  const noBrowser = (): Promise<unknown> => Promise.reject(new Error("no binary"));
  const noContext = (): Promise<unknown> =>
    Promise.resolve({
      newContext: () => Promise.reject(new Error("no context")),
      close: () => Promise.resolve(),
    });

  it.each([
    ["the browser does not start", noBrowser, "no binary"],
    ["the context cannot be made", noContext, "no context"],
  ])("starts a proxy for the browser and closes it when %s", async (_when, browser, message) => {
    const r = await launchWith({ egressGuard: { lookup } }, browser);
    expect(r.error.message).toBe(message);
    expect(r.launch.proxy).toMatchObject({ bypass: "<-loopback>", username: "docsxai" });
    expect(r.upAtLaunch).toBe(true);
    expect(await isListening(r.launch.proxy!.server)).toBe(false);
  });

  it("keeps the proxy's credentials apart from a session's HTTP credentials", async () => {
    const httpCredentials = { username: "u", password: "p", origin: "https://app.test" };
    let seen: Record<string, unknown> = {};
    const r = await launchWith(
      { egressGuard: { lookup }, contextOptions: { httpCredentials } },
      () =>
        Promise.resolve({
          newContext: (o: Record<string, unknown>) => {
            seen = o;
            return Promise.reject(new Error("no context"));
          },
          close: () => Promise.resolve(),
        }),
    );
    expect(seen.httpCredentials).toEqual(httpCredentials);
    expect(r.launch.proxy).toMatchObject({
      username: "docsxai",
      password: expect.stringMatching(/^[\w-]{32}$/),
    });
  });

  it("passes no proxy without the guard", async () => {
    vi.stubEnv("DOCSX_EGRESS_GUARD", "");
    try {
      const r = await launchWith({}, noBrowser);
      expect(r.launch).toEqual({ headless: true });
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

let chromiumAvailable = false;
try {
  chromiumAvailable = existsSync(chromium.executablePath());
} catch {
  chromiumAvailable = false;
}

describe.skipIf(!chromiumAvailable)("keystone, the guard in a real browser", () => {
  const open = (egressGuard?: EgressGuardOptions, contextOptions?: SessionContextOptions) =>
    launchPlaywrightSession({
      ...(contextOptions ? { contextOptions } : {}),
      ignoreHTTPSErrors: true,
      environment: { viewport: { width: 400, height: 300 } },
      ...(egressGuard ? { egressGuard } : {}),
    });

  it("shows a localhost page with the same pixels as without the guard", async () => {
    vi.stubEnv("DOCSX_EGRESS_GUARD", "");
    const shots: Buffer[] = [];
    try {
      for (const guard of [undefined, {}]) {
        const session = await open(guard);
        try {
          await session.page.goto(`http://localhost:${portOf(app)}/`);
          shots.push(await session.page.screenshot());
        } finally {
          await session.close();
        }
      }
    } finally {
      vi.unstubAllEnvs();
    }
    expect(shots[0]!.equals(shots[1]!)).toBe(true);
  });

  it("answers a site's challenge with the session's credentials and never the proxy's", async () => {
    const given: Array<string | undefined> = [];
    const gated = http.createServer((req, res) => {
      given.push(req.headers.authorization);
      if (req.headers.authorization) res.end("<h1>In</h1>");
      else res.writeHead(401, { "www-authenticate": "Basic" }).end("<h1>Out</h1>");
    });
    await listen(gated);
    const origin = `http://app.test:${portOf(gated)}`;
    try {
      for (const [login, heading] of [
        [{ httpCredentials: { username: "u", password: "p", origin } }, "In"],
        [undefined, "Out"],
      ] as const) {
        given.length = 0;
        const session = await open({ lookup }, login);
        try {
          await session.page.goto(origin);
          expect(await session.page.textContent("h1")).toBe(heading);
        } finally {
          await session.close();
        }
        const sent = new Set(given.filter((a) => a !== undefined));
        const own = `Basic ${Buffer.from("u:p").toString("base64")}`;
        expect([...sent]).toEqual(login ? [own] : []);
      }
    } finally {
      await stop(gated);
    }
  });

  it("loads an https page through a tunnel", async () => {
    const secure = https.createServer(
      {
        key: readFileSync(path.join(tlsDir, "test-only-server.key")),
        cert: readFileSync(path.join(tlsDir, "test-only-server.pem")),
      },
      (_req, res) => res.writeHead(200, { "content-type": "text/html" }).end("<h1>Secure</h1>"),
    );
    await listen(secure);
    const session = await open({ lookup });
    try {
      await session.page.goto(`https://app.test:${portOf(secure)}/`);
      expect(await session.page.textContent("h1")).toBe("Secure");
    } finally {
      await session.close();
      await new Promise<void>((resolve) => {
        secure.close(() => resolve());
        secure.closeAllConnections();
      });
    }
  });

  it("sends nothing to a refused address that an allowed page redirects to", async () => {
    const blocked: string[] = [];
    const session = await open({ lookup, onBlock: (url) => blocked.push(url) });
    try {
      await session.page.goto(`http://app.test:${portOf(app)}/to-refused`).catch(() => undefined);
    } finally {
      await session.close();
    }
    expect(appHits.map((h) => h.url)).toContain("/to-refused");
    expect(refusedHits).toEqual([]);
    expect(blocked).toContain(`http://refused.test:${portOf(refused)}/secret`);
  });
});
