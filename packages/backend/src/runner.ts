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
import { webhookEngineEnv } from "./engine-env.js";
import { denyPrivateAppUrl } from "./app-url.js";
import { MaterializeError, materializeDocPack } from "./materialize.js";
import { quote } from "./publish-summary.js";
import { serverPathHider } from "./server-paths.js";
import type { BackendStore } from "./store.js";
import type { WebhookJob } from "./webhook.js";
import {
  runStrategy,
  spawnCapture,
  type SpawnLike,
  type StrategyDeps,
  type StrategyResult,
} from "./strategy.js";

export { EGRESS_DENY_PRIVATE_ENV, EGRESS_GUARD_ENV, webhookEngineEnv } from "./engine-env.js";

export const ENGINE_BIN_ENV = "DOCSX_ENGINE_BIN";
export const ENGINE_PACKAGE = "@docsxai/engine";
export const ENGINE_BIN_NAME = "docsxai";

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

/** The revision a job names is still being uploaded; the run is recorded as failed against it. */
export class RevisionNotFinalizedError extends Error {
  constructor(
    readonly revisionId: string,
    message: string,
  ) {
    super(message);
    this.name = "RevisionNotFinalizedError";
  }
}

/** The server's own record of a failed strategy: run history holds the text without paths. */
function logStrategyFailure(job: WebhookJob, detail: string, e?: unknown): void {
  const cause = e instanceof Error && e.cause instanceof Error ? `: ${e.cause.message}` : "";
  const text = JSON.stringify(`${detail}${cause}`);
  process.stderr.write(
    `docsxai-backend: webhook strategy failed (${job.event} ${job.delivery_id}): ${text}\n`,
  );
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

  /**
   * The finalized revision the job runs against. `head` is the newest finalized one, found by
   * walking the parents of the project's head; a revision id must itself be finalized.
   */
  private resolveRevision(job: WebhookJob): Revision {
    const get = (id: string) => this.opts.store.getRevision(job.workspace_id, job.project_id, id);
    const wanted = job.config.workspace_rev;
    const named = get(wanted);
    let rev = named;
    while (wanted === "head" && !rev.finalized && rev.parent_revision_id !== null) {
      rev = get(rev.parent_revision_id);
    }
    if (rev.finalized) return rev;
    throw new RevisionNotFinalizedError(
      named.id,
      wanted === "head"
        ? "the project has no finalized revision to run"
        : `revision ${named.id} is not finalized`,
    );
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
    let rev: Revision;
    try {
      rev = this.resolveRevision(job);
    } catch (e) {
      if (e instanceof RevisionNotFinalizedError) {
        this.recordFailedRun(job, e.revisionId, e.message);
      }
      throw e;
    }
    let workspaceDir: string;
    try {
      workspaceDir = this.materializeRevision(job, rev);
    } catch (e) {
      // Run history is readable by project token holders: a file system error names server paths.
      const reason = e instanceof MaterializeError ? e.message : "server file system error";
      this.recordFailedRun(job, rev.id, `workspace could not be materialized: ${reason}`);
      throw e;
    }
    const hidePaths = serverPathHider(workspaceDir);
    const started = Date.now();
    let outcome: RunOutcome;
    try {
      const { code, output } = await spawnCapture(spawnImpl, bin, engineRunArgv(workspaceDir), {
        env: webhookEngineEnv(env),
        cwd: workspaceDir,
      });
      const lastLine = hidePaths(output.trim().split("\n").filter(Boolean).pop() ?? "");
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

    let strategyResult: StrategyResult;
    let thrown: unknown;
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
      thrown = e;
      strategyResult = {
        strategy: job.config.strategy,
        ok: false,
        detail: `strategy failed: ${quote((e as Error).message, workspaceDir)}`,
        log: `strategy failed: ${(e as Error).message}`,
      };
    }
    if (!strategyResult.ok) {
      logStrategyFailure(job, strategyResult.log ?? strategyResult.detail, thrown);
    }
    const { strategy, ok, detail } = strategyResult;
    strategyResult = { strategy, ok, detail: hidePaths(detail) };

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
  private recordFailedRun(job: WebhookJob, revisionId: string, summary: string): void {
    try {
      this.opts.store.appendRun(job.workspace_id, job.project_id, {
        rev: revisionId,
        ok: false,
        duration_ms: 0,
        summary: `[webhook ${job.event} ${job.delivery_id}] ${summary}`,
      });
    } catch {
      // the original failure is the one to report
    }
  }
}
