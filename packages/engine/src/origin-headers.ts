// Headers that go to one origin only: what the `pat-header` strategy uses to send its token to the
// app and to no other host a page loads from. Playwright's `extraHTTPHeaders` applies to every
// request of a context, so the headers are added in a route instead. The handler ends in
// `fallback()`, which hands the request to the routes registered before it (the request guard).
//
// Playwright calls a route handler for the first URL of a request and reuses its header overrides
// for every redirect that follows. A same-origin redirect therefore keeps the headers, and so does
// a redirect from the app to another origin. A request that starts on another origin and is
// redirected to the app gets none. WebSocket handshakes are not routed here and get none either.

export interface OriginHeaders {
  /** The origin (`scheme://host[:port]`) the headers are for. */
  origin: string;
  headers: Record<string, string>;
}

/** The part of a Playwright `Route` used here. */
export interface HeaderRoute {
  request(): { headers(): Record<string, string> };
  fallback(options: { headers: Record<string, string> }): Promise<void>;
}

/** The part of a Playwright `BrowserContext` used here. */
export interface HeaderRoutableContext {
  route(
    url: (url: URL) => boolean,
    handler: (route: HeaderRoute) => Promise<void>,
  ): Promise<unknown>;
}

/** Add `spec.headers` to every request of `context` that goes to `spec.origin`; a no-op without a spec. */
export async function installOriginHeaders(
  context: HeaderRoutableContext,
  spec: OriginHeaders | undefined,
): Promise<void> {
  if (!spec) return;
  // Playwright reports request header names in lower case, so these replace the page's own.
  const added = Object.fromEntries(
    Object.entries(spec.headers).map(([name, value]) => [name.toLowerCase(), value]),
  );
  await context.route(
    (url) => url.origin === spec.origin,
    (route) =>
      route
        .fallback({ headers: { ...route.request().headers(), ...added } })
        .catch(() => undefined),
  );
}
