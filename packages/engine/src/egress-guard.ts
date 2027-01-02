// Opt-in request guard for the browser a run drives. With `DOCSX_EGRESS_GUARD=1` (or an explicit
// `egressGuard` option on `launchPlaywrightSession`) the requests the page makes are checked before
// they leave. A request whose host is, or resolves to, a link-local or cloud-metadata address is
// refused; with `DOCSX_EGRESS_DENY_PRIVATE=1` loopback, RFC 1918, CGNAT and unique-local addresses
// are refused too. A lookup that fails or returns nothing refuses the request.
//
// The check runs in two places:
//   - Here, in a Playwright route, which aborts the request cleanly. Playwright calls a route
//     handler for the first URL of a request only, not for the redirects it leads to. WebSocket
//     connections go through the same check (`routeWebSocket`).
//   - In the forward proxy of `egress-proxy.ts`, which a browser launched by the engine uses for
//     every connection, redirect hops included. It connects to the address it checked.
// A browser attached over CDP has no such proxy, so only the route applies there, and the browser
// resolves the name again when it connects.
//
// What the run's output says is generic ("address not allowed"): the resolved address stays in the
// `detail` argument of `onBlock`, which nothing writes to stderr. This module has no Playwright
// import: the driver hands it a context.

import { lookup as dnsLookup } from "node:dns/promises";
import { hostProblem, parseIpv4, parseIpv6 } from "./address-class.js";

export const EGRESS_GUARD_ENV = "DOCSX_EGRESS_GUARD";
export const EGRESS_DENY_PRIVATE_ENV = "DOCSX_EGRESS_DENY_PRIVATE";

/** Resolves a hostname to every address it has. */
export type HostLookup = (hostname: string) => Promise<string[]>;

export interface EgressGuardOptions {
  /** Also refuse loopback, private-network and unique-local addresses. Default false. */
  denyPrivate?: boolean;
  /** Hostname resolver; tests inject one. Default: `dns.lookup` returning all addresses. */
  lookup?: HostLookup;
  /** Longest a lookup may take before the request is refused. Default {@link LOOKUP_TIMEOUT_MS}. */
  lookupTimeoutMs?: number;
  /**
   * Told about each refused request: the URL without userinfo, query or fragment, the generic
   * reason, and the detail (host and resolved address) that must not reach a tenant.
   */
  onBlock?: (url: string, reason: string, detail: string) => void;
}

/** True for `1`, `true` and `yes` in any case. */
export function envFlagOn(value: string | undefined): boolean {
  return value !== undefined && /^(?:1|true|yes)$/i.test(value.trim());
}

/** True for `0`, `false` and `no` in any case, the spellings that say off on purpose. */
export function envFlagOff(value: string | undefined): boolean {
  return value !== undefined && /^(?:0|false|no)$/i.test(value.trim());
}

/** The guard `env` asks for, or undefined when `DOCSX_EGRESS_GUARD` is not on. */
export function egressGuardFromEnv(env: NodeJS.ProcessEnv): EgressGuardOptions | undefined {
  if (!envFlagOn(env[EGRESS_GUARD_ENV])) return undefined;
  return { denyPrivate: envFlagOn(env[EGRESS_DENY_PRIVATE_ENV]) };
}

/** An explicit option wins; otherwise the process environment decides. */
export function resolveEgressGuard(
  explicit: EgressGuardOptions | undefined,
  env: NodeJS.ProcessEnv = process.env,
): EgressGuardOptions | undefined {
  return explicit ?? egressGuardFromEnv(env);
}

/** Default longest wait for a hostname lookup. */
export const LOOKUP_TIMEOUT_MS = 5000;

/** `work`, or a rejection once `ms` have passed. */
function withDeadline<T>(work: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`timed out after ${ms} ms`)), ms);
  });
  return Promise.race([work, deadline]).finally(() => clearTimeout(timer));
}

const defaultLookup: HostLookup = async (hostname) =>
  (await dnsLookup(hostname, { all: true, verbatim: true })).map((a) => a.address);

/** Schemes that never leave the browser. */
const INERT_SCHEMES = new Set(["data:", "blob:", "about:"]);
const NETWORK_SCHEMES = new Set(["http:", "https:", "ws:", "wss:"]);

/** The addresses a request may connect to (none for a scheme that stays in the browser), or why it is refused. */
export type TargetCheck = { problem: null; addresses: string[] } | { problem: string };

/** Why a request to `rawUrl` must not go out, or null when it may. */
export async function requestProblem(
  rawUrl: string,
  opts: EgressGuardOptions = {},
): Promise<string | null> {
  return (await checkTarget(rawUrl, opts)).problem;
}

/** Resolve the host of `rawUrl` once and check every address it has. */
export async function checkTarget(
  rawUrl: string,
  opts: EgressGuardOptions = {},
): Promise<TargetCheck> {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    return { problem: "the URL does not parse" };
  }
  if (INERT_SCHEMES.has(url.protocol)) return { problem: null, addresses: [] };
  if (!NETWORK_SCHEMES.has(url.protocol)) {
    return { problem: `the ${url.protocol} scheme is not allowed` };
  }
  const denyPrivate = opts.denyPrivate === true;
  const host = url.hostname.replace(/\.+$/, "");
  const direct = hostProblem(host, denyPrivate);
  if (direct) return { problem: `${host} is a ${direct} address` };
  if (parseIpv4(host) || parseIpv6(host)) {
    return { problem: null, addresses: [host.replace(/^\[|\]$/g, "")] };
  }
  let addresses: string[];
  try {
    const pending = Promise.resolve().then(() => (opts.lookup ?? defaultLookup)(host));
    addresses = await withDeadline(pending, opts.lookupTimeoutMs ?? LOOKUP_TIMEOUT_MS);
  } catch (e) {
    return { problem: `${host} did not resolve (${(e as Error).message}), refused` };
  }
  if (addresses.length === 0) return { problem: `${host} resolved to no address, refused` };
  for (const address of addresses) {
    const problem = hostProblem(address, denyPrivate);
    if (problem) return { problem: `${host} resolves to ${address}, a ${problem} address` };
  }
  return { problem: null, addresses };
}

/** The part of a Playwright `Route` the guard uses. */
export interface GuardRoute {
  request(): { url(): string };
  abort(errorCode?: string): Promise<void>;
  continue(): Promise<void>;
}

/** The part of a Playwright `WebSocketRoute` the guard uses. */
export interface GuardWebSocket {
  url(): string;
  close(): Promise<void>;
  connectToServer(): unknown;
}

/** The part of a Playwright `BrowserContext` the guard uses. */
export interface GuardableContext {
  route(url: RegExp, handler: (route: GuardRoute) => Promise<void>): Promise<void>;
  routeWebSocket(url: RegExp, handler: (ws: GuardWebSocket) => Promise<void>): Promise<void>;
}

/** Context options a guarded context needs: a service worker's own fetches are not routed. */
export function egressContextOptions(guard: EgressGuardOptions | undefined): {
  serviceWorkers?: "block";
} {
  return guard ? { serviceWorkers: "block" } : {};
}

/** What the run's output says about a refused request. */
export const BLOCKED_REASON = "address not allowed";

/** `rawUrl` without userinfo, query and fragment, safe to print. */
export function printableUrl(rawUrl: string): string {
  try {
    const url = new URL(rawUrl);
    url.username = "";
    url.password = "";
    url.search = "";
    url.hash = "";
    return url.href;
  } catch {
    return "<unparseable URL>";
  }
}

/** Tell `onBlock` about a refused request, or print the generic line when there is none. */
export function reportRefusal(guard: EgressGuardOptions, rawUrl: string, detail: string): void {
  const shown = printableUrl(rawUrl);
  if (guard.onBlock) guard.onBlock(shown, BLOCKED_REASON, detail);
  else process.stderr.write(`egress-guard: blocked ${shown}: ${BLOCKED_REASON}\n`);
}

/**
 * The addresses a request to `rawUrl` may connect to, or null when it is refused. A refusal goes to
 * `report`. A check that fails refuses.
 */
export async function admitTarget(
  rawUrl: string,
  guard: EgressGuardOptions,
  report: typeof reportRefusal = reportRefusal,
): Promise<string[] | null> {
  const check = await checkTarget(rawUrl, guard).catch((e: unknown): TargetCheck => ({
    problem: `the check failed (${(e as Error).message}), refused`,
  }));
  if (check.problem === null) return check.addresses;
  report(guard, rawUrl, check.problem);
  return null;
}

/** Route every request and WebSocket of `context` through {@link requestProblem}; a no-op without a guard. */
export async function installEgressGuard(
  context: GuardableContext,
  guard: EgressGuardOptions | undefined,
): Promise<void> {
  if (!guard) return;
  await context.route(/.*/, async (route) => {
    if ((await admitTarget(route.request().url(), guard)) !== null) {
      return route.continue().catch(() => undefined);
    }
    return route.abort("blockedbyclient").catch(() => undefined);
  });
  await context.routeWebSocket(/.*/, async (ws) => {
    if ((await admitTarget(ws.url(), guard)) !== null) ws.connectToServer();
    else await ws.close().catch(() => undefined);
  });
}
