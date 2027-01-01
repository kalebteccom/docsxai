// Reads of files the pack commands do not produce themselves (a committed pack, a raw capture).
// A symlink in such a directory could point anywhere on the disk, so these reads refuse one, refuse
// anything that is not a regular file and refuse a file above a size cap.

import { constants, promises as fs } from "node:fs";
import * as path from "node:path";

/** Largest PNG read from a committed pack or a raw capture. */
export const MAX_PNG_BYTES = 64 * 1024 * 1024;

/** Largest JSON file (manifest, sidecar, config) read from those directories. */
export const MAX_JSON_BYTES = 16 * 1024 * 1024;

/** A file the reader refused. `reason` completes "<file> ..." and carries no path. */
export class UnsafeFileError extends Error {
  constructor(
    readonly file: string,
    readonly reason: string,
  ) {
    super(`${file} ${reason}`);
    this.name = "UnsafeFileError";
  }
}

function sizeLabel(maxBytes: number): string {
  return `${maxBytes / (1024 * 1024)} MiB`;
}

/**
 * The bytes of a regular file of at most `maxBytes`. A missing file rejects with the original
 * `ENOENT` error. A symlink, a directory, a device or an oversized file rejects with
 * {@link UnsafeFileError}. The open itself does not follow a symlink, so a link swapped in after
 * the first check is refused too.
 */
export async function readRegularFile(file: string, maxBytes: number): Promise<Buffer> {
  const first = await fs.lstat(file);
  if (first.isSymbolicLink()) throw new UnsafeFileError(file, "is a symlink");
  // A FIFO would block the open below until a writer shows up, so it is refused here.
  if (!first.isFile()) throw new UnsafeFileError(file, "is not a regular file");
  let handle: fs.FileHandle;
  try {
    handle = await fs.open(
      file,
      constants.O_RDONLY |
        ((constants.O_NOFOLLOW as number | undefined) ?? 0) |
        // A FIFO swapped in after the lstat opens without waiting; the fstat below refuses it.
        ((constants.O_NONBLOCK as number | undefined) ?? 0),
    );
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ELOOP")
      throw new UnsafeFileError(file, "is a symlink");
    throw e;
  }
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) throw new UnsafeFileError(file, "is not a regular file");
    if (stat.size > maxBytes) {
      throw new UnsafeFileError(file, `is larger than ${sizeLabel(maxBytes)}`);
    }
    // The file can grow after the fstat; the cap holds for the bytes actually read.
    const chunks: Buffer[] = [];
    let total = 0;
    for (;;) {
      const chunk = Buffer.allocUnsafe(Math.min(1024 * 1024, maxBytes + 1 - total));
      const { bytesRead } = await handle.read(chunk, 0, chunk.length, null);
      if (bytesRead === 0) break;
      total += bytesRead;
      if (total > maxBytes)
        throw new UnsafeFileError(file, `is larger than ${sizeLabel(maxBytes)}`);
      chunks.push(chunk.subarray(0, bytesRead));
    }
    return Buffer.concat(chunks, total);
  } finally {
    await handle.close();
  }
}

function isInsideRoot(realRoot: string, realTarget: string): boolean {
  const rel = path.relative(realRoot, realTarget);
  return rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

/**
 * Resolves `target` and verifies its real path stays inside `root`'s real path (blocking `..`,
 * sibling-prefix paths and symlink escapes). Missing paths reject with the original `ENOENT` or
 * `ENOTDIR`; paths resolving outside `root` reject with {@link UnsafeFileError}.
 */
export async function resolveContainedReal(root: string, target: string): Promise<string> {
  const realRoot = await fs.realpath(root);
  const realTarget = await fs.realpath(target);
  if (!isInsideRoot(realRoot, realTarget)) {
    throw new UnsafeFileError(target, "is outside the allowed directory");
  }
  return realTarget;
}

/**
 * Real path of a regular file contained under `root`, or `null` when it is not there (`ENOENT`,
 * a parent that is a file, or a directory in its place). Refuses symlinks, devices, FIFOs and
 * paths whose real path leaves `root` with {@link UnsafeFileError}.
 */
export async function resolveContainedRegularFile(
  root: string,
  target: string,
): Promise<string | null> {
  try {
    const first = await fs.lstat(target);
    if (first.isSymbolicLink()) throw new UnsafeFileError(target, "is a symlink");
    if (first.isDirectory()) return null;
    if (!first.isFile()) throw new UnsafeFileError(target, "is not a regular file");
    return await resolveContainedReal(root, target);
  } catch (e) {
    if (e instanceof UnsafeFileError) throw e;
    const code = (e as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return null;
    throw e;
  }
}

/**
 * Bytes of a regular file contained under `root` of at most `maxBytes`. Checks `lstat` on the leaf
 * (refusing symlinks and non-regular files), verifies the resolved real path stays inside `root`,
 * then reads with `O_NOFOLLOW` and `O_NONBLOCK`. Missing files reject with the original `ENOENT`.
 */
export async function readContainedRegularFile(
  root: string,
  target: string,
  maxBytes = MAX_JSON_BYTES,
): Promise<Buffer> {
  const first = await fs.lstat(target);
  if (first.isSymbolicLink()) throw new UnsafeFileError(target, "is a symlink");
  if (!first.isFile()) throw new UnsafeFileError(target, "is not a regular file");
  await resolveContainedReal(root, target);
  return readRegularFile(target, maxBytes);
}

/**
 * The text of a file, or `null` when it is not there (`ENOENT`, or a parent that is a file).
 * Any other failure (permissions, a directory in its place) rejects with an error that names the file.
 */
export async function readTextIfPresent(file: string): Promise<string | null> {
  try {
    return await fs.readFile(file, "utf8");
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return null;
    throw new Error(`cannot read ${file} (${code ?? "unknown error"})`, { cause: e });
  }
}

/**
 * The UTF-8 text of a regular file contained under `root`, or `null` when it is not there
 * (`ENOENT`, or a parent that is a file). Refuses symlinks, non-regular files, oversized files
 * and paths whose real path leaves `root` with {@link UnsafeFileError}.
 */
export async function readContainedTextIfPresent(
  root: string,
  target: string,
  maxBytes = MAX_JSON_BYTES,
): Promise<string | null> {
  try {
    return (await readContainedRegularFile(root, target, maxBytes)).toString("utf8");
  } catch (e) {
    if (e instanceof UnsafeFileError) throw e;
    const code = (e as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return null;
    throw new Error(`cannot read ${target} (${code ?? "unknown error"})`, { cause: e });
  }
}
