// Write a file atomically: bytes go to a sibling temp file, then rename swaps it in so a reader
// (or a crash) never sees a half-written file. Mirrors packages/engine/src/atomic-write.ts
// (which is not exported from @docsxai/engine's package entry point).

import { randomBytes } from "node:crypto";
import { promises as fs } from "node:fs";
import * as path from "node:path";

/** Errors a Windows rename onto an existing (or open) file raises. */
const RENAME_BLOCKED = new Set(["EPERM", "EEXIST", "EBUSY", "EACCES"]);

/**
 * Write `data` to `target`: temp file next to it, then rename. An existing target keeps its mode.
 * A target that is a symlink is written in place so the link survives. When the rename is refused
 * (Windows, over an existing file) the write falls back to a plain `writeFile`.
 */
export async function writeFileAtomic(
  target: string,
  data: string | Uint8Array,
  encoding?: BufferEncoding,
): Promise<void> {
  const existing = await fs.lstat(target).catch(() => null);
  if (existing?.isSymbolicLink()) {
    await fs.writeFile(target, data, encoding);
    return;
  }
  const tmp = path.join(
    path.dirname(target),
    `.${path.basename(target)}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`,
  );
  try {
    try {
      await fs.writeFile(tmp, data, encoding);
      if (existing) await fs.chmod(tmp, existing.mode & 0o7777);
    } catch (e) {
      // The temp file's name is an implementation detail; report the file the caller asked for.
      if ((e as NodeJS.ErrnoException).path === tmp) (e as NodeJS.ErrnoException).path = target;
      throw e;
    }
    try {
      await fs.rename(tmp, target);
    } catch (e) {
      if (!RENAME_BLOCKED.has((e as NodeJS.ErrnoException).code ?? "")) throw e;
      await fs.writeFile(target, data, encoding);
    }
  } finally {
    await fs.rm(tmp, { force: true });
  }
}
