// Cross-process mutex for the filesystem store: a lock file created with O_EXCL and removed on
// release. Synchronous, like the store. A lock left by a process that died is removed once it is
// older than `LOCK_STALE_MS`.
//
// Removing a stale lock is itself guarded by a second lock (`<lock>.break`), and its age is read
// again under that guard. Without it, two waiters could both see the old lock, and the slower one
// would remove the lock the faster one had just taken.
//
// A holder paused for longer than `LOCK_STALE_MS` loses its lock. Store operations are short
// synchronous writes, so that takes a suspended process.

import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";

export const LOCK_STALE_MS = 30_000;
const LOCK_TIMEOUT_MS = 10_000;
const LOCK_RETRY_MS = 10;
const sleepBuf = new Int32Array(new SharedArrayBuffer(4));
const heldInProcess = new Set<string>();

function errorCode(e: unknown): string | undefined {
  return (e as NodeJS.ErrnoException).code;
}

/** Create the lock file with `token` in it; false when it already exists. */
function tryCreate(lockPath: string, token: string): boolean {
  let fd: number;
  try {
    fd = fs.openSync(lockPath, "wx", 0o600);
  } catch (e) {
    if (errorCode(e) === "EEXIST") return false;
    throw e;
  }
  try {
    fs.writeFileSync(fd, token, "utf8");
  } catch (e) {
    fs.closeSync(fd);
    fs.rmSync(lockPath, { force: true });
    throw e;
  }
  fs.closeSync(fd);
  return true;
}

function isStale(lockPath: string): boolean {
  const st = fs.statSync(lockPath, { throwIfNoEntry: false });
  return st !== undefined && Date.now() - st.mtimeMs > LOCK_STALE_MS;
}

function acquire(lockPath: string, deadline: number): string {
  const token = `${process.pid}:${randomUUID()}\n`;
  while (!tryCreate(lockPath, token)) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      throw new Error(`timed out waiting for store lock ${path.basename(lockPath)}`);
    }
    if (isStale(lockPath)) removeStale(lockPath, deadline);
    else Atomics.wait(sleepBuf, 0, 0, Math.min(LOCK_RETRY_MS, remaining));
  }
  return token;
}

/** Remove `lockPath` if it is still stale once this process is the only one allowed to remove it. */
function removeStale(lockPath: string, deadline: number): void {
  const guard = `${lockPath}.break`;
  const token = acquire(guard, deadline);
  try {
    if (isStale(lockPath)) fs.rmSync(lockPath, { force: true });
  } finally {
    release(guard, token);
  }
}

function release(lockPath: string, token: string): void {
  try {
    if (fs.readFileSync(lockPath, "utf8") === token) fs.unlinkSync(lockPath);
  } catch {
    // Already removed or unreadable; the outcome of the guarded operation stands.
  }
}

/** Run `fn` holding the lock file at `lockPath`. A nested call in the same process runs directly. */
export function withStoreLock<T>(lockPath: string, fn: () => T, timeoutMs = LOCK_TIMEOUT_MS): T {
  if (heldInProcess.has(lockPath)) return fn();
  const token = acquire(lockPath, Date.now() + timeoutMs);
  heldInProcess.add(lockPath);
  try {
    return fn();
  } finally {
    heldInProcess.delete(lockPath);
    release(lockPath, token);
  }
}
