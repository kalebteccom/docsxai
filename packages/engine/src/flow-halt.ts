// Halt vocabulary of the runtime: the error a halted flow throws and the one-line cause inferred
// from a driver error. Leaf module: `flow-runtime.ts` and its step helpers all import it, it
// imports none of them.

export class FlowExecutionError extends Error {
  constructor(
    message: string,
    readonly stepId: string,
    readonly cause?: unknown,
    /** Id of the matrix variant that halted; absent for a flow without a `matrix`. */
    readonly variant?: string,
  ) {
    super(message);
    this.name = "FlowExecutionError";
  }
}

/**
 * A redaction could not be measured, so no screenshot was taken. A driver throws it from
 * `screenshot`, and the runtime halts the step: unlike other capture problems it is not skipped.
 */
export class RedactionError extends Error {
  constructor(
    message: string,
    readonly cause?: unknown,
  ) {
    super(message);
    this.name = "RedactionError";
  }
}

/**
 * Best-effort 1-line cause extracted from a Playwright actionability log (or similar driver
 * error). Returns undefined when nothing matches, keeps the halt message short rather than
 * guessing. Surfaced as a `[cause]` prefix on the halt message so the agent doesn't have to
 * scan the multi-line actionability log.
 */
export function inferHaltCause(rawError: string): string | undefined {
  const hints: Array<[RegExp, string]> = [
    [
      /docsxai: cannot hide/i,
      "the browser can't apply the hide rule (no constructable stylesheets), so the element would stay visible",
    ],
    [
      /net::ERR_(?:CONNECTION_REFUSED|CONNECTION_RESET|CONNECTION_TIMED_OUT|NAME_NOT_RESOLVED|ADDRESS_UNREACHABLE|INTERNET_DISCONNECTED)\b/i,
      "the app did not answer: start it, then check app_url in .docsxai.json or pass --base-url",
    ],
    [
      /net::ERR_(?:CERT|SSL)_\w+/i,
      "the app's TLS certificate was rejected: pass --ignore-https-errors, or set ignore_https_errors in .docsxai.json",
    ],
    [
      /Cannot navigate to invalid URL/i,
      "a relative path has no app_url to resolve against: set app_url in .docsxai.json or pass --base-url",
    ],
    [/element is disabled\b/i, "target is disabled"],
    [/element is not enabled\b/i, "target is not enabled"],
    [
      /element is not visible\b/i,
      "target is not visible (display:none / visibility:hidden / zero-sized)",
    ],
    [
      /element is not attached\b/i,
      "target was detached from the DOM (likely unmounted by an earlier action)",
    ],
    [/element is outside of the viewport\b/i, "target is outside the visible viewport"],
    [/element is not stable\b/i, "target is animating / not yet stable"],
    [
      /settled: page did not settle/i,
      "page never settled: fonts, images or layout kept changing (raise timeout_ms, hide the animated element, or wait on a concrete element)",
    ],
    [
      /settled: driver has no waitForSettled/i,
      "this browser driver can't run wait_for: settled (use network_idle plus a short wait)",
    ],
    [
      /(hide|show): driver has no (hideElements|showElements)/i,
      "this browser driver can't run hide or show steps (it has no hideElements / showElements)",
    ],
    [
      /obstacles: driver has no nearbyBoxes/i,
      "this browser driver can't scan for obstacles (it has no nearbyBoxes)",
    ],
    [/intercepts? pointer events\b/i, "target is covered by another element"],
    [
      /strict mode violation\b/i,
      "selector matched multiple elements (strict-mode violation); scope with :visible / :nth-match",
    ],
    [
      /timeout .* exceeded.*waiting for/is,
      "timeout waiting for selector: element didn't appear in time (consider raising timeout_ms or revisiting the locator)",
    ],
  ];
  for (const [re, msg] of hints) {
    if (re.test(rawError)) return msg;
  }
  const resolved = rawError.match(/locator resolved to (<[^>\n]*>)/);
  if (resolved) return `target resolved to ${resolved[1]}`;
  return undefined;
}
