// The Host check of a server that runs without a token on a loopback address: such a server answers
// only requests addressed to a loopback name or address, whatever the port.

import type { AddressInfo } from "node:net";
import { parseIpv4 } from "./address-class.js";

const isLoopbackHostname = (host: string): boolean =>
  host === "localhost" || host === "::1" || parseIpv4(host)?.[0] === 127;

/** True when a Host header is `localhost`, `127.0.0.0/8` or `[::1]`, with or without a port. */
export function isLoopbackHostHeader(header: string | undefined): boolean {
  if (header === undefined || /[\s/?#@\\]/.test(header)) return false;
  let hostname: string;
  try {
    hostname = new URL(`http://${header}`).hostname;
  } catch {
    return false;
  }
  return isLoopbackHostname(hostname.replace(/^\[|\]$/g, ""));
}

/** True when `address` (from `server.address()`) is a loopback address. */
export function isLoopbackBind(address: AddressInfo | string | null): boolean {
  return typeof address === "object" && address !== null && isLoopbackHostname(address.address);
}
