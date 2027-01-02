// Bearer-token resolution for backend calls: the stored OAuth token file (`.auth/backend-token.json`),
// the resolution precedence (explicit → `DOCSX_TOKEN` → stored, with refresh-rotation), and the
// load/save helpers. Re-exported from `./backend-client.js`.

import { promises as fs } from "node:fs";
import { writeOwnerOnlyFile } from "./atomic-write.js";
import { redactUrl, redactUrlsIn, shellQuote } from "./cli-messages.js";
import { resolveWorkspacePath, resolveWorkspacePathReal } from "./workspace.js";
import { BackendClientError, type BackendTokenFile } from "./backend-client-contracts.js";
import { requestLimits } from "./backend-client-fetch.js";

const BACKEND_TOKEN_FILE = "backend-token.json";

export async function loadBackendTokenFile(workspaceDir: string): Promise<BackendTokenFile | null> {
  let text: string;
  try {
    const target = await resolveWorkspacePathReal(workspaceDir, ".auth", BACKEND_TOKEN_FILE);
    text = await fs.readFile(target, "utf8");
  } catch {
    return null;
  }
  try {
    const parsed = JSON.parse(text) as Partial<BackendTokenFile>;
    if (
      typeof parsed.access_token === "string" &&
      typeof parsed.refresh_token === "string" &&
      typeof parsed.expires_at === "number"
    ) {
      return {
        access_token: parsed.access_token,
        refresh_token: parsed.refresh_token,
        expires_at: parsed.expires_at,
        ...(typeof parsed.backend_origin === "string"
          ? { backend_origin: parsed.backend_origin }
          : {}),
      };
    }
    return null;
  } catch {
    return null;
  }
}

/** Persist OAuth tokens under the workspace's `.auth/` (operator-local; gitignored), atomically with mode 0600. */
export async function saveBackendTokenFile(
  workspaceDir: string,
  tokens: BackendTokenFile,
): Promise<string> {
  const authDir = resolveWorkspacePath(workspaceDir, ".auth");
  await fs.mkdir(authDir, { recursive: true, mode: 0o700 });
  const target = await resolveWorkspacePathReal(workspaceDir, ".auth", BACKEND_TOKEN_FILE);
  await writeOwnerOnlyFile(target, JSON.stringify(tokens, null, 2) + "\n");
  return target;
}

/** True when `stored` was issued by the backend at `baseUrl`. A file that names no backend matches none. */
function issuedBy(stored: BackendTokenFile, baseUrl: string): boolean {
  return URL.canParse(baseUrl) && stored.backend_origin === new URL(baseUrl).origin;
}

/** What `.auth/backend-token.json` holds for the backend at `baseUrl`: tokens from it, from another (or an unnamed) backend, or none. */
export async function storedLoginFor(
  workspaceDir: string,
  baseUrl: string,
): Promise<"this-backend" | "other-backend" | "none"> {
  const stored = await loadBackendTokenFile(workspaceDir);
  if (!stored) return "none";
  return issuedBy(stored, baseUrl) ? "this-backend" : "other-backend";
}

/**
 * Resolve the bearer token for a backend call, in priority order:
 *   1. the explicit `token` option,
 *   2. the `DOCSX_TOKEN` env var (the CI path),
 *   3. the workspace's stored OAuth tokens (`.auth/backend-token.json`), refreshing them against
 *      the backend when expired (rotated tokens are written back to the file). They are used only
 *      for the backend origin the file names.
 */
export async function resolveBackendToken(opts: {
  baseUrl: string;
  token?: string;
  workspaceDir?: string;
  fetch?: typeof globalThis.fetch;
  now?: number;
}): Promise<string> {
  if (opts.token) return opts.token;
  if (process.env.DOCSX_TOKEN) return process.env.DOCSX_TOKEN;
  const reloginHint = `set DOCSX_TOKEN or run \`docsxai login --backend-url ${shellQuote(redactUrl(opts.baseUrl))} --oauth <workspace-dir>\``;
  if (!opts.workspaceDir) {
    throw new BackendClientError(`no bearer token: ${reloginHint}`);
  }
  const stored = await loadBackendTokenFile(opts.workspaceDir);
  if (!stored) {
    throw new BackendClientError(`no bearer token: ${reloginHint}`);
  }
  if (!issuedBy(stored, opts.baseUrl)) {
    const from = stored.backend_origin
      ? `is for ${redactUrl(stored.backend_origin)}`
      : "does not name its backend";
    throw new BackendClientError(`no bearer token (the stored sign-in ${from}): ${reloginHint}`);
  }
  const now = opts.now ?? Date.now();
  if (stored.expires_at > now + 30_000) return stored.access_token;
  // Expired (or about to), attempt a refresh-token rotation.
  const doFetch = opts.fetch ?? globalThis.fetch;
  const base = opts.baseUrl.replace(/\/+$/, "");
  let refreshed: { access_token: string; refresh_token: string; expires_in: number };
  try {
    const res = await doFetch(`${base}/v1/oauth/token`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "refresh_token",
        refresh_token: stored.refresh_token,
      }).toString(),
      ...requestLimits(),
    });
    if (!res.ok) throw new BackendClientError(`token refresh → ${res.status}`, res.status);
    refreshed = (await res.json()) as typeof refreshed;
  } catch (e) {
    throw new BackendClientError(
      `stored backend token expired and the refresh failed (${redactUrlsIn((e as Error).message)}): ${reloginHint}`,
    );
  }
  const tokens: BackendTokenFile = {
    access_token: refreshed.access_token,
    refresh_token: refreshed.refresh_token,
    expires_at: now + refreshed.expires_in * 1000,
    backend_origin: new URL(opts.baseUrl).origin,
  };
  await saveBackendTokenFile(opts.workspaceDir, tokens);
  return tokens.access_token;
}
