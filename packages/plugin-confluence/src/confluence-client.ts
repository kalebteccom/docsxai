// Confluence Cloud REST transport, the provider-neutral half of the egress path.
//
// A thin `fetch`-only client: v2 page CRUD, content-properties and attachment listing, plus
// attachment uploads on the v1 `child/attachment` resource (Confluence Cloud answers 405 to a
// v2 attachment POST), and the wire DTOs they exchange. It carries no docsxai semantics,
// the push orchestration (idempotency, doc-pack mapping) lives in publisher.ts and drives
// this client. The API token is masked via the `mask` callback the constructor receives, so
// every error line this module produces is scrubbed before it surfaces.

import { type AdfDoc } from "@docsxai/engine";

/** Longest an API call (request and response body) may take, in ms. */
export const DEFAULT_TIMEOUT_MS = 30_000;
/** Longest an attachment upload may take, in ms. */
export const UPLOAD_TIMEOUT_MS = 120_000;
/** Largest JSON response body read, in bytes. */
export const MAX_RESPONSE_BYTES = 8 * 1024 * 1024;
/** Largest error response body read before masking and truncation, in bytes. */
const MAX_ERROR_BYTES = 64 * 1024;
/** Maximum attachment listing pages followed per page. */
export const MAX_ATTACHMENT_PAGES = 50;
/** Retries of a request Confluence answered with 429. */
export const MAX_RETRIES = 5;
/** Longest a single wait before a retry, whatever `Retry-After` says. */
export const MAX_RETRY_WAIT_MS = 30_000;

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]"]);
const ATLASSIAN_CLOUD_HOST = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+atlassian\.net$/;

export interface ConfluenceUrlOptions {
  /** Accept `http:` on a loopback host. For tests that run a fake Confluence server; never set in production. */
  allowLoopbackHttp?: boolean;
}

export interface ConfluenceClientOptions {
  /** Timeout of an API call, in ms. Default {@link DEFAULT_TIMEOUT_MS}. */
  timeoutMs?: number;
  /** Timeout of an attachment upload, in ms. Default {@link UPLOAD_TIMEOUT_MS}. */
  uploadTimeoutMs?: number;
  /** Cap of one retry wait after a 429, in ms. Default {@link MAX_RETRY_WAIT_MS}. */
  maxRetryWaitMs?: number;
  /** Replaces the timer behind a retry wait. */
  sleep?: (ms: number) => Promise<void>;
}

/** True when `raw` carries a query or fragment, including an empty one that `URL` drops. */
function hasQueryOrFragment(raw: string, url: URL): boolean {
  return url.search !== "" || url.hash !== "" || raw.includes("?") || raw.includes("#");
}

/**
 * Validate a `base_url` and return it without trailing slashes. It must be `https:` on a
 * `*.atlassian.net` subdomain, default port, with no embedded credentials, query or fragment.
 * `http:` on a loopback host passes only under `allowLoopbackHttp`.
 */
export function assertConfluenceBaseUrl(raw: string, options: ConfluenceUrlOptions = {}): string {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error(
      'confluence: config.base_url is not a valid URL (e.g. "https://acme.atlassian.net")',
    );
  }
  if (url.username || url.password) {
    throw new Error("confluence: config.base_url must not contain credentials");
  }
  const loopback =
    options.allowLoopbackHttp === true &&
    url.protocol === "http:" &&
    LOOPBACK_HOSTS.has(url.hostname);
  if (!loopback && url.protocol !== "https:") {
    throw new Error("confluence: config.base_url must be https");
  }
  if (!loopback && !ATLASSIAN_CLOUD_HOST.test(url.hostname)) {
    throw new Error("confluence: config.base_url must be on a *.atlassian.net host");
  }
  // `URL.port` is empty for the scheme's default port, so `:443` passes and any other port does not.
  if (!loopback && url.port !== "") {
    throw new Error("confluence: config.base_url must use the default https port");
  }
  if (hasQueryOrFragment(raw, url)) {
    throw new Error("confluence: config.base_url must not contain a query or fragment");
  }
  const path = url.pathname.replace(/\/+$/, "");
  return `${url.origin}${path}`;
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
    throw new Error(`confluence: response body is over ${maxBytes} bytes`);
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
      if (!truncate) throw new Error(`confluence: response body is over ${maxBytes} bytes`);
      chunks.push(value.subarray(0, value.byteLength - (total - maxBytes)));
      break;
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString("utf8");
}

// ---------------------------------------------------------------------------
// REST wire DTOs
// ---------------------------------------------------------------------------

export interface V2Page {
  id: string;
  title: string;
  version: { number: number };
  _links?: { webui?: string };
}

export interface V2Property {
  id: string;
  key: string;
  value: unknown;
  version: { number: number };
}

export interface V2Attachment {
  id: string;
  title: string;
  comment?: string;
  fileId?: string;
}

/** v1 attachment content object, as returned by `child/attachment` and `.../data`. */
interface V1Attachment {
  id: string;
  title: string;
  extensions?: { comment?: string; fileId?: string };
  metadata?: { comment?: string };
}

function fromV1(att: V1Attachment): V2Attachment {
  const comment = att.extensions?.comment ?? att.metadata?.comment;
  const fileId = att.extensions?.fileId;
  return {
    id: att.id,
    title: att.title,
    ...(comment !== undefined ? { comment } : {}),
    ...(fileId !== undefined ? { fileId } : {}),
  };
}

// ---------------------------------------------------------------------------
// REST client (built-in fetch only)
// ---------------------------------------------------------------------------

export class ConfluenceClient {
  private readonly baseUrl: string;
  private readonly authHeader: string;
  private readonly timeoutMs: number;
  private readonly uploadTimeoutMs: number;
  private readonly maxRetryWaitMs: number;
  private readonly sleep: (ms: number) => Promise<void>;
  constructor(
    baseUrl: string,
    email: string,
    token: string,
    private readonly mask: (s: string) => string,
    options: ConfluenceUrlOptions & ConfluenceClientOptions = {},
  ) {
    // Checked again here so no caller can hand the credentials to another host.
    this.baseUrl = assertConfluenceBaseUrl(baseUrl, options);
    this.authHeader = `Basic ${Buffer.from(`${email}:${token}`).toString("base64")}`;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.uploadTimeoutMs = options.uploadTimeoutMs ?? UPLOAD_TIMEOUT_MS;
    this.maxRetryWaitMs = options.maxRetryWaitMs ?? MAX_RETRY_WAIT_MS;
    this.sleep = options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  }

  /** Wait before retry `attempt` (0-based): `Retry-After` seconds, else 1 s doubling, capped. */
  private retryWait(header: string | null, attempt: number): number {
    const seconds = header === null || header.trim() === "" ? NaN : Number(header);
    const ms = Number.isFinite(seconds) && seconds >= 0 ? seconds * 1000 : 1000 * 2 ** attempt;
    return Math.min(ms, this.maxRetryWaitMs);
  }

  private resolveNextPath(next: string): string {
    const base = new URL(this.baseUrl);
    let resolved: URL;
    try {
      resolved = new URL(next, base.origin);
    } catch {
      throw new Error(
        this.mask("confluence: attachment pagination returned an invalid _links.next URL"),
      );
    }
    if (resolved.origin !== base.origin) {
      throw new Error(
        this.mask("confluence: attachment pagination _links.next escaped the configured origin"),
      );
    }
    if (resolved.username || resolved.password) {
      throw new Error(
        this.mask("confluence: attachment pagination _links.next must not contain credentials"),
      );
    }
    const basePath = base.pathname.replace(/\/+$/, "");
    let pathname = resolved.pathname;
    if (basePath && (pathname === basePath || pathname.startsWith(`${basePath}/`))) {
      pathname = pathname.slice(basePath.length);
    }
    return `${pathname}${resolved.search}`;
  }

  private async request<T>(
    method: string,
    apiPath: string,
    body?: string | FormData,
    contentType?: string,
    timeoutMs = this.timeoutMs,
  ): Promise<T> {
    const url = `${this.baseUrl}${apiPath}`;
    let res: Response;
    for (let attempt = 0; ; attempt++) {
      try {
        res = await fetch(url, {
          method,
          redirect: "error",
          signal: AbortSignal.timeout(timeoutMs),
          headers: {
            authorization: this.authHeader,
            accept: "application/json",
            ...(contentType ? { "content-type": contentType } : {}),
            ...(method !== "GET" ? { "x-atlassian-token": "no-check" } : {}),
          },
          ...(body !== undefined ? { body } : {}),
        });
      } catch (e) {
        throw new Error(
          this.mask(`confluence: ${method} ${apiPath} failed: ${(e as Error).message}`),
        );
      }
      if (res.status !== 429 || attempt >= MAX_RETRIES) break;
      // Confluence rejected the request unprocessed, so repeating a write is safe.
      const wait = this.retryWait(res.headers.get("retry-after"), attempt);
      await res.body?.cancel().catch(() => undefined);
      await this.sleep(wait);
    }
    if (!res.ok) {
      let text = "";
      try {
        text = await readBoundedText(res, MAX_ERROR_BYTES, true);
      } catch (e) {
        throw new Error(
          this.mask(`confluence: ${method} ${apiPath} failed: ${(e as Error).message}`),
        );
      }
      // Mask before slicing so a token straddling character 500 is never half-shown.
      throw new Error(
        this.mask(`confluence: ${method} ${apiPath} → HTTP ${res.status}: `) +
          this.mask(text).slice(0, 500),
      );
    }
    let text: string;
    try {
      text = await readBoundedText(res, MAX_RESPONSE_BYTES);
    } catch (e) {
      throw new Error(
        this.mask(`confluence: ${method} ${apiPath} failed: ${(e as Error).message}`),
      );
    }
    try {
      return (text ? JSON.parse(text) : {}) as T;
    } catch {
      throw new Error(
        this.mask(`confluence: ${method} ${apiPath} returned a body that is not JSON`),
      );
    }
  }

  private json<T>(method: string, apiPath: string, payload: unknown): Promise<T> {
    return this.request<T>(method, apiPath, JSON.stringify(payload), "application/json");
  }

  getPage(id: string): Promise<V2Page> {
    return this.request<V2Page>("GET", `/wiki/api/v2/pages/${encodeURIComponent(id)}`);
  }

  createPage(opts: {
    spaceId: string;
    title: string;
    parentId?: string;
    adf: AdfDoc;
  }): Promise<V2Page> {
    return this.json<V2Page>("POST", "/wiki/api/v2/pages", {
      spaceId: opts.spaceId,
      status: "current",
      title: opts.title,
      ...(opts.parentId ? { parentId: opts.parentId } : {}),
      body: { representation: "atlas_doc_format", value: JSON.stringify(opts.adf) },
    });
  }

  updatePage(opts: { id: string; title: string; version: number; adf: AdfDoc }): Promise<V2Page> {
    return this.json<V2Page>("PUT", `/wiki/api/v2/pages/${encodeURIComponent(opts.id)}`, {
      id: opts.id,
      status: "current",
      title: opts.title,
      version: { number: opts.version },
      body: { representation: "atlas_doc_format", value: JSON.stringify(opts.adf) },
    });
  }

  async getContentProperty(pageId: string, key: string): Promise<V2Property | null> {
    const res = await this.request<{ results?: V2Property[] }>(
      "GET",
      `/wiki/api/v2/pages/${encodeURIComponent(pageId)}/properties?key=${encodeURIComponent(key)}`,
    );
    if (!Array.isArray(res.results)) {
      throw new Error(this.mask("confluence: content property lookup did not return a list"));
    }
    return res.results.find((p) => p.key === key) ?? null;
  }

  createContentProperty(pageId: string, key: string, value: unknown): Promise<V2Property> {
    return this.json<V2Property>(
      "POST",
      `/wiki/api/v2/pages/${encodeURIComponent(pageId)}/properties`,
      {
        key,
        value,
      },
    );
  }

  updateContentProperty(pageId: string, property: V2Property, value: unknown): Promise<V2Property> {
    return this.json<V2Property>(
      "PUT",
      `/wiki/api/v2/pages/${encodeURIComponent(pageId)}/properties/${encodeURIComponent(property.id)}`,
      {
        key: property.key,
        value,
        version: { number: property.version.number + 1 },
      },
    );
  }

  async listAttachments(pageId: string): Promise<V2Attachment[]> {
    const results: V2Attachment[] = [];
    const seen = new Set<string>();
    let nextPath: string | undefined =
      `/wiki/api/v2/pages/${encodeURIComponent(pageId)}/attachments?limit=250`;
    for (let page = 0; nextPath !== undefined; page++) {
      if (page >= MAX_ATTACHMENT_PAGES) {
        throw new Error(
          this.mask(
            `confluence: attachment listing for page ${pageId} exceeded ${MAX_ATTACHMENT_PAGES} pages`,
          ),
        );
      }
      if (seen.has(nextPath)) {
        throw new Error(
          this.mask(
            `confluence: attachment pagination for page ${pageId} returned a repeated _links.next URL`,
          ),
        );
      }
      seen.add(nextPath);
      const res: { results?: V2Attachment[]; _links?: { next?: string } } = await this.request<{
        results?: V2Attachment[];
        _links?: { next?: string };
      }>("GET", nextPath);
      if (!Array.isArray(res.results)) {
        throw new Error(
          this.mask(`confluence: attachment listing for page ${pageId} did not return a list`),
        );
      }
      results.push(...res.results);
      const next: string | undefined = res._links?.next;
      nextPath =
        typeof next === "string" && next.length > 0 ? this.resolveNextPath(next) : undefined;
    }
    return results;
  }

  /**
   * Multipart upload on the v1 resource; `comment` carries the sha marker the skip-unchanged
   * check reads back. With `existingId` the bytes become a new version of that attachment
   * (`.../{id}/data`), because v1 refuses a second attachment with the same file name.
   */
  async uploadAttachment(opts: {
    pageId: string;
    fileName: string;
    data: Uint8Array;
    comment: string;
    existingId?: string;
  }): Promise<V2Attachment> {
    const safeFileName = opts.fileName.replace(/[\p{Cc}"/\\]+/gu, "_") || "attachment.png";
    const form = new FormData();
    form.append("file", new Blob([opts.data], { type: "image/png" }), safeFileName);
    form.append("comment", opts.comment);
    form.append("minorEdit", "true");
    const base = `/wiki/rest/api/content/${encodeURIComponent(opts.pageId)}/child/attachment`;
    const res = await this.request<{ results: V1Attachment[] } | V1Attachment>(
      "POST",
      opts.existingId ? `${base}/${encodeURIComponent(opts.existingId)}/data` : base,
      form,
      undefined,
      this.uploadTimeoutMs,
    );
    const att = "results" in res ? res.results[0] : res;
    if (!att) {
      throw new Error(
        this.mask(`confluence: attachment upload for ${opts.fileName} returned no attachment`),
      );
    }
    return fromV1(att);
  }
}
