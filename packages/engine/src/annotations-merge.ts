// A run of part of a flow (`--start-from`, `--stop-after`) records only the steps it ran. This
// merges them into the annotations.json already on disk, so the steps outside the run keep theirs.
// Shared by `docsxai run` and the MCP `run_flows` tool.

import { promises as fs } from "node:fs";
import { type AnnotationRecord, type AnnotationsFile } from "./doc-pack.js";

/** The part of a run result the merge reads. */
export interface PartialRun {
  /** The steps that ran. Their old records are dropped, whether or not they wrote a new one. */
  steps: ReadonlyArray<{ id: string }>;
  annotations: AnnotationsFile;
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
 * `annotationsPath` for the steps it did not run, in flow order. File-level fields are the run's own,
 * except that `browser_build` is left out when the kept steps were captured with another build. An
 * existing file that cannot be read, is not an annotations file or was captured at another scale
 * is replaced by the run's records alone, and `warn` says so.
 */
export async function mergePartialRun(
  annotationsPath: string,
  run: PartialRun,
  flowSteps: ReadonlyArray<{ id: string }>,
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
  const ran = new Set([...run.steps.map((s) => s.id), ...fresh.annotations.map((a) => a.step)]);
  const kept = existing.annotations.filter((a) => !ran.has(a.step));
  const stepIds = flowSteps.map((s) => s.id);
  const merged = { ...fresh, annotations: inFlowOrder([...kept, ...fresh.annotations], stepIds) };
  if (kept.length > 0 && existing.browser_build !== fresh.browser_build)
    delete merged.browser_build;
  return merged;
}
