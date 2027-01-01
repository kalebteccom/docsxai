// Package a workspace's doc pack into a single archive for hand-off. Zips in-process (fflate),
// no system `zip` binary required. Excludes operator-local state (`.auth/`, halt screenshots, the
// rendered `.viewer/` by default) so the archive is reviewer-ready without manual cleanup.
//
// Archives are deterministic: entries are sorted, every entry carries a fixed mtime (the zip
// format's 1980-01-01 epoch, built from local wall-clock fields so the stored bytes don't vary
// with the machine's timezone), and the compression level is pinned. Same tree → same bytes.

import { promises as fs } from "node:fs";
import * as path from "node:path";
import { zipSync, type Zippable } from "fflate";
import { writeFileAtomic } from "./atomic-write.js";
import {
  resolveWorkspacePath,
  resolveWorkspacePathReal,
  WorkspacePathEscapeError,
} from "./workspace.js";

export interface ZipOptions {
  workspace: string;
  output: string;
  /** Include the rendered viewer (`.viewer/`) in the archive. Default false, viewers are derived from the doc pack and re-rendering is cheap. */
  includeViewer?: boolean;
  /** Override of {@link MAX_LINKED_ENTRIES}, for tests. */
  maxLinkedEntries?: number;
}

export interface ZipResult {
  output: string;
  bytes: number;
  /** Workspace-relative archive entries, in the (sorted) order they appear in the zip. */
  entries: string[];
}

export class ZipError extends Error {
  constructor(
    message: string,
    readonly cause?: unknown,
  ) {
    super(message);
    this.name = "ZipError";
  }
}

const DEFAULT_INCLUDES = ["flows/", "docs/", ".docsxai.json", "auth/strategy.yaml", "README.md"];

const FIXED_MTIME = new Date(1980, 0, 1);
const FIXED_LEVEL = 6;

/**
 * Entries looked at below linked directories before `zip` gives up. Directories that link to each
 * other multiply: every path that reaches a directory is archived, and the number of paths grows
 * with the factorial of the number of directories.
 */
const MAX_LINKED_ENTRIES = 10_000;

function isExcluded(relPath: string, includeViewer: boolean): boolean {
  const segments = relPath.split("/");
  if (segments.includes(".auth")) return true;
  // Halt context sits under `docs/<flow>[/<variant>]/halts/`. The segment after `docs` is the flow's
  // name, so a flow called `halts` keeps its own outputs.
  if (segments.indexOf("halts", segments[0] === "docs" ? 2 : 0) !== -1) return true;
  if (!includeViewer && segments[0] === ".viewer") return true;
  const base = segments[segments.length - 1]!;
  return base === ".DS_Store" || base.endsWith(".tmp");
}

interface Walk {
  workspace: string;
  realWorkspace: string;
  includeViewer: boolean;
  /** Workspace-relative paths of the files found so far. */
  files: string[];
  /** Entries looked at below a linked directory so far. */
  linkedEntries: number;
  maxLinkedEntries: number;
}

async function collectFiles(
  walk: Walk,
  relDir: string,
  /** Real paths of the directories being walked, root first. A link back to one of them is a cycle. */
  openRealDirs: ReadonlySet<string>,
  /** Whether a directory link leads to `relDir`. */
  viaLink: boolean,
): Promise<void> {
  const { workspace, realWorkspace, includeViewer } = walk;
  const entries = await fs.readdir(resolveWorkspacePath(workspace, relDir), {
    withFileTypes: true,
  });
  entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  for (const entry of entries) {
    if (viaLink && ++walk.linkedEntries > walk.maxLinkedEntries) {
      throw new ZipError(
        `more than ${walk.maxLinkedEntries} entries are reached through directory links in ${workspace}`,
      );
    }
    const rel = relDir ? `${relDir}/${entry.name}` : entry.name;
    if (isExcluded(rel, includeViewer)) continue;
    const lexical = resolveWorkspacePath(workspace, rel);
    let realTarget: string;
    let stat;
    try {
      // The archive is a hand-off artifact: follow a symlink only if its target stays inside the
      // workspace and does not resolve into an excluded path.
      await resolveWorkspacePathReal(workspace, rel);
      realTarget = await fs.realpath(lexical);
      stat = await fs.stat(realTarget);
    } catch (e) {
      if (e instanceof WorkspacePathEscapeError) continue;
      if (entry.isSymbolicLink()) continue; // broken symlink or cycle, nothing to archive
      throw e;
    }
    const relReal = path.relative(realWorkspace, realTarget).split(path.sep).join("/");
    if (isExcluded(relReal, includeViewer)) continue;
    if (stat.isDirectory()) {
      if (openRealDirs.has(realTarget)) continue;
      const open = new Set([...openRealDirs, realTarget]);
      await collectFiles(walk, rel, open, viaLink || entry.isSymbolicLink());
    } else if (stat.isFile()) {
      walk.files.push(rel);
    }
  }
}

export async function zipDocPack(opts: ZipOptions): Promise<ZipResult> {
  const { workspace, output, includeViewer = false } = opts;

  try {
    await fs.access(workspace);
  } catch {
    throw new ZipError(`workspace doesn't exist: ${workspace}`);
  }

  const outAbs = path.resolve(output);
  if ((await fs.stat(outAbs).catch(() => null))?.isDirectory()) {
    throw new ZipError(`${output} is a directory, but --out needs a .zip file path`);
  }

  const realWorkspace = await fs.realpath(workspace);
  const includesAll = includeViewer ? [...DEFAULT_INCLUDES, ".viewer/"] : DEFAULT_INCLUDES;
  const walk: Walk = {
    workspace,
    realWorkspace,
    includeViewer,
    files: [],
    linkedEntries: 0,
    maxLinkedEntries: opts.maxLinkedEntries ?? MAX_LINKED_ENTRIES,
  };
  const { files } = walk;
  let anyIncludePresent = false;
  for (const inc of includesAll) {
    const rel = inc.endsWith("/") ? inc.slice(0, -1) : inc;
    const lexical = resolveWorkspacePath(workspace, rel);
    let stat;
    try {
      stat = await fs.stat(lexical);
    } catch (e) {
      const { code } = e as NodeJS.ErrnoException;
      if (code === "ENOENT" || code === "ENOTDIR") continue; // skip absent
      if ((await fs.lstat(lexical)).isSymbolicLink()) continue; // a link that leads nowhere readable
      throw e;
    }
    let realTarget: string;
    try {
      // A top-level entry that is a link out of the workspace is left out, like one found below it.
      await resolveWorkspacePathReal(workspace, rel);
      realTarget = await fs.realpath(lexical);
    } catch (e) {
      if (e instanceof WorkspacePathEscapeError) continue;
      throw e;
    }
    const relReal = path.relative(realWorkspace, realTarget).split(path.sep).join("/");
    if (isExcluded(relReal, includeViewer)) continue;
    if (stat.isDirectory() && realTarget === realWorkspace) continue;
    anyIncludePresent = true;
    if (stat.isDirectory()) {
      const open = new Set([realWorkspace, realTarget]);
      const viaLink = (await fs.lstat(lexical)).isSymbolicLink();
      await collectFiles(walk, rel, open, viaLink);
    } else files.push(rel);
  }
  if (!anyIncludePresent) {
    throw new ZipError(`workspace ${workspace} has nothing to zip (no flows/ or docs/ found)`);
  }

  files.sort();
  const zippable: Zippable = {};
  for (const rel of files) {
    const data = await fs.readFile(resolveWorkspacePath(workspace, rel));
    zippable[rel] = [new Uint8Array(data), { level: FIXED_LEVEL, mtime: FIXED_MTIME }];
  }

  let bytes: Uint8Array;
  try {
    bytes = zipSync(zippable, { level: FIXED_LEVEL, mtime: FIXED_MTIME });
  } catch (e) {
    throw new ZipError(`failed to build archive: ${(e as Error).message}`, e);
  }
  await fs.mkdir(path.dirname(outAbs), { recursive: true });
  await writeFileAtomic(outAbs, bytes);
  return { output: outAbs, bytes: bytes.length, entries: files };
}
