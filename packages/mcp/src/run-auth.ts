// The login run_flows gives its browser sessions: the engine's `resolveRunAuth` for the default role
// of auth/strategy.yaml, with its failures turned into tool errors. Over HTTP the caller picks
// `baseUrl`, so a login that is sent to the app's origin is only used for the workspace's own
// `app_url`, and error texts name no variable.

import { promises as fs } from "node:fs";
import {
  AuthStrategyConfigError,
  BackendStateCacheError,
  describeFsProblem,
  isConnectionStrategy,
  parseAuthStrategyFile,
  resolveRunAuth,
  resolveWorkspacePathReal,
  WorkspacePathEscapeError,
  type RunAuth,
  type WorkspaceConfig,
} from "@docsxai/engine";
import { backendFailure } from "./backend-failure.js";
import { assertBaseUrlAllowed } from "./http-egress.js";
import { ToolInputError, type ToolContext } from "./shared.js";

async function readDescriptor(workspace: string): Promise<string | undefined> {
  let file: string;
  try {
    file = await resolveWorkspacePathReal(workspace, "auth", "strategy.yaml");
  } catch (e) {
    if (e instanceof WorkspacePathEscapeError) {
      throw new ToolInputError(
        "auth/strategy.yaml escapes the workspace root",
        "keep auth/strategy.yaml inside the workspace directory",
      );
    }
    throw e;
  }
  return fs.readFile(file, "utf8").catch(() => undefined);
}

function sameOrigin(a: string | undefined, b: string | undefined): boolean {
  if (!a || !b || !URL.canParse(a) || !URL.canParse(b)) return false;
  return new URL(a).origin === new URL(b).origin;
}

/** The tool error for a login that could not be loaded; rethrows what it does not know. */
function authToolError(e: unknown, ctx: ToolContext): ToolInputError {
  const problem = describeFsProblem(e);
  if (problem) return new ToolInputError(problem.reason, problem.next);
  const backend = backendFailure(e, ctx);
  if (backend) return new ToolInputError(backend.error, backend.hint);
  if (e instanceof AuthStrategyConfigError || e instanceof BackendStateCacheError) {
    return new ToolInputError(
      ctx.workspaceRoot ? "the role's login is not set up on the server" : e.message,
      "a person has to fix auth/strategy.yaml, or the variables it needs, on the machine that runs " +
        "docsxai-mcp (`docsxai capture-auth <workspace-dir>` checks them), then retry",
    );
  }
  throw e;
}

/** The login for the workspace's default role, or undefined when the workspace configures none. */
export async function loadRunAuth(
  workspace: string,
  opts: { baseURL: string | undefined; config: WorkspaceConfig | null; ctx: ToolContext },
): Promise<RunAuth | undefined> {
  const { baseURL, config, ctx } = opts;
  const text = await readDescriptor(workspace);
  if (text === undefined) return undefined; // no auth configured, run with a fresh context
  let descriptor: ReturnType<typeof parseAuthStrategyFile>;
  try {
    descriptor = parseAuthStrategyFile(text, "auth/strategy.yaml");
  } catch (e) {
    throw new ToolInputError(
      `auth/strategy.yaml does not parse: ${(e as Error).message}`,
      "fix auth/strategy.yaml, then retry",
    );
  }
  const role = descriptor.default_role;
  const roleAuth = descriptor.roles[role]!;
  if (isConnectionStrategy(roleAuth.strategy)) {
    if (ctx.workspaceRoot && !sameOrigin(baseURL, config?.app_url)) {
      throw new ToolInputError(
        `role "${role}" signs in to the origin of app_url only, and baseUrl is another origin`,
        "leave out baseUrl, or have app_url set in the workspace's .docsxai.json",
      );
    }
  } else if (roleAuth.cache.store === "backend") {
    await assertBaseUrlAllowed(config?.backend_url, ctx);
  }
  let auth: RunAuth | null;
  try {
    auth = await resolveRunAuth({ workspaceDir: workspace, role, roleAuth, baseURL });
  } catch (e) {
    throw authToolError(e, ctx);
  }
  if (!auth) {
    throw new ToolInputError(
      `auth/strategy.yaml configures role "${role}" but its cached session is missing or expired`,
      "a person has to capture a session: run `docsxai capture-auth <workspace-dir>` on the " +
        "machine that runs docsxai-mcp, then retry",
    );
  }
  return auth;
}
