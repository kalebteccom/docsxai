// Guru public API transport, `fetch` only.
//
// Five calls cover the publisher: search cards, read a card, create a card, update a card and
// upload an attachment. Basic auth (user email and user token) goes in the Authorization header
// and nowhere else; every error message passes through the `mask` callback before it leaves this
// module. Redirects are refused, so credentials never follow a Location header to another host.

export const DEFAULT_GURU_URL = "https://api.getguru.com/api/v1";
export const GURU_HOST = "api.getguru.com";
const GURU_PATH = "/api/v1";

/** Where Guru hosts uploaded files. Cards reference these URLs, the plugin never fetches them. */
export const ATTACHMENT_URL_PREFIX = "https://content.api.getguru.com/files/view/";

/** Largest JSON response read. */
export const MAX_RESPONSE_BYTES = 8 * 1024 * 1024;
/** Largest error body read; only the first 500 characters reach a message. */
const MAX_ERROR_BYTES = 64 * 1024;
/** Search result pages followed for one lookup. */
export const MAX_SEARCH_PAGES = 5;

/** Ids Guru hands out are UUID-like; anything else is refused before it reaches a URL or a body. */
export const ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]"]);

/** Longest an API call (request and response body) may take. */
export const API_TIMEOUT_MS = 30_000;
/** Longest an attachment upload may take. */
export const UPLOAD_TIMEOUT_MS = 120_000;
/** Retries of a request Guru answered with 429. */
export const MAX_RETRIES = 5;
/** Longest a single wait before a retry, whatever `Retry-After` says. */
export const MAX_RETRY_WAIT_MS = 30_000;

export interface GuruClientOptions {
  /** Timeout of an API call, in ms. Default {@link API_TIMEOUT_MS}. Set by tests; config cannot reach it. */
  apiTimeoutMs?: number;
  /** Timeout of an attachment upload, in ms. Default {@link UPLOAD_TIMEOUT_MS}. */
  uploadTimeoutMs?: number;
  /** Cap of one retry wait after a 429, in ms. Default {@link MAX_RETRY_WAIT_MS}. */
  maxRetryWaitMs?: number;
  /** Replaces the timer behind a retry wait. */
  sleep?: (ms: number) => Promise<void>;
}

export interface GuruUrlOptions {
  /** Accept `http:` on a loopback host. For tests that run a fake Guru server; never set in production. */
  allowLoopbackHttp?: boolean;
}

/**
 * Validate a `base_url` and return it without trailing slashes. It must be `https:` on
 * `api.getguru.com`, default port, path `/api/v1`, no credentials, query or fragment. `http:` on a
 * loopback host passes only under `allowLoopbackHttp`. The credentials are sent to whatever this
 * accepts.
 */
export function assertGuruBaseUrl(raw: string, options: GuruUrlOptions = {}): string {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error("guru: config.base_url is not a valid URL");
  }
  if (url.username || url.password) {
    throw new Error("guru: config.base_url must not contain credentials");
  }
  const loopback =
    options.allowLoopbackHttp === true &&
    url.protocol === "http:" &&
    LOOPBACK_HOSTS.has(url.hostname);
  if (!loopback && !(url.protocol === "https:" && url.hostname === GURU_HOST)) {
    throw new Error(`guru: config.base_url must be https on ${GURU_HOST}`);
  }
  // `URL.port` is empty for the scheme's default port, so `:443` passes and any other port does not.
  if (!loopback && url.port !== "") {
    throw new Error("guru: config.base_url must use the default https port");
  }
  const path = url.pathname.replace(/\/+$/, "");
  if (path !== GURU_PATH || url.search !== "" || url.hash !== "") {
    throw new Error(`guru: config.base_url path must be ${GURU_PATH}`);
  }
  return `${url.origin}${path}`;
}

/** `/files/view/<id>`: one id segment, no dots, slashes or escapes, so no traversal. */
const ATTACHMENT_PATH = /^\/files\/view\/[A-Za-z0-9_-]{1,128}$/;

/** True for a file URL on Guru's content host in that exact path shape, with no credentials, port or query. */
export function isAttachmentUrl(value: unknown): value is string {
  if (
    typeof value !== "string" ||
    value.length > 2048 ||
    !value.startsWith(ATTACHMENT_URL_PREFIX)
  ) {
    return false;
  }
  try {
    const url = new URL(value);
    return (
      url.protocol === "https:" &&
      url.hostname === "content.api.getguru.com" &&
      ATTACHMENT_PATH.test(url.pathname) &&
      !url.username &&
      !url.password &&
      url.port === "" &&
      url.search === "" &&
      url.hash === ""
    );
  } catch {
    return false;
  }
}

/**
 * The response body as text, refused when it is over `maxBytes`. With `truncate` the body is cut at
 * the limit instead (for error bodies that only feed a message).
 */
export async function readBoundedText(
  res: Response,
  maxBytes: number,
  truncate = false,
): Promise<string> {
  const declared = Number(res.headers.get("content-length"));
  if (!truncate && Number.isFinite(declared) && declared > maxBytes) {
    await res.body?.cancel().catch(() => undefined);
    throw new Error(`guru: response body is over ${maxBytes} bytes`);
  }
  if (!res.body) return "";
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel();
      if (!truncate) throw new Error(`guru: response body is over ${maxBytes} bytes`);
      chunks.push(value.subarray(0, value.byteLength - (total - maxBytes)));
      break;
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString("utf8");
}

export interface GuruCard {
  id: string;
  preferredPhrase?: string;
  content?: string;
  slug?: string;
  version?: number;
  shareStatus?: string;
  tags?: unknown[];
  collection?: { id?: string };
}

/** Body of a create or update. Guru requires `content` and `preferredPhrase` on both. */
export interface CardBody {
  preferredPhrase: string;
  content: string;
  shareStatus: string;
  collection: { id: string };
  /** An update without tags removes every tag on the card, so the publisher hands the existing ones back. */
  tags?: unknown[];
}

function isTimeout(e: unknown): boolean {
  const name = (e as { name?: unknown } | null)?.name;
  return name === "TimeoutError" || name === "AbortError";
}

function asCard(value: unknown, what: string): GuruCard {
  const v = value as Record<string, unknown> | null;
  if (
    typeof v !== "object" ||
    v === null ||
    typeof v["id"] !== "string" ||
    !ID_PATTERN.test(v["id"])
  ) {
    throw new Error(`guru: ${what} did not return a card with a usable id`);
  }
  const collection = v["collection"] as { id?: unknown } | undefined;
  return {
    id: v["id"],
    ...(typeof v["preferredPhrase"] === "string" ? { preferredPhrase: v["preferredPhrase"] } : {}),
    ...(typeof v["content"] === "string" ? { content: v["content"] } : {}),
    ...(typeof v["slug"] === "string" ? { slug: v["slug"] } : {}),
    ...(typeof v["version"] === "number" ? { version: v["version"] } : {}),
    ...(typeof v["shareStatus"] === "string" ? { shareStatus: v["shareStatus"] } : {}),
    ...(Array.isArray(v["tags"]) ? { tags: v["tags"] } : {}),
    ...(typeof collection === "object" && collection !== null && typeof collection.id === "string"
      ? { collection: { id: collection.id } }
      : {}),
  };
}

/** The `next` target of a `Link` header, or null. */
function nextLink(header: string | null): string | null {
  for (const part of (header ?? "").split(/,(?=\s*<)/)) {
    const m = /^\s*<([^>]+)>\s*;\s*rel="?([^";]+)"?/.exec(part);
    if (m && /next/i.test(m[2]!)) return m[1]!;
  }
  return null;
}

export class GuruClient {
  private readonly baseUrl: string;
  private readonly authHeader: string;
  private readonly apiTimeoutMs: number;
  private readonly uploadTimeoutMs: number;
  private readonly maxRetryWaitMs: number;
  private readonly sleep: (ms: number) => Promise<void>;

  constructor(
    baseUrl: string,
    email: string,
    token: string,
    private readonly mask: (s: string) => string,
    options: GuruUrlOptions & GuruClientOptions = {},
  ) {
    // Checked again here so no caller can hand the credentials to another host.
    this.baseUrl = assertGuruBaseUrl(baseUrl, options);
    this.apiTimeoutMs = options.apiTimeoutMs ?? API_TIMEOUT_MS;
    this.uploadTimeoutMs = options.uploadTimeoutMs ?? UPLOAD_TIMEOUT_MS;
    this.maxRetryWaitMs = options.maxRetryWaitMs ?? MAX_RETRY_WAIT_MS;
    this.sleep = options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
    this.authHeader = `Basic ${Buffer.from(`${email}:${token}`).toString("base64")}`;
  }

  /** Wait before retry `attempt` (0-based): `Retry-After` seconds, else 1 s doubling, capped. */
  private retryWait(header: string | null, attempt: number): number {
    const seconds = header === null || header.trim() === "" ? NaN : Number(header);
    const ms = Number.isFinite(seconds) && seconds >= 0 ? seconds * 1000 : 1000 * 2 ** attempt;
    return Math.min(ms, this.maxRetryWaitMs);
  }

  private async send(
    method: "GET" | "POST" | "PUT",
    url: string,
    label: string,
    body?: { data: string | FormData; contentType?: string },
    timeoutMs = this.apiTimeoutMs,
  ): Promise<Response> {
    for (let attempt = 0; ; attempt++) {
      let res: Response;
      try {
        res = await fetch(url, {
          method,
          redirect: "error",
          // Covers the response body too, so a server that stalls mid-body ends the call as well.
          signal: AbortSignal.timeout(timeoutMs),
          headers: {
            authorization: this.authHeader,
            accept: "application/json",
            ...(body?.contentType ? { "content-type": body.contentType } : {}),
          },
          ...(body ? { body: body.data } : {}),
        });
      } catch (e) {
        if (isTimeout(e)) {
          throw new Error(`guru: ${method} ${label} timed out after ${timeoutMs} ms`);
        }
        throw new Error(this.mask(`guru: ${method} ${label} failed: ${(e as Error).message}`));
      }
      if (res.status !== 429 || attempt >= MAX_RETRIES) return res;
      // Guru rejected the request unprocessed, so repeating a write is safe.
      const wait = this.retryWait(res.headers.get("retry-after"), attempt);
      await res.body?.cancel().catch(() => undefined);
      await this.sleep(wait);
    }
  }

  /** A bounded body read that names a timeout the same way {@link send} does. */
  private async read(
    method: string,
    label: string,
    res: Response,
    maxBytes: number,
    truncate = false,
  ): Promise<string> {
    try {
      return await readBoundedText(res, maxBytes, truncate);
    } catch (e) {
      if (isTimeout(e)) throw new Error(`guru: ${method} ${label} timed out reading the response`);
      throw e;
    }
  }

  private async fail(method: string, label: string, res: Response): Promise<never> {
    const text = await this.read(method, label, res, MAX_ERROR_BYTES, true);
    // Mask before slicing so a token straddling character 500 is never half-shown.
    throw new Error(
      this.mask(`guru: ${method} ${label} returned HTTP ${res.status}: `) +
        this.mask(text).slice(0, 500),
    );
  }

  private async parse(method: string, label: string, res: Response): Promise<unknown> {
    const text = await this.read(method, label, res, MAX_RESPONSE_BYTES);
    try {
      return JSON.parse(text);
    } catch {
      throw new Error(this.mask(`guru: ${method} ${label} returned a body that is not JSON`));
    }
  }

  /** The next search page URL, kept only when it stays on the validated origin and API path. */
  private sameApi(link: string): string | null {
    try {
      const url = new URL(link, `${this.baseUrl}/`);
      const base = new URL(this.baseUrl);
      return url.origin === base.origin &&
        url.pathname.startsWith(`${GURU_PATH}/`) &&
        !url.username &&
        !url.password
        ? url.toString()
        : null;
    } catch {
      return null;
    }
  }

  /** Cards matching free text, across up to {@link MAX_SEARCH_PAGES} pages of 50. */
  async searchCards(term: string): Promise<GuruCard[]> {
    const label = "/search/query";
    let url = `${this.baseUrl}${label}?searchTerms=${encodeURIComponent(term)}&maxResults=50`;
    const seen = new Set<string>([url]);
    const cards: GuruCard[] = [];
    for (let page = 0; page < MAX_SEARCH_PAGES; page++) {
      const res = await this.send("GET", url, label);
      if (!res.ok) return this.fail("GET", label, res);
      const body = await this.parse("GET", label, res);
      if (!Array.isArray(body)) throw new Error("guru: GET /search/query did not return a list");
      for (const item of body) cards.push(asCard(item, "GET /search/query"));
      const next = nextLink(res.headers.get("link"));
      if (next === null) return cards;
      const resolved = this.sameApi(next);
      if (resolved === null) {
        throw new Error("guru: search returned a next page outside the Guru API");
      }
      if (seen.has(resolved)) {
        throw new Error("guru: search returned a repeated next page URL");
      }
      seen.add(resolved);
      url = resolved;
    }
    throw new Error(`guru: search exceeded ${MAX_SEARCH_PAGES} pages`);
  }

  /** A card with its content, or null when it does not exist. */
  async getCard(id: string): Promise<GuruCard | null> {
    const label = "/cards/{id}/extended";
    const res = await this.send(
      "GET",
      `${this.baseUrl}/cards/${encodeURIComponent(id)}/extended`,
      label,
    );
    if (res.status === 404) {
      await res.body?.cancel().catch(() => undefined);
      return null;
    }
    if (!res.ok) return this.fail("GET", label, res);
    return asCard(await this.parse("GET", label, res), `GET ${label}`);
  }

  async createCard(body: CardBody): Promise<GuruCard> {
    const label = "/cards/extended";
    const res = await this.send("POST", `${this.baseUrl}${label}`, label, {
      data: JSON.stringify(body),
      contentType: "application/json",
    });
    if (!res.ok) return this.fail("POST", label, res);
    return asCard(await this.parse("POST", label, res), `POST ${label}`);
  }

  async updateCard(id: string, body: CardBody): Promise<GuruCard> {
    const label = "/cards/{id}/extended";
    const res = await this.send(
      "PUT",
      `${this.baseUrl}/cards/${encodeURIComponent(id)}/extended`,
      label,
      { data: JSON.stringify(body), contentType: "application/json" },
    );
    if (!res.ok) return this.fail("PUT", label, res);
    return asCard(await this.parse("PUT", label, res), `PUT ${label}`);
  }

  /** Uploads one file and returns the Guru-hosted URL a card can embed. */
  async uploadAttachment(fileName: string, data: Uint8Array, contentType: string): Promise<string> {
    const label = "/attachments/upload";
    const safeFileName = fileName.replace(/[\p{Cc}"/\\]+/gu, "_") || "attachment.png";
    const form = new FormData();
    form.append("file", new Blob([data], { type: contentType }), safeFileName);
    const res = await this.send(
      "POST",
      `${this.baseUrl}${label}`,
      label,
      { data: form },
      this.uploadTimeoutMs,
    );
    if (!res.ok) return this.fail("POST", label, res);
    const body = (await this.parse("POST", label, res)) as { link?: unknown } | null;
    const link = body?.link;
    if (!isAttachmentUrl(link)) {
      throw new Error(`guru: POST ${label} did not return a Guru file URL`);
    }
    return link;
  }
}
