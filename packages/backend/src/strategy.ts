// Webhook output strategies, where a webhook-triggered run's result goes. One strategy per
// project, named in the webhook config:
//   pr-comment      → post the run summary as a GitHub PR issue-comment (commit comment on push)
//   viewer-refresh  → re-render the viewer from the materialized workspace, store it as a blob
//   wiki-push       → export the workspace's ADF projection with the engine, then invoke the
//                     project's configured publisher plugin (engine plugin contract:
//                     package.json `docsxai` manifest + register(api) module) from an operator dir
// Every effect is injected (fetch, spawn, token provider, store) so strategies test with fakes.

import type { ChildProcess } from "node:child_process";
import { StringDecoder } from "node:string_decoder";
import { pathToFileURL } from "node:url";
import * as fs from "node:fs";
import * as path from "node:path";
import {
  ADF_PROJECTION_FILE,
  RENDER_OUT_DIR,
  engineExportAdfArgv,
  engineRenderArgv,
} from "./engine-argv.js";
import { webhookEngineEnv } from "./engine-env.js";
import {
  partialPages,
  publishDetail,
  publishStoppedDetail,
  type PublishOutcome,
} from "./publish-summary.js";
import {
  pluginConfigProblem,
  pluginDirs,
  PublisherLoadError,
  publisherSecretsEnv,
  registerModulePath,
} from "./publisher-policy.js";
import type { BackendStore } from "./store.js";
import type { WebhookJob } from "./webhook.js";

/** The slice of `child_process.spawn` the strategies use (injectable). */
export type SpawnLike = (
  command: string,
  args: string[],
  options: { env?: NodeJS.ProcessEnv; cwd?: string },
) => Pick<ChildProcess, "stdout" | "stderr" | "on"> & Partial<Pick<ChildProcess, "kill">>;

const DEFAULT_SPAWN_TIMEOUT_MS = 10 * 60 * 1000;
const DEFAULT_KILL_GRACE_MS = 5_000;
const MAX_REAP_GRACE_MS = 250;

/**
 * Spawn a process and capture exit code + combined output (the last 64 KiB). A rejection's message
 * ends up in run history and pull request comments, so it never names the command or a path.
 */
export function spawnCapture(
  spawnImpl: SpawnLike,
  command: string,
  args: string[],
  opts: {
    env?: NodeJS.ProcessEnv;
    cwd?: string;
    timeoutMs?: number;
    killGraceMs?: number;
  } = {},
): Promise<{ code: number | null; output: string }> {
  return new Promise((resolve, reject) => {
    // .js bins run through the current node, fixture bins in tests aren't chmod+x.
    const viaNode = /\.(c|m)?js$/.test(command);
    const child = spawnImpl(
      viaNode ? process.execPath : command,
      viaNode ? [command, ...args] : args,
      {
        env: { ...process.env, ...opts.env },
        ...(opts.cwd !== undefined ? { cwd: opts.cwd } : {}),
      },
    );
    const stdoutDecoder = new StringDecoder("utf8");
    const stderrDecoder = new StringDecoder("utf8");
    let output = "";
    const cap = 64 * 1024;
    // Keep the tail: the last line (the engine's summary) is the one callers read.
    const append = (text: string) => {
      if (text) output = (output + text).slice(-cap);
    };
    const timeoutMs = opts.timeoutMs ?? DEFAULT_SPAWN_TIMEOUT_MS;
    const killGraceMs = opts.killGraceMs ?? DEFAULT_KILL_GRACE_MS;
    let settled = false;
    let timedOut = false;
    let timeoutTimer: ReturnType<typeof setTimeout> | undefined;
    let killTimer: ReturnType<typeof setTimeout> | undefined;
    let reapTimer: ReturnType<typeof setTimeout> | undefined;

    const clearTimers = () => {
      if (timeoutTimer !== undefined) {
        clearTimeout(timeoutTimer);
        timeoutTimer = undefined;
      }
      if (killTimer !== undefined) {
        clearTimeout(killTimer);
        killTimer = undefined;
      }
      if (reapTimer !== undefined) {
        clearTimeout(reapTimer);
        reapTimer = undefined;
      }
    };

    const failTimeout = () => {
      if (settled) return;
      settled = true;
      clearTimers();
      reject(new Error(`timed out after ${timeoutMs}ms`));
    };

    if (timeoutMs > 0) {
      timeoutTimer = setTimeout(() => {
        timedOut = true;
        try {
          child.kill?.("SIGTERM");
        } catch {
          // Process may have exited before SIGTERM was delivered.
        }
        killTimer = setTimeout(() => {
          try {
            child.kill?.("SIGKILL");
          } catch {
            // Process may have exited before SIGKILL was delivered.
          }
          reapTimer = setTimeout(failTimeout, Math.min(killGraceMs, MAX_REAP_GRACE_MS));
          reapTimer.unref?.();
        }, killGraceMs);
        killTimer.unref?.();
      }, timeoutMs);
      timeoutTimer.unref?.();
    }

    child.stdout?.on("data", (chunk: Buffer | string) => {
      append(typeof chunk === "string" ? chunk : stdoutDecoder.write(chunk));
    });
    child.stderr?.on("data", (chunk: Buffer | string) => {
      append(typeof chunk === "string" ? chunk : stderrDecoder.write(chunk));
    });
    child.on("error", (err: Error) => {
      if (settled) return;
      settled = true;
      clearTimers();
      const code = (err as NodeJS.ErrnoException).code;
      reject(new Error(`could not start${code ? ` (${code})` : ""}`, { cause: err }));
    });
    child.on("close", (code: number | null) => {
      if (settled) return;
      settled = true;
      clearTimers();
      append(stdoutDecoder.end());
      append(stderrDecoder.end());
      if (timedOut) {
        reject(new Error(`timed out after ${timeoutMs}ms`));
        return;
      }
      resolve({ code, output });
    });
  });
}

/** What the strategy needs to know about the run it is routing. */
export interface StrategyRunInfo {
  ok: boolean;
  summary: string;
  /** The materialized temp workspace the engine ran against. */
  workspace_dir: string;
}

export interface StrategyResult {
  strategy: string;
  ok: boolean;
  detail: string;
  /** The uncut text for the server's error output, when `detail` is a shorter form. Never stored. */
  log?: string;
}

export interface StrategyDeps {
  fetchImpl?: typeof fetch;
  spawnImpl?: SpawnLike;
  /** GitHub token source, installation-token wiring goes here (set up by hand). Default: `GITHUB_APP_TOKEN` env. */
  tokenProvider?: () => Promise<string>;
  /** Engine bin for `viewer-refresh` (SpawnRunner threads its resolved bin through). */
  engineBin?: string;
  /** GitHub REST base, tests point this at a local fake. Default `https://api.github.com`. */
  githubApiBase?: string;
  env?: NodeJS.ProcessEnv;
  /** Store access for recording rendered artifacts (`viewer-refresh`). */
  store?: BackendStore;
}

export async function runStrategy(
  job: WebhookJob,
  run: StrategyRunInfo,
  deps: StrategyDeps = {},
): Promise<StrategyResult> {
  switch (job.config.strategy) {
    case "pr-comment":
      return prComment(job, run, deps);
    case "viewer-refresh":
      return viewerRefresh(job, run, deps);
    case "wiki-push":
      return wikiPush(job, run, deps);
    default:
      return {
        strategy: String(job.config.strategy),
        ok: false,
        detail: `unknown strategy "${String(job.config.strategy)}"`,
      };
  }
}

// --- pr-comment --------------------------------------------------------------

const SHA_HEX_RE = /^[0-9a-f]{40}$/i;
const GITHUB_FETCH_TIMEOUT_MS = 30_000;

async function prComment(
  job: WebhookJob,
  run: StrategyRunInfo,
  deps: StrategyDeps,
): Promise<StrategyResult> {
  const env = deps.env ?? process.env;
  const fetchImpl = deps.fetchImpl ?? fetch;
  const token = deps.tokenProvider ? await deps.tokenProvider() : env.GITHUB_APP_TOKEN;
  if (!token) {
    return {
      strategy: "pr-comment",
      ok: false,
      detail: "no GitHub token (set GITHUB_APP_TOKEN or inject a tokenProvider)",
    };
  }
  const base = (deps.githubApiBase ?? "https://api.github.com").replace(/\/+$/, "");
  const p = job.payload as {
    pull_request?: { number?: number };
    head_commit?: { id?: string };
    after?: string;
  };
  const prNumber = p.pull_request?.number;
  const sha = p.head_commit?.id ?? p.after;
  let url: string;
  let where: string;
  if (typeof prNumber === "number" && Number.isInteger(prNumber) && prNumber > 0) {
    url = `${base}/repos/${job.repo}/issues/${prNumber}/comments`;
    where = `PR #${prNumber}`;
  } else if (typeof sha === "string" && SHA_HEX_RE.test(sha)) {
    url = `${base}/repos/${job.repo}/commits/${sha}/comments`;
    where = `commit ${sha.slice(0, 12)}`;
  } else {
    return {
      strategy: "pr-comment",
      ok: false,
      detail: "payload has neither a valid pull_request.number nor a valid head commit sha",
    };
  }
  const body = [
    `### docsxai run ${run.ok ? "passed" : "failed"}`,
    "",
    run.summary,
    "",
    `<sub>delivery \`${job.delivery_id}\` · event \`${job.event}\`</sub>`,
  ].join("\n");
  const res = await fetchImpl(url, {
    method: "POST",
    headers: {
      authorization: `Bearer ${token}`,
      accept: "application/vnd.github+json",
      "content-type": "application/json",
      "user-agent": "docsxai-backend",
    },
    body: JSON.stringify({ body }),
    redirect: "error",
    signal: AbortSignal.timeout(GITHUB_FETCH_TIMEOUT_MS),
  });
  try {
    return {
      strategy: "pr-comment",
      ok: res.ok,
      detail: res.ok ? `commented on ${where}` : `GitHub API ${res.status} posting to ${where}`,
    };
  } finally {
    await res.body?.cancel().catch(() => undefined);
  }
}

// --- viewer-refresh -----------------------------------------------------------

async function viewerRefresh(
  job: WebhookJob,
  run: StrategyRunInfo,
  deps: StrategyDeps,
): Promise<StrategyResult> {
  const spawnImpl = deps.spawnImpl;
  if (!spawnImpl) {
    const { spawn } = await import("node:child_process");
    return viewerRefresh(job, run, { ...deps, spawnImpl: spawn });
  }
  const bin = deps.engineBin ?? "docsxai";
  const outDir = path.join(run.workspace_dir, RENDER_OUT_DIR);
  const { code, output } = await spawnCapture(spawnImpl, bin, engineRenderArgv(run.workspace_dir), {
    env: deps.env ?? process.env,
    cwd: run.workspace_dir,
  });
  if (code !== 0) {
    return {
      strategy: "viewer-refresh",
      ok: false,
      detail: `render exited ${code}: ${output.trim().split("\n").pop() ?? ""}`,
    };
  }
  const indexPath = path.join(outDir, "index.html");
  const indexStat = fs.lstatSync(indexPath, { throwIfNoEntry: false });
  if (deps.store && indexStat?.isFile()) {
    const ref = deps.store.putBlob(fs.readFileSync(indexPath));
    return {
      strategy: "viewer-refresh",
      ok: true,
      detail: `viewer re-rendered (index sha256 ${ref.sha256}, ${ref.bytes} bytes)`,
    };
  }
  return { strategy: "viewer-refresh", ok: true, detail: "viewer re-rendered" };
}

// --- wiki-push ----------------------------------------------------------------

/** Engine publisher contract (mirrors `@docsxai/engine` plugin types, no dep needed). */
interface PublisherPluginLike {
  publish(ctx: {
    workspaceDir: string;
    projection: unknown;
    artifactsDir: string;
    config: Record<string, unknown>;
    secretsEnv: Record<string, string>;
    log: { info(m: string): void; warn(m: string): void; error(m: string): void };
  }): Promise<PublishOutcome>;
}

type Publishers = Map<string, PublisherPluginLike>;
type RegisterFn = (api: {
  registerPublisher(name: string, impl: PublisherPluginLike): void;
}) => unknown;

/** Load the plugin in `dir`, number `position` in the operator's list, into `publishers`. */
async function loadPublisherDir(
  dir: string,
  position: number,
  publishers: Publishers,
): Promise<void> {
  const refuse = (reason: string, cause?: unknown): never => {
    throw new PublisherLoadError(position, reason, cause);
  };
  if (!path.isAbsolute(dir)) return refuse("is not an absolute path");
  let pkg: { docsxai?: { namespace?: string; register?: string } } | null;
  try {
    pkg = JSON.parse(fs.readFileSync(path.join(dir, "package.json"), "utf8")) as typeof pkg;
  } catch (e) {
    return refuse("has no readable package.json", e);
  }
  const ns = pkg?.docsxai?.namespace;
  const register = pkg?.docsxai?.register;
  if (!ns || !register) return refuse("has no docsxai { namespace, register } in package.json");
  let entry: string | undefined;
  try {
    entry = registerModulePath(dir, register);
  } catch (e) {
    return refuse("names a register module that is missing", e);
  }
  if (!entry) return refuse("names a register module outside the plugin directory");
  let mod: { register?: unknown; default?: unknown };
  try {
    mod = (await import(pathToFileURL(entry).href)) as typeof mod;
  } catch (e) {
    return refuse("has a register module that does not load", e);
  }
  const fn = mod.register ?? mod.default;
  if (typeof fn !== "function") return refuse("has a register module without a register function");
  try {
    await (fn as RegisterFn)({
      registerPublisher: (bare, impl) => publishers.set(`${ns}:${bare}`, impl),
    });
  } catch (e) {
    return refuse("has a register function that failed", e);
  }
}

/**
 * Load publisher plugins the way the engine does (package.json `docsxai` manifest naming a
 * register(api) module; registered names auto-prefixed `<ns>:<name>`) from the operator's
 * `DOCSX_BACKEND_PLUGIN_DIRS`. Nothing from the webhook config or the workspace picks a dir.
 */
async function loadPublishers(env: NodeJS.ProcessEnv): Promise<Publishers> {
  const publishers: Publishers = new Map();
  for (const [i, dir] of pluginDirs(env).entries()) await loadPublisherDir(dir, i + 1, publishers);
  return publishers;
}

/** The line an `export adf` failure explains itself on, without the follow-up command below it. */
function exportFailureLine(output: string): string {
  const lines = output.split("\n").filter((l) => l.trim() !== "");
  return (lines.filter((l) => l.startsWith("export adf: ")).at(-1) ?? lines.at(-1) ?? "").trim();
}

/** True for a regular file whose real path is under `dir`. */
function isFileInside(dir: string, file: string): boolean {
  if (!fs.lstatSync(file, { throwIfNoEntry: false })?.isFile()) return false;
  return fs.realpathSync(file).startsWith(fs.realpathSync(dir) + path.sep);
}

/** Run the engine's `export adf` on the workspace and read the projection it writes. */
async function exportProjection(
  job: WebhookJob,
  run: StrategyRunInfo,
  deps: StrategyDeps,
): Promise<{ projection: unknown } | { problem: string }> {
  const dir = run.workspace_dir;
  const mode = job.config.plugin_config?.mode === "page-tree" ? "page-tree" : undefined;
  const { code, output } = await spawnCapture(
    deps.spawnImpl ?? (await import("node:child_process")).spawn,
    deps.engineBin ?? "docsxai",
    engineExportAdfArgv(dir, mode),
    { env: webhookEngineEnv(deps.env ?? process.env), cwd: dir },
  );
  if (code !== 0) return { problem: `export exited ${code}: ${exportFailureLine(output)}` };
  const file = path.join(dir, ADF_PROJECTION_FILE);
  if (!isFileInside(dir, file)) return { problem: "the export left no projection file" };
  try {
    return { projection: JSON.parse(fs.readFileSync(file, "utf8")) as unknown };
  } catch {
    return { problem: "the exported projection is not readable JSON" };
  }
}

async function wikiPush(
  job: WebhookJob,
  run: StrategyRunInfo,
  deps: StrategyDeps,
): Promise<StrategyResult> {
  const failed = (detail: string): StrategyResult => ({ strategy: "wiki-push", ok: false, detail });
  if (!run.ok) return failed("nothing published because the run failed");
  const pluginName = job.config.plugin;
  if (!pluginName) return failed("no publisher plugin configured");
  const env = deps.env ?? process.env;
  const problem = pluginConfigProblem(job.config.plugin_config, env);
  if (problem) return failed(problem);
  const publishers = await loadPublishers(env);
  const publisher = publishers.get(pluginName);
  if (!publisher) {
    const loaded = [...publishers.keys()].join(", ") || "none";
    return failed(`publisher "${pluginName}" not found (loaded: ${loaded})`);
  }
  const exported = await exportProjection(job, run, deps);
  if ("problem" in exported) return failed(exported.problem);
  const log = {
    info: () => {},
    warn: () => {},
    error: () => {},
  };
  let result: PublishOutcome;
  try {
    result = await publisher.publish({
      workspaceDir: run.workspace_dir,
      projection: exported.projection,
      artifactsDir: run.workspace_dir,
      config: job.config.plugin_config ?? {},
      secretsEnv: publisherSecretsEnv(env),
      log,
    });
  } catch (e) {
    const pages = partialPages(e);
    if (pages.length === 0) throw e;
    const log = `publishing stopped: ${e instanceof Error ? e.message : String(e)}`;
    return { ...failed(publishStoppedDetail(e, pages, run.workspace_dir)), log };
  }
  return {
    strategy: "wiki-push",
    ok: result.ok,
    detail: publishDetail(result, run.workspace_dir),
  };
}
