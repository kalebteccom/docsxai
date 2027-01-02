// Forward proxy behind the request guard (`egress-guard.ts`). A browser the engine launches with the
// guard on sends every connection through it: first requests, redirect hops, subresources and
// WebSockets, loopback included. For each one the proxy resolves the name once, checks every address
// with the guard's rules and connects to a checked address itself. It follows no redirect.
//
// It listens on 127.0.0.1 on a free port for the life of one browser session and asks for a user
// name and password made for that session (off with `credentials: false`). Chromium's tunnels (`CONNECT`, for https and WebSockets)
// carry bytes it does not read; plain HTTP requests are passed on with their end-to-end headers.
//
// An unreachable target ends the connection, so the browser reports a network error as it would
// without a proxy. A refused target gets an empty 403.

import { randomBytes, timingSafeEqual } from "node:crypto";
import * as http from "node:http";
import * as net from "node:net";
import type { Duplex } from "node:stream";
import {
  admitTarget,
  printableUrl,
  reportRefusal,
  type EgressGuardOptions,
} from "./egress-guard.js";

/** Default longest wait for a connection to a target. */
export const CONNECT_TIMEOUT_MS = 30_000;
/** Default longest time a connection may carry no data. */
export const IDLE_TIMEOUT_MS = 300_000;
/** How long one address of several gets before the next is tried. */
const ATTEMPT_TIMEOUT_MS = 1000;
/** Node's own limit is 16 KiB, less than a browser with many cookies sends. */
const MAX_HEADER_BYTES = 256 * 1024;

export interface EgressProxyOptions {
  /** Ask for a per-session user name and password. Default true. */
  credentials?: boolean;
  /** Default {@link CONNECT_TIMEOUT_MS}. */
  connectTimeoutMs?: number;
  /** Default {@link IDLE_TIMEOUT_MS}. */
  idleTimeoutMs?: number;
}

export interface EgressProxy {
  /** Playwright's `proxy` launch option. `<-loopback>` sends loopback and link-local hosts here too. */
  settings: { server: string; bypass: string; username?: string; password?: string };
  /** Drop every connection and stop listening. */
  close(): Promise<void>;
}

/** Headers that belong to one connection and are not passed on. */
const HOP_BY_HOP = new Set([
  "connection",
  "expect",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "proxy-connection",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
]);

/** `raw` (Node's flat name, value list) as pairs. */
function headerPairs(raw: string[]): Array<[string, string]> {
  const pairs: Array<[string, string]> = [];
  for (let i = 0; i + 1 < raw.length; i += 2) pairs.push([raw[i]!, raw[i + 1]!]);
  return pairs;
}

/** The pairs that are not hop-by-hop, in their order; a `Connection` header can name more of those. */
function endToEnd(raw: string[]): Array<[string, string]> {
  const pairs = headerPairs(raw);
  const named = pairs
    .filter(([name]) => name.toLowerCase() === "connection")
    .flatMap(([, value]) => value.split(",").map((v) => v.trim().toLowerCase()));
  const dropped = new Set([...HOP_BY_HOP, ...named]);
  return pairs.filter(([name]) => !dropped.has(name.toLowerCase()));
}

/** Headers for `http.request`, with `Host` set from the URL and repeated names kept as a list. */
function requestHeaders(raw: string[], host: string): Record<string, string | string[]> {
  const out = new Map<string, { name: string; values: string[] }>([
    ["host", { name: "Host", values: [host] }],
  ]);
  for (const [name, value] of endToEnd(raw)) {
    const key = name.toLowerCase();
    if (key === "host") continue;
    const seen = out.get(key);
    if (seen) seen.values.push(value);
    else out.set(key, { name, values: [value] });
  }
  return Object.fromEntries(
    [...out.values()].map((h) => [h.name, h.values.length === 1 ? h.values[0]! : h.values]),
  );
}

interface Target {
  url: URL;
  /** Path and query as the browser wrote them. */
  path: string;
}

/** The target of a request line in absolute form (`GET http://host/path`), or null. */
function absoluteTarget(raw: string | undefined): Target | null {
  const m = /^(?:http|ws):\/\/[^/?#]+(.*)$/i.exec(raw ?? "");
  if (!m) return null;
  try {
    const url = new URL(raw!);
    const rest = m[1]!;
    return { url, path: rest.startsWith("/") ? rest : `/${rest}` };
  } catch {
    return null;
  }
}

/** The target of a `CONNECT host:port` request as an https URL, or null. */
function tunnelTarget(authority: string | undefined): URL | null {
  if (!authority || !/^[^/?#@\\]+:\d+$/.test(authority)) return null;
  try {
    return new URL(`https://${authority}/`);
  } catch {
    return null;
  }
}

/** A `lookup` for `net.connect` that answers with the addresses already checked. */
function fixedLookup(addresses: string[]): net.LookupFunction {
  const answers = addresses.map((address) => ({ address, family: net.isIP(address) }));
  return (_hostname, options, callback) => {
    if (options.all) callback(null, answers);
    else callback(null, answers[0]!.address, answers[0]!.family);
  };
}

/** Write a bodiless response on a raw socket and end it. */
function answer(client: Duplex, status: number, extra = ""): void {
  if (client.destroyed) return;
  const reason = http.STATUS_CODES[status] ?? "";
  client.end(
    `HTTP/1.1 ${status} ${reason}\r\n${extra}Content-Length: 0\r\nConnection: close\r\n\r\n`,
  );
}

const CHALLENGE = 'Basic realm="docsxai"';

/** Copy bytes both ways; when one side closes, so does the other. */
function splice(client: Duplex, upstream: net.Socket): void {
  client.on("close", () => upstream.destroy());
  upstream.on("close", () => client.destroy());
  client.pipe(upstream);
  upstream.pipe(client);
}

/** Start a proxy that lets through what `guard` allows. Close it with the browser it serves. */
export async function startEgressProxy(
  guard: EgressGuardOptions,
  opts: EgressProxyOptions = {},
): Promise<EgressProxy> {
  const connectTimeoutMs = opts.connectTimeoutMs ?? CONNECT_TIMEOUT_MS;
  const idleTimeoutMs = opts.idleTimeoutMs ?? IDLE_TIMEOUT_MS;
  const login =
    opts.credentials === false
      ? undefined
      : { username: "docsxai", password: randomBytes(24).toString("base64url") };
  const expected =
    login &&
    Buffer.from(
      `Basic ${Buffer.from(`${login.username}:${login.password}`).toString("base64")}`,
      "latin1",
    );
  const sockets = new Set<net.Socket>();
  const reported = new Set<string>();
  let closed = false;

  /** Keep `socket` for `close()` and give it an error listener; its `close` event does the rest. */
  const track = (socket: net.Socket): net.Socket => {
    sockets.add(socket);
    socket.on("error", () => undefined);
    socket.on("close", () => sockets.delete(socket));
    return socket;
  };

  const authorized = (req: http.IncomingMessage): boolean => {
    if (!expected) return true;
    const given = Buffer.from(req.headers["proxy-authorization"] ?? "", "latin1");
    return given.length === expected.length && timingSafeEqual(given, expected);
  };

  // A browser can open several connections for one request (a preconnect, a retry), so each
  // address is reported once per session.
  const admit = (url: URL): Promise<string[] | null> =>
    admitTarget(url.href, guard, (g, rawUrl, detail) => {
      const key = printableUrl(rawUrl);
      if (reported.has(key)) return;
      reported.add(key);
      reportRefusal(g, rawUrl, detail);
    });

  /** Connect to one of `addresses`; rejects when none answers in time or the proxy is closed. */
  const dial = (addresses: string[], port: number): Promise<net.Socket> =>
    new Promise((resolve, reject) => {
      if (closed) {
        reject(new Error("the proxy is closed"));
        return;
      }
      const socket = track(
        net.connect({
          host: "checked-address.invalid", // never resolved: `lookup` has the answer
          port,
          lookup: fixedLookup(addresses),
          autoSelectFamily: addresses.length > 1,
          autoSelectFamilyAttemptTimeout: ATTEMPT_TIMEOUT_MS,
        }),
      );
      const timer = setTimeout(() => socket.destroy(), connectTimeoutMs);
      const failed = (): void => {
        clearTimeout(timer);
        reject(new Error("the target did not answer"));
      };
      socket.once("close", failed);
      socket.once("connect", () => {
        clearTimeout(timer);
        socket.off("close", failed);
        socket.setTimeout(idleTimeoutMs, () => socket.destroy());
        resolve(socket);
      });
    });

  const forward = async (req: http.IncomingMessage, res: http.ServerResponse): Promise<void> => {
    const refuse = (status: number): void => {
      req.resume();
      res.writeHead(status, {
        ...(status === 407 ? { "Proxy-Authenticate": CHALLENGE } : {}),
        "Content-Length": "0",
        Connection: "close",
      });
      res.end();
    };
    if (!authorized(req)) return refuse(407);
    const target = absoluteTarget(req.url);
    if (!target) return refuse(400);
    const addresses = await admit(target.url);
    if (!addresses) return refuse(403);
    const socket = await dial(addresses, Number(target.url.port || 80));
    if (res.destroyed) {
      socket.destroy();
      return;
    }
    res.on("close", () => socket.destroy());
    const upstream = http.request({
      method: req.method ?? "GET",
      path: target.path,
      headers: requestHeaders(req.rawHeaders, target.url.host),
      maxHeaderSize: MAX_HEADER_BYTES,
      createConnection: () => socket,
    });
    upstream.on("error", () => res.destroy());
    upstream.on("close", () => {
      if (!res.headersSent) res.destroy();
    });
    upstream.on("response", (reply) => {
      reply.on("error", () => res.destroy());
      try {
        res.sendDate = false;
        res.writeHead(
          reply.statusCode ?? 502,
          reply.statusMessage,
          endToEnd(reply.rawHeaders).flat(),
        );
        reply.pipe(res);
      } catch {
        res.destroy(); // a header or status text Node will not write
      }
    });
    req.pipe(upstream);
  };

  /** Shared start of `CONNECT` and `Upgrade`: check, connect, and answer a failure. */
  const openFor = async (
    req: http.IncomingMessage,
    client: Duplex,
    url: URL | undefined | null,
    defaultPort: number,
  ): Promise<net.Socket | null> => {
    if (!authorized(req)) {
      answer(client, 407, `Proxy-Authenticate: ${CHALLENGE}\r\n`);
      return null;
    }
    if (!url) {
      answer(client, 400);
      return null;
    }
    const addresses = await admit(url);
    if (!addresses) {
      answer(client, 403);
      return null;
    }
    const upstream = await dial(addresses, Number(url.port || defaultPort)).catch(() => null);
    if (!upstream) answer(client, 502);
    else if (client.destroyed) upstream.destroy();
    else return upstream;
    return null;
  };

  const tunnel = async (req: http.IncomingMessage, client: Duplex, head: Buffer): Promise<void> => {
    const upstream = await openFor(req, client, tunnelTarget(req.url), 443);
    if (!upstream) return;
    client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
    if (head.length > 0) upstream.write(head);
    splice(client, upstream);
  };

  const upgrade = async (
    req: http.IncomingMessage,
    client: Duplex,
    head: Buffer,
  ): Promise<void> => {
    const target = absoluteTarget(req.url);
    const upstream = await openFor(req, client, target?.url, 80);
    if (!upstream || !target) return;
    const lines = headerPairs(req.rawHeaders)
      .filter(([name]) => !/^(?:host|proxy-.*)$/i.test(name))
      .map(([name, value]) => `${name}: ${value}\r\n`);
    upstream.write(
      `${req.method ?? "GET"} ${target.path} HTTP/1.1\r\nHost: ${target.url.host}\r\n${lines.join("")}\r\n`,
      "latin1",
    );
    if (head.length > 0) upstream.write(head);
    splice(client, upstream);
  };

  const server = http.createServer(
    { maxHeaderSize: MAX_HEADER_BYTES, keepAliveTimeout: idleTimeoutMs },
    (req, res) => {
      forward(req, res).catch(() => res.destroy());
    },
  );
  server.on("connection", track);
  server.on("clientError", (_e, socket) => socket.destroy());
  server.on("connect", (req, client, head) => {
    tunnel(req, client, head).catch(() => client.destroy());
  });
  server.on("upgrade", (req, client, head) => {
    upgrade(req, client, head).catch(() => client.destroy());
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", reject);
      resolve();
    });
  });
  server.on("error", () => undefined);
  const { port } = server.address() as net.AddressInfo;

  return {
    settings: { server: `http://127.0.0.1:${port}`, bypass: "<-loopback>", ...login },
    close: () =>
      new Promise((resolve) => {
        closed = true;
        server.close(() => resolve());
        for (const socket of sockets) socket.destroy();
      }),
  };
}
