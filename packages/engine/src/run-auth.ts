// How a run gets its login, from a role of `auth/strategy.yaml`. Most strategies capture a session
// that `capture-auth` caches, and a run loads it. The connection-level ones (`http-basic`, `mtls`,
// `pat-header`) have no session: a run reads the role's variables each time it starts and hands the
// browser context what it needs. Their credentials stay in memory and are never written to a cache.

import { promises as fs } from "node:fs";
import {
  LocalStorageStateCache,
  makeStrategy,
  parseAuthStrategyFile,
  resolveCredsEnv,
  resolveStateCache,
  type AuthContextOptions,
  type StorageState,
} from "./auth.js";
import { type RoleAuth } from "./doc-pack.js";
import { resolveWorkspacePath } from "./workspace.js";

const CONNECTION_STRATEGIES: ReadonlySet<string> = new Set(["http-basic", "mtls", "pat-header"]);

/** True for a strategy that signs in on every connection and has no session to cache. */
export function isConnectionStrategy(strategy: string): boolean {
  return CONNECTION_STRATEGIES.has(strategy);
}

/** What a browser session needs to be logged in: the matching options of `launchPlaywrightSession`. */
export interface RunAuth {
  storageState: StorageState;
  contextOptions?: AuthContextOptions;
}

export interface RunAuthRequest {
  workspaceDir: string;
  role: string;
  roleAuth: RoleAuth;
  /** The app's base URL; connection-level credentials are bound to its origin. */
  baseURL: string | undefined;
  /** Where the role's credentials are read. Default `process.env`. */
  env?: NodeJS.ProcessEnv;
}

/**
 * Build the login of a connection-level role from its descriptor and environment. Rejects with an
 * `AuthStrategyConfigError` that names what is missing and shows no value.
 */
export async function connectionAuth(req: RunAuthRequest): Promise<RunAuth> {
  const { role, roleAuth } = req;
  const creds = resolveCredsEnv(roleAuth, req.env);
  const { storageState, contextOptions } = await makeStrategy(roleAuth, {}).authenticate({
    creds,
    options: roleAuth.options,
    baseURL: req.baseURL ?? "",
    role,
  });
  return { storageState, ...(contextOptions ? { contextOptions } : {}) };
}

/** The login for a run: built now for a connection-level role, else the cached session, or null when there is no valid one. */
export async function resolveRunAuth(req: RunAuthRequest): Promise<RunAuth | null> {
  if (isConnectionStrategy(req.roleAuth.strategy)) return connectionAuth(req);
  const cache = await resolveStateCache(req.roleAuth, req.workspaceDir);
  const storageState = await cache.load(req.role);
  return storageState ? { storageState } : null;
}

/**
 * The login `inspect` uses: `role`, or the descriptor's default role. Without a readable descriptor
 * it looks for a local session of that role (`editor` when none is named).
 */
export async function resolveInspectAuth(
  workspaceDir: string,
  role: string | undefined,
  baseURL: string | undefined,
): Promise<{ role: string; auth: RunAuth | null }> {
  let name = role;
  let roleAuth: RoleAuth | undefined;
  try {
    const file = resolveWorkspacePath(workspaceDir, "auth", "strategy.yaml");
    const descriptor = parseAuthStrategyFile(await fs.readFile(file, "utf8"));
    name ??= descriptor.default_role;
    roleAuth = descriptor.roles[name];
  } catch {
    // No descriptor, or one that does not parse: `run` and `doctor` report that.
  }
  name ??= "editor";
  if (roleAuth) {
    return {
      role: name,
      auth: await resolveRunAuth({ workspaceDir, role: name, roleAuth, baseURL }),
    };
  }
  const local = new LocalStorageStateCache(resolveWorkspacePath(workspaceDir, ".auth"));
  const storageState = await local.load(name);
  return { role: name, auth: storageState ? { storageState } : null };
}
