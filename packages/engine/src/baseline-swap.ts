// The last step of `docsxai baseline`: put the staged snapshot in place of the previous one. The old
// parts move to a backup directory first, so a failure part-way puts them back.

import { promises as fs } from "node:fs";
import * as path from "node:path";

/**
 * Replace `flows/` and `docs/` in `outDir` with the ones in `stage`; a part the stage lacks is
 * removed. On failure the previous parts are restored and the error is rethrown. An old part that
 * cannot be restored stays in `backup`, and `onKept` gets both paths. Otherwise `backup` is removed.
 */
export async function swapBaseline(
  outDir: string,
  stage: string,
  backup: string,
  onKept: (dest: string, kept: string) => void,
): Promise<void> {
  const moved: Array<{ part: string; hadOld: boolean; placedNew: boolean }> = [];
  let keepBackup = false;
  try {
    for (const part of ["flows", "docs"]) {
      const dest = path.join(outDir, part);
      const hadOld = (await fs.lstat(dest).catch(() => null)) !== null;
      if (hadOld) {
        await fs.mkdir(backup, { recursive: true });
        await fs.rename(dest, path.join(backup, part));
      }
      const entry = { part, hadOld, placedNew: false };
      moved.push(entry);
      try {
        await fs.rename(path.join(stage, part), dest);
        entry.placedNew = true;
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
      }
    }
  } catch (swapErr) {
    for (const m of [...moved].reverse()) {
      const dest = path.join(outDir, m.part);
      if (m.placedNew) await fs.rm(dest, { recursive: true, force: true }).catch(() => undefined);
      if (!m.hadOld) continue;
      const kept = path.join(backup, m.part);
      await fs.rename(kept, dest).catch(() => {
        keepBackup = true;
        onKept(dest, kept);
      });
    }
    throw swapErr;
  } finally {
    if (!keepBackup) await fs.rm(backup, { recursive: true, force: true }).catch(() => undefined);
  }
}
