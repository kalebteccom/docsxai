// Request options shared by every call to the docsxai backend: a deadline that covers the response
// body, and no redirects, so the address the operator configured is the one that gets the request.

import { BackendClientError } from "./backend-client-contracts.js";

/** Deadline of an API call, response body included. */
export const API_TIMEOUT_MS = 30_000;
/** Deadline of a blob transfer. */
export const BLOB_TIMEOUT_MS = 120_000;

export function requestLimits(timeoutMs = API_TIMEOUT_MS): {
  redirect: "error";
  signal: AbortSignal;
} {
  return { redirect: "error", signal: AbortSignal.timeout(timeoutMs) };
}

/** True for the error `AbortSignal.timeout` ends a fetch or a body read with. */
export function isFetchTimeout(e: unknown): boolean {
  return e instanceof DOMException && e.name === "TimeoutError";
}

/** The JSON body of `res`; `what` names the call in the error for a body that is not JSON. */
export async function readJsonBody<T>(what: string, res: Response): Promise<T> {
  try {
    return (await res.json()) as T;
  } catch (e) {
    if (isFetchTimeout(e)) throw e;
    throw new BackendClientError(`${what} returned invalid JSON`, res.status);
  }
}
