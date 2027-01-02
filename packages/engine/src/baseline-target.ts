// Where `docsxai baseline` may write. It replaces `flows/` and `docs/` in the output directory, so the
// directory has to be clear of the workspace's own files, and a `flows/` or `docs/` already there has
// to come from an earlier baseline. Every baseline leaves a marker file that says so.

import { promises as fs, type Dirent } from "node:fs";
import * as path from "node:path";
import { writeFileAtomic } from "./atomic-write.js";
import { isWithin, physicalPath } from "./physical-path.js";
import { WORKSPACE_CONFIG_FILE } from "./workspace.js";

/** Written next to the snapshot's `flows/` and `docs/`. Same bytes every time, so a refresh is no diff. */
export const BASELINE_MARKER_FILE = ".docsxai-baseline.json";
const MARKER = { schema: "docsxai/baseline@1" };

export const writeBaselineMarker = (outDir: string): Promise<void> =>
  writeFileAtomic(path.join(outDir, BASELINE_MARKER_FILE), JSON.stringify(MARKER, null, 2) + "\n");

const realOrSelf = async (p: string): Promise<string> => (await physicalPath(p)) ?? p;

/**
 * Whether a baseline in `outDir` would touch the workspace's own pack: it is the workspace, holds
 * the workspace's `flows/` or `docs/`, or sits inside one of them. Compared by real path.
 */
export async function overlapsWorkspace(outDir: string, workspaceDir: string): Promise<boolean> {
  const out = await realOrSelf(path.resolve(outDir));
  const workspace = path.resolve(workspaceDir);
  if (out === (await realOrSelf(workspace))) return true;
  for (const part of ["flows", "docs"]) {
    const own = await realOrSelf(path.join(workspace, part));
    if (isWithin(own, out) || isWithin(out, own)) return true;
  }
  return false;
}

const exists = (p: string): Promise<boolean> =>
  fs.lstat(p).then(
    () => true,
    () => false,
  );

const list = (dir: string): Promise<Dirent[]> => fs.readdir(dir, { withFileTypes: true });

/**
 * Whether `dir` holds only what `baseline` copies from a directory of `docs/`: step prose,
 * `annotations.json` and PNGs in `screenshots/`. Any of them can be missing, and a project's own docs
 * can look like the prose, so it takes `annotations.json` or a flow file of the same name in the
 * snapshot (`hasFlowFile`) to count. Variant directories are never copied.
 */
async function isFlowSnapshot(dir: string, hasFlowFile: boolean): Promise<boolean> {
  const entries = await list(dir);
  for (const e of entries) {
    if (e.isFile() && (e.name === "annotations.json" || e.name.endsWith(".md"))) continue;
    if (!e.isDirectory() || e.name !== "screenshots") return false;
    const shots = await list(path.join(dir, e.name));
    if (!shots.every((s) => s.isFile() && s.name.endsWith(".png"))) return false;
  }
  return hasFlowFile || entries.some((e) => e.name === "annotations.json");
}

/** Whether `part` of `outDir` is absent or holds only what a baseline writes there. */
async function isBaselinePart(outDir: string, part: "flows" | "docs"): Promise<boolean> {
  const dir = path.join(outDir, part);
  const stat = await fs.lstat(dir).catch(() => null);
  if (!stat) return true;
  if (!stat.isDirectory()) return false;
  for (const e of await list(dir)) {
    const expected =
      part === "flows"
        ? e.isFile() && e.name.endsWith(".flow.yaml")
        : e.isDirectory()
          ? await isFlowSnapshot(
              path.join(dir, e.name),
              await exists(path.join(outDir, "flows", `${e.name}.flow.yaml`)),
            )
          : e.isFile() && e.name === "locators.yaml";
    if (!expected) return false;
  }
  return true;
}

/**
 * Whether the `flows/` and `docs/` in `outDir` may be replaced: there are none, the directory has the
 * marker, or (a baseline from a release without the marker) they hold only what a baseline writes
 * and the directory is not a workspace.
 */
export async function holdsOnlyBaseline(outDir: string): Promise<boolean> {
  if (await exists(path.join(outDir, BASELINE_MARKER_FILE))) return true;
  if (!(await isBaselinePart(outDir, "flows")) || !(await isBaselinePart(outDir, "docs"))) {
    return false;
  }
  const hasParts =
    (await exists(path.join(outDir, "flows"))) || (await exists(path.join(outDir, "docs")));
  return !hasParts || !(await exists(path.join(outDir, WORKSPACE_CONFIG_FILE)));
}
