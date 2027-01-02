// Backend HTTP server. Minimal router over node:http matching the contract in api.ts; pluggable
// store (in-memory by default, filesystem with `dataDir`); bearer-token gate accepting the CI
// token and any live OAuth-issued access token; echoes the API-version header.
//
// Route handlers live in flat siblings: the pure plumbing (matchRoute, readBody, validators) in
// http.ts, the OAuth endpoints in oauth-http.ts, the GitHub webhook receiver in webhook-http.ts.
// This file keeps server composition, store/issuer/dispatcher wiring and the route dispatch table.

import { createHash, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import {
  API_VERSION,
  API_VERSION_HEADER,
  BLOB_BODY_LIMIT_BYTES,
  isAuthCacheEnvelope,
  parseWebhookConfig,
} from "./api.js";
import { appUrlProblem, denyPrivateAppUrl } from "./app-url.js";
import { FsStore } from "./fs-store.js";
import {
  allowedMethods,
  BadRequestError,
  bearerToken,
  matchRoute,
  parseRunInput,
  PayloadTooLargeError,
  readBody,
  readJsonBody,
  SAFE_ROLE,
  SHA256_HEX,
  isArtifact,
  sendJson,
} from "./http.js";
import { isLoopbackBind, isLoopbackHostHeader } from "./loopback-host.js";
import { OAuthIssuer, refreshTokenTtlMs } from "./oauth.js";
import { handleAuthorize, handleToken } from "./oauth-http.js";
import { pluginConfigProblem } from "./publisher-policy.js";
import { SpawnRunner } from "./runner.js";
import { type BackendStore, MemoryStore, NotFoundError, RevisionFinalizedError } from "./store.js";
import { QueuedDispatcher, type RunDispatcher } from "./webhook.js";
import { handleGitHubWebhook } from "./webhook-http.js";

export interface BackendStubOptions {
  /** If set, `Authorization: Bearer <t>` must equal this (or be a live OAuth access token). If unset, any non-empty bearer token passes (it's a stub), and on a loopback bind only requests whose Host is a loopback name or address are answered, the GitHub webhook aside. */
  token?: string;
  /** Bring your own store. Takes precedence over `dataDir`. */
  store?: BackendStore;
  /** Persist to this directory via `FsStore`. Falls back to env `DOCSX_DATA_DIR`; default is in-memory. */
  dataDir?: string;
  /** Webhook run dispatcher. Default: a `QueuedDispatcher` driving `SpawnRunner` (real engine CLI). */
  dispatcher?: RunDispatcher;
  /** Env the webhook surface reads secrets from (tests inject; default `process.env`). */
  env?: NodeJS.ProcessEnv;
}

function resolveStore(opts: BackendStubOptions): BackendStore {
  if (opts.store) return opts.store;
  const dataDir = opts.dataDir ?? process.env.DOCSX_DATA_DIR;
  return dataDir ? new FsStore(dataDir) : new MemoryStore();
}

export function createBackendStub(opts: BackendStubOptions = {}): {
  server: Server;
  store: BackendStore;
  /** Start listening; resolves with the bound URL (`http://127.0.0.1:<port>`). `port = 0` picks a free port. */
  listen(port?: number): Promise<string>;
  close(): Promise<void>;
} {
  const store = resolveStore(opts);
  const env = opts.env ?? process.env;
  const oauth = new OAuthIssuer(Date.now, { refreshTtlMs: refreshTokenTtlMs(env) });
  const dispatcher =
    opts.dispatcher ??
    new QueuedDispatcher((job) => new SpawnRunner({ store, env }).executeRun(job).then(() => {}), {
      onError: (job, error) => {
        const msg = error instanceof Error ? error.message : String(error);
        process.stderr.write(
          `docsxai-backend: webhook job failed (${job.event} ${job.delivery_id}): ${msg}\n`,
        );
      },
    });

  const server = createServer((req, res) => {
    handle(req, res).catch((e) => {
      sendJson(res, 500, { error: "internal", message: (e as Error).message });
    });
  });

  // Kept from the `listening` event: `server.address()` is null once the server is closing.
  let loopbackBind = true;
  server.on("listening", () => {
    loopbackBind = isLoopbackBind(server.address());
  });

  function sendUnauthorized(res: ServerResponse, message: string): void {
    res.setHeader("WWW-Authenticate", 'Bearer error="invalid_token"');
    sendJson(res, 401, { error: "unauthorized", message });
  }

  /** True when the bearer value satisfies the CI-token rule (constant-time digest match, or any non-empty when unset). */
  function isCiToken(token: string): boolean {
    if (opts.token === undefined) return token.length > 0;
    const presented = createHash("sha256").update(token).digest();
    const expected = createHash("sha256").update(opts.token).digest();
    return timingSafeEqual(presented, expected);
  }

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    let url: URL;
    try {
      url = new URL(req.url ?? "/", "http://localhost");
    } catch {
      return sendJson(res, 400, {
        error: "bad_request",
        message: "the request target is not a valid URL",
      });
    }
    const method = (req.method ?? "GET").toUpperCase();

    // Version header echo / warn.
    const reqVersion = req.headers[API_VERSION_HEADER];
    res.setHeader(
      API_VERSION_HEADER.replace(/(^|-)([a-z])/g, (_, p, c: string) => p + c.toUpperCase()),
      API_VERSION,
    );
    if (typeof reqVersion === "string" && reqVersion !== API_VERSION) {
      res.setHeader("Warning", `199 - "client API version ${reqVersion} != server ${API_VERSION}"`);
    }

    const normPath = url.pathname.replace(/\/+$/, "") || "/";
    const isWebhook = normPath === "/v1/github/webhook";
    // The webhook is exempt: GitHub addresses it by its public name, and it checks a signature.
    if (
      opts.token === undefined &&
      loopbackBind &&
      !isWebhook &&
      !isLoopbackHostHeader(req.headers.host)
    ) {
      return sendJson(res, 403, {
        error: "forbidden",
        message:
          "without a token this server answers only on localhost: use http://127.0.0.1 or http://localhost, or start it with DOCSX_TOKEN set",
      });
    }

    let matched: ReturnType<typeof matchRoute>;
    try {
      matched = matchRoute(method, url.pathname);
    } catch (e) {
      if (!(e instanceof URIError)) throw e;
      return sendJson(res, 400, {
        error: "bad_request",
        message: "malformed percent-encoding in the request path",
      });
    }
    if (matched === null)
      return sendJson(res, 404, {
        error: "not_found",
        message: `no route for ${method} ${url.pathname}`,
      });
    if (matched === "method_mismatch") {
      res.setHeader("Allow", allowedMethods(url.pathname).join(", "));
      return sendJson(res, 405, {
        error: "method_not_allowed",
        message: `${method} not allowed on ${url.pathname}`,
      });
    }

    // Auth gate (everything except /v1/health, the OAuth endpoints, and the GitHub webhook,
    // the webhook is HMAC-signature-verified instead of bearer-gated).
    const noAuth =
      normPath === "/v1/health" ||
      normPath === "/v1/oauth/authorize" ||
      normPath === "/v1/oauth/token" ||
      isWebhook;
    if (!noAuth) {
      const token = bearerToken(req);
      if (token === null) return sendUnauthorized(res, "missing Bearer token");
      if (!isCiToken(token) && !oauth.isLiveAccessToken(token)) {
        return sendUnauthorized(res, "invalid, expired, or unknown token");
      }
    }

    const { route, params } = matched;
    const { ws, project, rev, artifact, sha256, role } = params;

    try {
      switch (route.path) {
        case "/v1/health":
          return sendJson(res, 200, { ok: true, version: API_VERSION });
        case "/v1/oauth/authorize":
          return handleAuthorize(req, res, url, { oauth, isCiToken, env });
        case "/v1/oauth/token":
          return await handleToken(req, res, { oauth, isCiToken, env });
        case "/v1/blobs": {
          const data = await readBody(req, BLOB_BODY_LIMIT_BYTES);
          if (data.length === 0)
            return sendJson(res, 400, { error: "bad_request", message: "empty blob body" });
          return sendJson(res, 200, store.putBlob(data));
        }
        case "/v1/blobs/:sha256": {
          if (!sha256 || !SHA256_HEX.test(sha256)) {
            return sendJson(res, 404, {
              error: "not_found",
              message: "blob ids are lowercase hex sha256 digests",
            });
          }
          if (method === "HEAD") {
            const ref = store.hasBlob(sha256);
            if (!ref) {
              res.writeHead(404).end();
              return;
            }
            res.writeHead(200, {
              "content-type": "application/octet-stream",
              "content-length": ref.bytes,
            });
            res.end();
            return;
          }
          const data = store.getBlob(sha256);
          res.writeHead(200, {
            "content-type": "application/octet-stream",
            "content-length": data.byteLength,
          });
          res.end(data);
          return;
        }
        case "/v1/workspaces":
          if (method === "GET") return sendJson(res, 200, store.listWorkspaces());
          return sendJson(res, 201, store.createWorkspace(reqName(await readJsonBody(req))));
        case "/v1/workspaces/:ws":
          return sendJson(res, 200, store.getWorkspace(ws!));
        case "/v1/workspaces/:ws/projects":
          if (method === "GET") return sendJson(res, 200, store.listProjects(ws!));
          {
            const body = await readJsonBody(req);
            const name = reqName(body);
            const appUrl = (body as { app_url?: unknown }).app_url;
            if (appUrl !== undefined) {
              const problem = appUrlProblem(appUrl, { denyPrivate: denyPrivateAppUrl(env) });
              if (problem) return sendJson(res, 400, { error: "bad_request", message: problem });
            }
            return sendJson(res, 201, store.createProject(ws!, name, appUrl as string | undefined));
          }
        case "/v1/workspaces/:ws/projects/:project": {
          if (method === "GET") return sendJson(res, 200, store.getProject(ws!, project!));
          const body = (await readJsonBody(req)) as { app_url?: unknown } | undefined;
          const appUrl = body?.app_url;
          if (appUrl === undefined) {
            return sendJson(res, 400, {
              error: "bad_request",
              message: "body requires { app_url: string | null }",
            });
          }
          if (appUrl !== null) {
            const problem = appUrlProblem(appUrl, { denyPrivate: denyPrivateAppUrl(env) });
            if (problem) return sendJson(res, 400, { error: "bad_request", message: problem });
          }
          return sendJson(res, 200, store.setProjectAppUrl(ws!, project!, appUrl as string | null));
        }
        case "/v1/workspaces/:ws/projects/:project/revisions":
          if (method === "GET") return sendJson(res, 200, store.listRevisions(ws!, project!));
          {
            const b = (await readJsonBody(req)) as { kind?: string; author?: unknown } | undefined;
            const kind = b?.kind;
            if (kind !== "calibrate" && kind !== "run" && kind !== "edit") {
              return sendJson(res, 400, {
                error: "bad_request",
                message: "body requires { kind: calibrate|run|edit, author }",
              });
            }
            const author = b?.author ?? "unknown";
            if (typeof author !== "string") {
              return sendJson(res, 400, {
                error: "bad_request",
                message: "author must be a string",
              });
            }
            return sendJson(res, 201, store.createRevision(ws!, project!, kind, author));
          }
        case "/v1/workspaces/:ws/projects/:project/revisions/:rev":
          return sendJson(res, 200, store.getRevision(ws!, project!, rev!));
        case "/v1/workspaces/:ws/projects/:project/revisions/:rev/finalize":
          return sendJson(res, 200, store.finalizeRevision(ws!, project!, rev!));
        case "/v1/workspaces/:ws/projects/:project/revisions/:rev/:artifact": {
          if (!artifact || !isArtifact(artifact)) {
            return sendJson(res, 404, {
              error: "not_found",
              message: `unknown artifact "${artifact}"`,
            });
          }
          if (method === "GET")
            return sendJson(res, 200, store.getArtifact(ws!, project!, rev!, artifact));
          const payload = await readJsonBody(req);
          if (payload === undefined) {
            return sendJson(res, 400, {
              error: "bad_request",
              message: "artifact PUT requires a JSON body",
            });
          }
          return sendJson(res, 200, store.putArtifact(ws!, project!, rev!, artifact, payload));
        }
        case "/v1/workspaces/:ws/projects/:project/run-history":
          if (method === "GET") return sendJson(res, 200, store.listRuns(ws!, project!));
          {
            const input = parseRunInput(await readJsonBody(req));
            if (typeof input === "string") {
              return sendJson(res, 400, {
                error: "bad_request",
                message: `body requires { rev, ok, duration_ms, summary }: ${input}`,
              });
            }
            return sendJson(res, 201, store.appendRun(ws!, project!, input));
          }
        case "/v1/workspaces/:ws/projects/:project/webhook-config": {
          if (method === "GET") return sendJson(res, 200, store.getWebhookConfig(ws!, project!));
          const parsed = parseWebhookConfig(await readJsonBody(req));
          const problem =
            typeof parsed === "string" ? parsed : pluginConfigProblem(parsed.plugin_config, env);
          if (typeof parsed === "string" || problem) {
            return sendJson(res, 400, { error: "bad_request", message: problem });
          }
          return sendJson(res, 200, store.putWebhookConfig(ws!, project!, parsed));
        }
        case "/v1/github/webhook":
          return await handleGitHubWebhook(req, res, { store, env, dispatcher });
        case "/v1/workspaces/:ws/auth-cache/:role": {
          if (!role || !SAFE_ROLE.test(role)) {
            return sendJson(res, 400, {
              error: "bad_request",
              message: "role must match [A-Za-z0-9_.-]{1,128}",
            });
          }
          if (method === "GET") return sendJson(res, 200, store.getAuthCache(ws!, role));
          if (method === "DELETE") {
            store.deleteAuthCache(ws!, role);
            res.writeHead(204).end();
            return;
          }
          const envelope = await readJsonBody(req);
          if (!isAuthCacheEnvelope(envelope)) {
            return sendJson(res, 400, {
              error: "bad_request",
              message:
                "body must be a docsxai/auth-cache@1 envelope ({ schema, alg: aes-256-gcm, iv, ciphertext, tag, expires_at? })",
            });
          }
          store.putAuthCache(ws!, role, envelope);
          res.writeHead(204).end();
          return;
        }
        default:
          return sendJson(res, 404, { error: "not_found", message: "unrouted" });
      }
    } catch (e) {
      if (e instanceof PayloadTooLargeError) {
        req.resume(); // drain what the client is still sending so the response is read cleanly
        return sendJson(res, 413, { error: "payload_too_large", message: e.message });
      }
      if (e instanceof RevisionFinalizedError)
        return sendJson(res, 409, { error: "revision-finalized", message: e.message });
      if (e instanceof NotFoundError)
        return sendJson(res, 404, { error: "not_found", message: e.message });
      if (e instanceof BadRequestError)
        return sendJson(res, 400, { error: "bad_request", message: e.message });
      throw e;
    }
  }

  function reqName(body: unknown): string {
    const name = (body as { name?: unknown } | undefined)?.name;
    if (typeof name !== "string" || !name.trim())
      throw new BadRequestError("body requires a non-empty { name }");
    return name;
  }

  return {
    server,
    store,
    listen(port = 0): Promise<string> {
      return new Promise((resolve, reject) => {
        server.once("error", reject);
        server.listen(port, "127.0.0.1", () => {
          const addr = server.address();
          if (addr && typeof addr === "object") resolve(`http://127.0.0.1:${addr.port}`);
          else reject(new Error("failed to bind"));
        });
      });
    },
    async close(): Promise<void> {
      await new Promise<void>((resolve) => {
        const forceTimer = setTimeout(() => {
          server.closeAllConnections?.();
          resolve();
        }, 5_000);
        forceTimer.unref?.();
        server.close(() => {
          clearTimeout(forceTimer);
          resolve();
        });
        server.closeIdleConnections?.();
      });
      await dispatcher.drain?.();
    },
  };
}
