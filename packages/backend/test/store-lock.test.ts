import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { LOCK_STALE_MS, withStoreLock } from "../src/store-lock.js";

let dir = "";
let lock = "";
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "docsxai-store-lock-"));
  lock = path.join(dir, ".store.lock");
});
afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

function writeLock(file: string, token: string, ageMs = 0): void {
  fs.writeFileSync(file, token);
  const at = new Date(Date.now() - ageMs);
  fs.utimesSync(file, at, at);
}

describe("withStoreLock", () => {
  it("holds the lock file during the call and removes it after", () => {
    expect(withStoreLock(lock, () => fs.existsSync(lock))).toBe(true);
    expect(fs.readdirSync(dir)).toEqual([]);
  });

  it("removes the lock file when the call throws", () => {
    expect(() =>
      withStoreLock(lock, () => {
        throw new Error("boom");
      }),
    ).toThrow("boom");
    expect(fs.readdirSync(dir)).toEqual([]);
  });

  it("runs a nested call without waiting for itself", () => {
    expect(withStoreLock(lock, () => withStoreLock(lock, () => 7))).toBe(7);
  });

  it("times out on a live lock and leaves it in place", () => {
    writeLock(lock, "other\n");
    expect(() => withStoreLock(lock, () => 1, 50)).toThrow(/timed out waiting/);
    expect(fs.readFileSync(lock, "utf8")).toBe("other\n");
  });

  it("does not remove a stale lock while another process is removing it", () => {
    writeLock(lock, "dead\n", LOCK_STALE_MS * 2);
    writeLock(`${lock}.break`, "other\n");
    expect(() => withStoreLock(lock, () => 1, 50)).toThrow(/timed out waiting/);
    expect(fs.readFileSync(lock, "utf8")).toBe("dead\n");
    expect(fs.readFileSync(`${lock}.break`, "utf8")).toBe("other\n");
  });

  it("recovers when both the lock and its removal guard were left behind", () => {
    writeLock(lock, "dead\n", LOCK_STALE_MS * 2);
    writeLock(`${lock}.break`, "dead too\n", LOCK_STALE_MS * 2);
    expect(withStoreLock(lock, () => 1)).toBe(1);
    expect(fs.readdirSync(dir)).toEqual([]);
  });

  it("keeps a lock another process took over during the call", () => {
    withStoreLock(lock, () => writeLock(lock, "other\n"));
    expect(fs.readFileSync(lock, "utf8")).toBe("other\n");
  });
});
