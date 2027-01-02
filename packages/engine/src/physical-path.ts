// Where a path leads once every symlink on it is followed, for a path that may not exist yet.
// `fs.realpath` needs the whole path to exist, and it answers a symlink to a missing file the same
// way as no file at all, while a write through that symlink creates the file it names.

import { promises as fs } from "node:fs";
import * as path from "node:path";

/** Links followed on one path before it counts as a loop (the kernels stop at 32 to 40). */
const MAX_LINKS = 40;

const splitPath = (p: string): string[] => p.split(path.sep === "\\" ? /[\\/]/ : "/");

/** `p` with each symlink replaced by its target, one component at a time. `null` for a loop. */
async function followLinks(p: string): Promise<string | null> {
  let at = path.parse(p).root;
  const rest = splitPath(p.slice(at.length));
  let links = 0;
  while (rest.length > 0) {
    const part = rest.shift()!;
    if (part === "" || part === ".") continue;
    if (part === "..") {
      at = path.dirname(at);
      continue;
    }
    const next = path.join(at, part);
    const target = await fs.readlink(next).catch(() => null);
    if (target === null) {
      at = next; // not a link, or not there
      continue;
    }
    if (++links > MAX_LINKS) return null;
    const { root } = path.parse(target);
    if (root) at = path.resolve(at, root);
    rest.unshift(...splitPath(target.slice(root.length)));
  }
  return at;
}

/**
 * The real path of the absolute path `p`: its deepest existing ancestor resolved, the part that
 * does not exist yet appended. A symlink to something missing counts as its target. `null` when a
 * symlink on the way never resolves (a loop).
 */
export async function physicalPath(p: string): Promise<string | null> {
  let probe = p;
  let suffix = "";
  let followed = false;
  for (;;) {
    try {
      const real = await fs.realpath(probe);
      return suffix ? path.join(real, suffix) : real;
    } catch {
      if ((await fs.readlink(probe).catch(() => null)) !== null) {
        // The target has no links left, so a second one means the tree changed underneath.
        const target = followed ? null : await followLinks(probe);
        if (target === null) return null;
        followed = true;
        probe = target;
      }
      const parent = path.dirname(probe);
      if (parent === probe) return p; // not even the filesystem root resolves, give up lexically
      suffix = suffix ? path.join(path.basename(probe), suffix) : path.basename(probe);
      probe = parent;
    }
  }
}

/** Whether `candidate` is `root` or below it. Both are absolute and resolved the same way. */
export function isWithin(root: string, candidate: string): boolean {
  // Checked on a path-separator boundary: `/ws/docs-other` is not inside `/ws/docs`.
  const prefix = root.endsWith(path.sep) ? root : root + path.sep;
  return candidate === root || candidate.startsWith(prefix);
}
