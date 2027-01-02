// The flow-execution loop behind `docsxai run`: one Playwright session per unit (a flow, or one
// matrix variant of a flow), a worker pool for `--concurrency`, and the write of each unit's
// annotations.json under an output root (`docs/<flow>/`, or `docs/<flow>/<variant>/` for a matrix).
// Split out of the CLI handler so `run --verify-determinism` drives the identical code path against
// an isolated output root instead of the workspace.

import { promises as fs } from "node:fs";
import { writeFileAtomic } from "./atomic-write.js";
import { waitForBrowserClose } from "./browser-wait.js";
import { type AuthContextOptions, type StorageState } from "./auth.js";
import { browserBuildOf } from "./browser-build.js";
import { type FlowFile } from "./doc-pack.js";
import { FlowExecutionError } from "./flow-halt.js";
import { expandFlows, type FlowVariant } from "./flow-matrix.js";
import { runFlow } from "./flow-runtime.js";
import { launchPlaywrightSession } from "./playwright-driver.js";
import { resolveWorkspacePathReal } from "./workspace.js";
import { describeBrowserLaunch } from "./browser-launch-error.js";
import { fsErrorCode } from "./cli-messages.js";

export interface RunFlowsOptions {
  /** The workspace: flows, auth and `upload` sources resolve against it. */
  projectDir: string;
  /** Where `docs/<flow>/…` is written. The workspace itself for a plain `run`. */
  outputRoot: string;
  /** Flows to run. A flow with a `matrix` runs once per variant (see `expandFlow`). */
  flows: FlowFile[];
  /** Run only the matrix variant with this id; other variants and flows without a matrix are skipped. */
  variant?: string | undefined;
  storageState?: StorageState | undefined;
  /** Connection-level login of the role (HTTP Basic, client certificate, token header). */
  contextOptions?: AuthContextOptions | undefined;
  baseURL?: string | undefined;
  headed: boolean;
  ignoreHTTPSErrors: boolean;
  cdpEndpoint?: string | undefined;
  stopAfter?: string | undefined;
  startFrom?: string | undefined;
  pause: boolean;
  /** `annotations.obstacles` from the workspace config. */
  obstacles: boolean;
  concurrency: number;
  /**
   * Device pixels per CSS pixel (1 to 4). Absent: the browser default of 1 and an annotations.json
   * with no `device_scale_factor`. Ignored with `cdpEndpoint`.
   */
  deviceScaleFactor?: number | undefined;
  /** Progress lines (`run: …`). stdout for `run`; stderr in verify mode so stdout stays the report. */
  progress: (line: string) => void;
}

/** `<flow>` for a flow without a matrix, `<flow>/<variant>` for a variant (the name `render` and `burn` use). */
export function unitLabel(unit: FlowVariant): string {
  return unit.id ? `${unit.flow.name}/${unit.id}` : unit.flow.name;
}

/** The units `opts` selects: every flow expanded, narrowed to `opts.variant` when it is set. */
function selectUnits(opts: Pick<RunFlowsOptions, "flows" | "variant">): FlowVariant[] {
  const units = expandFlows(opts.flows);
  return opts.variant ? units.filter((u) => u.id === opts.variant) : units;
}

/** A unit that did not finish. `flow` is the unit label; `step` is set when the runtime halted on a step. */
export interface FlowFailure {
  flow: string;
  step: string | null;
  message: string;
  /** The command that fixes the failure, when the runtime knows it (a browser that would not start). */
  next?: string;
}

export interface RunFlowsResult {
  okCount: number;
  failures: FlowFailure[];
}

/**
 * Merge a `--start-from` partial run into the annotations file already on disk, by step id. An
 * existing file that cannot be read or is not an annotations file is replaced by the fresh
 * annotations alone, and `warn` says so.
 */
async function mergeAnnotations(
  annotationsPath: string,
  fresh: Awaited<ReturnType<typeof runFlow>>["annotations"],
  warn: (message: string) => void,
): Promise<typeof fresh> {
  let existing: typeof fresh;
  try {
    existing = JSON.parse(await fs.readFile(annotationsPath, "utf8")) as typeof fresh;
  } catch (e) {
    // No existing file: nothing to merge.
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") {
      warn(
        `${annotationsPath} cannot be read (${(e as Error).message}), the earlier steps are dropped`,
      );
    }
    return fresh;
  }
  if (!Array.isArray(existing?.annotations)) {
    warn(`${annotationsPath} is not an annotations file, the earlier steps are dropped`);
    return fresh;
  }
  // Boxes are in screenshot pixels: earlier steps captured at another scale would be mislabelled.
  const scaleOf = (f: { device_scale_factor?: number }) => f.device_scale_factor ?? 1;
  if (scaleOf(existing) !== scaleOf(fresh)) {
    warn(
      `${annotationsPath} was captured at device scale ${scaleOf(existing)}, this run at ${scaleOf(fresh)}, the earlier steps are dropped`,
    );
    return fresh;
  }
  const newStepIds = new Set(fresh.annotations.map((a) => a.step));
  const merged = [
    ...existing.annotations.filter((a) => !newStepIds.has(a.step)),
    ...fresh.annotations,
  ];
  return { ...fresh, annotations: merged };
}

/** Execute `opts.flows`, up to `opts.concurrency` at a time, each in its own browser session. */
export async function runFlowsInSessions(opts: RunFlowsOptions): Promise<RunFlowsResult> {
  const { projectDir, outputRoot, startFrom, stopAfter, pause } = opts;
  const tag = opts.concurrency > 1 ? (name: string) => `run [${name}]: ` : () => "run: ";
  const say = (line: string) => opts.progress(line);
  const failures: FlowFailure[] = [];

  async function runOne(unit: FlowVariant): Promise<boolean> {
    const { flow } = unit;
    const name = unitLabel(unit);
    // A flow takes seconds to minutes; this line shows a log reader which one is in flight.
    say(`${tag(name)}${name}, starting\n`);
    let session;
    try {
      // When attaching to an existing Chrome via --cdp, the operator owns its auth state, don't
      // load cached `storageState` over it (would replace cookies). When launching fresh, do.
      session = await launchPlaywrightSession({
        baseURL: opts.baseURL,
        headed: opts.headed,
        ignoreHTTPSErrors: opts.ignoreHTTPSErrors,
        ...(opts.cdpEndpoint
          ? { connectOverCdp: opts.cdpEndpoint }
          : { storageState: opts.storageState, contextOptions: opts.contextOptions }),
        ...(flow.environment ? { environment: flow.environment } : {}),
        ...(opts.deviceScaleFactor !== undefined
          ? { deviceScaleFactor: opts.deviceScaleFactor }
          : {}),
        docPackRoot: projectDir,
        outputRoot,
      });
    } catch (e) {
      const problem = describeBrowserLaunch((e as Error).message, opts.cdpEndpoint);
      const reason = problem.reason;
      process.stderr.write(`${tag(name)}${reason}\n`);
      failures.push({
        flow: name,
        step: null,
        message: reason,
        ...(problem.next ? { next: problem.next } : {}),
      });
      return false;
    }
    try {
      const browserBuild = browserBuildOf(session);
      const result = await runFlow(flow, session.driver, {
        resolveLocator: (n) => flow.locators[n],
        ...(unit.info ? { variant: unit.info } : {}),
        ...(stopAfter ? { stopAfter } : {}),
        ...(startFrom ? { startFrom } : {}),
        ...(opts.obstacles ? { obstacles: true } : {}),
        ...(opts.deviceScaleFactor !== undefined
          ? { deviceScaleFactor: opts.deviceScaleFactor }
          : {}),
        ...(browserBuild ? { browserBuild } : {}),
      });
      const docSegments = ["docs", flow.name, ...(unit.id ? [unit.id] : [])];
      // Flow names and variant ids come from the flow-files, resolve symlink-aware before mkdir.
      const docDir = await resolveWorkspacePathReal(outputRoot, ...docSegments);
      await fs.mkdir(docDir, { recursive: true });
      const annotationsPath = await resolveWorkspacePathReal(
        outputRoot,
        ...docSegments,
        "annotations.json",
      );
      // With `startFrom`, only the post-startFrom steps emit annotations, merge them into the
      // existing file (if any) by step id so the prior steps' annotations stay in place. Same
      // story for screenshots (they live as separate PNGs and are simply not re-captured).
      const toWrite = startFrom
        ? await mergeAnnotations(annotationsPath, result.annotations, (m) =>
            say(`${tag(name)}warning: ${m}\n`),
          )
        : result.annotations;
      await writeFileAtomic(annotationsPath, JSON.stringify(toWrite, null, 2) + "\n", "utf8");
      say(
        `${tag(name)}${name}, ${result.steps.length} step(s) executed, ${result.annotations.annotations.length} annotation(s) ${startFrom ? "merged" : "written"}\n`,
      );
      return true;
    } catch (e) {
      const code = fsErrorCode(e);
      const message = code
        ? `cannot write the outputs under ${outputRoot} (${code}): ${(e as Error).message}`
        : (e as Error).message;
      process.stderr.write(`${tag(name)}${message}\n`);
      failures.push({
        flow: name,
        step: e instanceof FlowExecutionError ? e.stepId : null,
        message,
      });
      return false;
    } finally {
      // Cleanup failures never replace the flow's own result or stop the other workers.
      if (pause) {
        say("run: --pause, browser is open at the last step run; close it to exit.\n");
        await waitForBrowserClose(session.browser).catch(() => undefined);
      }
      await session.close().catch((e: Error) => {
        process.stderr.write(`${tag(name)}warning: closing the browser failed: ${e.message}\n`);
      });
    }
  }

  const units = selectUnits(opts);
  let idx = 0;
  let okCount = 0;
  async function worker(): Promise<void> {
    while (idx < units.length) {
      const unit = units[idx++]!;
      // A throw that escapes runOne would reject the whole pool and leave the other workers running
      // unobserved, so it counts as this unit's failure instead.
      const ok = await runOne(unit).catch((e: Error) => {
        failures.push({ flow: unitLabel(unit), step: null, message: e.message });
        return false;
      });
      if (ok) okCount++;
    }
  }
  const workers = Math.min(opts.concurrency, units.length);
  const noun = units.some((u) => u.id) ? "flow variants" : "flows";
  if (workers > 1)
    say(`run: running ${units.length} ${noun} with ${workers} parallel worker(s)…\n`);
  await Promise.all(Array.from({ length: workers }, () => worker()));
  // Workers finish in completion order; sort so the failure list is stable across runs.
  failures.sort((a, b) => (a.flow < b.flow ? -1 : a.flow > b.flow ? 1 : 0));
  return { okCount, failures };
}
