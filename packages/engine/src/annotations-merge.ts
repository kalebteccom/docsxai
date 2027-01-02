// A run of part of a flow (`--start-from`, `--stop-after`) records only the steps it ran. This
// merges them into the annotations.json already on disk, so the steps outside the run keep theirs.
// Shared by `docsxai run` and the MCP `run_flows` tool.

import { promises as fs } from "node:fs";
import { type AnnotationRecord, type AnnotationsFile } from "./doc-pack.js";

/** A finished run of part of a flow. */
export interface PartialRun {
  /** What the run recorded. */
  annotations: AnnotationsFile;
  /** Every step of the flow, in order. */
  flowSteps: ReadonlyArray<{ id: string }>;
  /** First step of the run. Absent: the flow's first. */
  startFrom?: string | undefined;
  /** Last step of the run. Absent: the flow's last. */
  stopAfter?: string | undefined;
}

/** Ids of the steps the run covered, the optional ones it skipped included. */
function stepsInRange(run: PartialRun): Set<string> {
  const ids = run.flowSteps.map((s) => s.id);
  const fromStart = run.startFrom === undefined ? ids : ids.slice(ids.indexOf(run.startFrom));
  // A `stopAfter` that lies before `startFrom` is never reached: the run goes on to the last step.
  const last = run.stopAfter === undefined ? -1 : fromStart.indexOf(run.stopAfter);
  return new Set(last === -1 ? fromStart : fromStart.slice(0, last + 1));
}

/**
 * `records` in the order of `stepIds`. A record of a step the flow no longer has stays behind the
 * record it followed.
 */
function inFlowOrder(records: AnnotationRecord[], stepIds: readonly string[]): AnnotationRecord[] {
  let previous = -1;
  const placed = records.map((record) => {
    const at = stepIds.indexOf(record.step);
    if (at === -1) return { record, rank: previous + 0.5 };
    previous = at;
    return { record, rank: at };
  });
  return placed.sort((a, b) => a.rank - b.rank).map((p) => p.record);
}

/**
 * The annotations file to write after a partial run: the records of `run` plus those on disk at
 * `annotationsPath` for the steps outside its range, in flow order. A step inside the range keeps no
 * old record, also when it wrote none (an optional step that was skipped). File-level fields are the run's own,
 * except that `browser_build` is left out when the kept steps were captured with another build. An
 * existing file that cannot be read, is not an annotations file or was captured at another scale
 * is replaced by the run's records alone, and `warn` says so.
 */
export async function mergePartialRun(
  annotationsPath: string,
  run: PartialRun,
  warn: (message: string) => void,
): Promise<AnnotationsFile> {
  const fresh = run.annotations;
  let existing: AnnotationsFile;
  try {
    existing = JSON.parse(await fs.readFile(annotationsPath, "utf8")) as AnnotationsFile;
  } catch (e) {
    // No existing file: nothing to merge.
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") {
      warn(
        `${annotationsPath} cannot be read (${(e as Error).message}), the other steps are dropped`,
      );
    }
    return fresh;
  }
  if (!Array.isArray(existing?.annotations)) {
    warn(`${annotationsPath} is not an annotations file, the other steps are dropped`);
    return fresh;
  }
  // Boxes are in screenshot pixels: steps captured at another scale would be mislabelled.
  const scaleOf = (f: { device_scale_factor?: number | undefined }) => f.device_scale_factor ?? 1;
  if (scaleOf(existing) !== scaleOf(fresh)) {
    warn(
      `${annotationsPath} was captured at device scale ${scaleOf(existing)}, this run at ${scaleOf(fresh)}, the other steps are dropped`,
    );
    return fresh;
  }
  const covered = stepsInRange(run);
  const kept = existing.annotations.filter((a) => !covered.has(a.step));
  const stepIds = run.flowSteps.map((s) => s.id);
  const merged = { ...fresh, annotations: inFlowOrder([...kept, ...fresh.annotations], stepIds) };
  if (kept.length > 0 && existing.browser_build !== fresh.browser_build)
    delete merged.browser_build;
  return merged;
}
