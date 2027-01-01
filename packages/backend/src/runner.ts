// The real webhook run executor. Materializes the configured revision's artifacts from the store
// into a temp workspace dir (same-process store reads, no HTTP hop), spawns the engine CLI
// (`docsxai run`), records the outcome in run-history, then routes output through the configured
// strategy. Everything effectful is injectable (spawn, strategy, env) so the whole path is
// unit-testable with a fake engine bin.

import { spawn as nodeSpawn } from "node:child_process";
import { createRequire } from "node:module";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { Revision } from "./api.js";
import { engineRunArgv } from "./engine-argv.js";
import { denyPrivateAppUrl, isEnvFlagOff } from "./app-url.js";
import { MaterializeError, materializeDocPack } from "./materialize.js";
import type { BackendStore } from "./store.js";
import type { WebhookJob } from "./webhook.js";
import {
  runStrategy,
  spawnCapture,
  type SpawnLike,
  type StrategyDeps,
  type StrategyResult,
} from "./strategy.js";

export const ENGINE_BIN_ENV = "DOCSX_ENGINE_BIN";
export const ENGINE_PACKAGE = "@docsxai/engine";
export const ENGINE_BIN_NAME = "docsxai";
export const EGRESS_GUARD_ENV = "DOCSX_EGRESS_GUARD";
export const EGRESS_DENY_PRIVATE_ENV = "DOCSX_EGRESS_DENY_PRIVATE";

/**
 * The environment a webhook run's engine gets: its request guard is on unless the operator set
 * `DOCSX_EGRESS_GUARD` to an off value (`0`, `false`, `no`), and it refuses private-network
 * addresses too when the backend refuses them in an `app_url` and `DOCSX_EGRESS_DENY_PRIVATE`
 * is not set. A value that is neither on nor off leaves the guard on.
 */
export function webhookEngineEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const denyPrivate = env[EGRESS_DENY_PRIVATE_ENV] === undefined && denyPrivateAppUrl(env);
  return {
    ...env,
    ...(isEnvFlagOff(env[EGRESS_GUARD_ENV]) ? {} : { [EGRESS_GUARD_ENV]: "1" }),
    ...(denyPrivate ? { [EGRESS_DENY_PRIVATE_ENV]: "1" } : {}),
  };
}

/**
 * Resolve the engine CLI like the engine resolves its viewer bin:
 *   1. `DOCSX_ENGINE_BIN` env override (a path to the bin script);
 *   2. the installed `@docsxai/engine` package's `docsxai` bin entry;
 *   3. bare `docsxai` on PATH.
 */
export function resolveEngineBin(env: NodeJS.ProcessEnv = process.env): string {
  const fromEnv = env[ENGINE_BIN_ENV];
  if (fromEnv && fs.existsSync(fromEnv)) return fromEnv;
  try {
    const require_ = createRequire(import.meta.url);
    const manifestPath = require_.resolve(`${ENGINE_PACKAGE}/package.json`);
    const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8")) as {
      bin?: string | Record<string, string>;
    };
    const rel = typeof manifest.bin === "string" ? manifest.bin : manifest.bin?.[ENGINE_BIN_NAME];
    if (rel) {
      const abs = path.resolve(path.dirname(manifestPath), rel);
      if (fs.existsSync(abs)) return abs;
    }
  } catch {
    // not installed next to the backend, fall through to PATH
  }
  return ENGINE_BIN_NAME;
}

/**
 * Replaces the temp workspace's path in a text. Run history and pull request comments are read by
 * people without access to the server, and the engine's last line can be a command naming the path.
 */
function pathHider(workspaceDir: string): (text: string) => string {
  const real = fs.realpathSync(workspaceDir);
  return (text) => text.replaceAll(real, "[workspace]").replaceAll(workspaceDir, "[workspace]");
}

/** Why a strategy threw, for run history. A file system error names server paths. */
function strategyFailure(e: unknown): string {
  if (typeof (e as NodeJS.ErrnoException).path === "string") return "server file system error";
  return (e as Error).message;
}

/** Outcome of one engine invocation (before strategy routing). */
export interface RunOutcome {
  ok: boolean;
  exit_code: number | null;
  duration_ms: number;
  summary: string;
  workspace_dir: string;
}

export interface SpawnRunnerOptions {
  store: BackendStore;
  /** Engine bin override (tests point this at a fixture script). Default: {@link resolveEngineBin}. */
  engineBin?: string;
  spawnImpl?: SpawnLike;
  env?: NodeJS.ProcessEnv;
  /** Base dir for materialized temp workspaces. Default: `os.tmpdir()`. */
  workRoot?: string;
  /** Strategy executor override (default: the real {@link runStrategy}). */
  strategy?: (job: WebhookJob, outcome: RunOutcome, deps: StrategyDeps) => Promise<StrategyResult>;
  /** Extra deps threaded into the default strategy executor (fetch, token provider, API base). */
  strategyDeps?: StrategyDeps;
  /** Keep the materialized workspace dir for inspection instead of deleting it. */
  keepWorkspace?: boolean;
}

/**
 * Executes one webhook job end-to-end: materialize → run engine → append run-history → strategy.
 * Plug `executeRun` into a `QueuedDispatcher`.
 */
export class SpawnRunner {
  constructor(private readonly opts: SpawnRunnerOptions) {}

  /**
   * Pull the configured revision's artifacts into a fresh temp workspace dir, laid out the way
   * `docsxai run <dir>` reads one (see {@link materializeDocPack}), with the project's `app_url` in
   * `.docsxai.json`. The dir is removed again when a payload cannot be laid out.
   */
  materializeWorkspace(job: WebhookJob): string {
    return this.materializeRevision(job, this.resolveRevision(job));
  }

  private resolveRevision(job: WebhookJob): Revision {
    return this.opts.store.getRevision(job.workspace_id, job.project_id, job.config.workspace_rev);
  }

  private materializeRevision(job: WebhookJob, rev: Revision): string {
    const { store, workRoot } = this.opts;
    const { app_url: appUrl } = store.getProject(job.workspace_id, job.project_id);
    const dir = fs.mkdtempSync(path.join(workRoot ?? os.tmpdir(), "docsxai-webhook-"));
    try {
      materializeDocPack(
        dir,
        {
          store,
          workspaceId: job.workspace_id,
          projectId: job.project_id,
          revisionId: rev.id,
          artifacts: rev.artifacts,
        },
        {
          ...(appUrl ? { appUrl } : {}),
          denyPrivateAppUrl: denyPrivateAppUrl(this.opts.env ?? process.env),
        },
      );
      fs.writeFileSync(
        path.join(dir, "webhook-job.json"),
        JSON.stringify(
          { delivery_id: job.delivery_id, event: job.event, repo: job.repo, revision_id: rev.id },
          null,
          2,
        ) + "\n",
      );
    } catch (e) {
      fs.rmSync(dir, { recursive: true, force: true });
      throw e;
    }
    return dir;
  }

  async executeRun(job: WebhookJob): Promise<RunOutcome & { strategy?: StrategyResult }> {
    const { store } = this.opts;
    const env = this.opts.env ?? process.env;
    const bin = this.opts.engineBin ?? resolveEngineBin(env);
    const spawnImpl: SpawnLike = this.opts.spawnImpl ?? nodeSpawn;

    // Resolved once: `head` can move while the engine runs, and the run belongs to this revision.
    const rev = this.resolveRevision(job);
    let workspaceDir: string;
    try {
      workspaceDir = this.materializeRevision(job, rev);
    } catch (e) {
      // Run history is readable by project token holders: a file system error names server paths.
      const reason = e instanceof MaterializeError ? e.message : "server file system error";
      this.recordFailedRun(job, rev, `workspace could not be materialized: ${reason}`);
      throw e;
    }
    const hidePath = pathHider(workspaceDir);
    const started = Date.now();
    let outcome: RunOutcome;
    try {
      const { code, output } = await spawnCapture(spawnImpl, bin, engineRunArgv(workspaceDir), {
        env: webhookEngineEnv(env),
        cwd: workspaceDir,
      });
      const lastLine = hidePath(output.trim().split("\n").filter(Boolean).pop() ?? "");
      outcome = {
        ok: code === 0,
        exit_code: code,
        duration_ms: Date.now() - started,
        summary: lastLine || `engine exited ${code}`,
        workspace_dir: workspaceDir,
      };
    } catch (e) {
      outcome = {
        ok: false,
        exit_code: null,
        duration_ms: Date.now() - started,
        summary: `engine run failed: ${(e as Error).message}`,
        workspace_dir: workspaceDir,
      };
    }

    let strategyResult: StrategyResult | undefined;
    try {
      const exec = this.opts.strategy ?? runStrategy;
      strategyResult = await exec(job, outcome, {
        spawnImpl,
        env,
        engineBin: bin,
        store,
        ...this.opts.strategyDeps,
      });
    } catch (e) {
      strategyResult = {
        strategy: job.config.strategy,
        ok: false,
        detail: `strategy failed: ${strategyFailure(e)}`,
      };
    }
    strategyResult = { ...strategyResult, detail: hidePath(strategyResult.detail) };

    try {
      store.appendRun(job.workspace_id, job.project_id, {
        rev: rev.id,
        ok: outcome.ok && strategyResult.ok,
        duration_ms: outcome.duration_ms,
        summary: `[webhook ${job.event} ${job.delivery_id}] ${outcome.summary}; ${strategyResult.strategy}: ${strategyResult.detail}`,
      });
    } finally {
      if (!this.opts.keepWorkspace) fs.rmSync(workspaceDir, { recursive: true, force: true });
    }
    return { ...outcome, strategy: strategyResult };
  }

  /** Leave a failed row for a job that never reached the engine; a store error here must not mask the cause. */
  private recordFailedRun(job: WebhookJob, rev: Revision, summary: string): void {
    try {
      this.opts.store.appendRun(job.workspace_id, job.project_id, {
        rev: rev.id,
        ok: false,
        duration_ms: 0,
        summary: `[webhook ${job.event} ${job.delivery_id}] ${summary}`,
      });
    } catch {
      // the original failure is the one to report
    }
  }
}
