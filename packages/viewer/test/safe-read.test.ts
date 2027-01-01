// readRegularFile refuses what is not a regular file before it opens it: a FIFO blocks an open
// until a writer appears, so it has to be caught at lstat. The size cap is also enforced on the
// bytes read, since a file can grow after the stat.

import { execFile } from "node:child_process";
import { promises as fs } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  readContainedRegularFile,
  readContainedTextIfPresent,
  readRegularFile,
  resolveContainedReal,
  resolveContainedRegularFile,
  UnsafeFileError,
} from "../src/safe-read.js";

const exec = promisify(execFile);

let dir = "";
beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), "docsxai-safe-read-"));
});
afterEach(async () => {
  await fs.rm(dir, { recursive: true, force: true });
});

describe("readRegularFile", () => {
  it("reads a regular file, a file at the cap and an empty file", async () => {
    const file = path.join(dir, "a.bin");
    await fs.writeFile(file, Buffer.from([1, 2, 3, 4]));
    expect([...(await readRegularFile(file, 4))]).toEqual([1, 2, 3, 4]);
    await fs.writeFile(file, "");
    expect((await readRegularFile(file, 4)).byteLength).toBe(0);
  });

  it("reads a file larger than one read chunk, byte for byte", async () => {
    const file = path.join(dir, "big.bin");
    const data = Buffer.alloc(2 * 1024 * 1024 + 17, 7);
    await fs.writeFile(file, data);
    expect((await readRegularFile(file, data.byteLength)).equals(data)).toBe(true);
  });

  it("refuses a file over the cap", async () => {
    const file = path.join(dir, "a.bin");
    await fs.writeFile(file, Buffer.alloc(5));
    await expect(readRegularFile(file, 4)).rejects.toThrow(/a\.bin is larger than/);
  });

  it("refuses a directory and a symlink", async () => {
    await expect(readRegularFile(dir, 10)).rejects.toThrow(/is not a regular file/);
    const target = path.join(dir, "t.bin");
    await fs.writeFile(target, "x");
    const link = path.join(dir, "l.bin");
    await fs.symlink(target, link);
    await expect(readRegularFile(link, 10)).rejects.toThrow(/l\.bin is a symlink/);
  });

  it("rejects a missing file with the original ENOENT", async () => {
    await expect(readRegularFile(path.join(dir, "nope"), 10)).rejects.toMatchObject({
      code: "ENOENT",
    });
  });

  it.skipIf(process.platform === "win32")(
    "refuses a FIFO without waiting for a writer",
    async () => {
      const fifo = path.join(dir, "pipe");
      await exec("mkfifo", [fifo]);
      const outcome = await Promise.race([
        readRegularFile(fifo, 10).then(
          () => "read",
          (e: unknown) => (e instanceof UnsafeFileError ? e.reason : String(e)),
        ),
        new Promise<string>((resolve) => setTimeout(() => resolve("hung"), 5000)),
      ]);
      expect(outcome).toBe("is not a regular file");
    },
    10_000,
  );
});

describe("contained reads", () => {
  it("allows a regular file inside root and returns null for missing optional files", async () => {
    const root = path.join(dir, "root");
    await fs.mkdir(path.join(root, "sub"), { recursive: true });
    const file = path.join(root, "sub", "note.txt");
    await fs.writeFile(file, "hello");
    expect(await resolveContainedReal(root, file)).toBe(await fs.realpath(file));
    expect(await resolveContainedRegularFile(root, file)).toBe(await fs.realpath(file));
    expect((await readContainedRegularFile(root, file, 10)).toString("utf8")).toBe("hello");
    expect(await readContainedTextIfPresent(root, file)).toBe("hello");
    const missing = path.join(root, "sub", "missing.txt");
    expect(await resolveContainedRegularFile(root, missing)).toBeNull();
    expect(await readContainedTextIfPresent(root, missing)).toBeNull();
  });

  it("blocks sibling-prefix traversal and symlinked parent directories leaving root", async () => {
    const root = path.join(dir, "docs");
    const sibling = path.join(dir, "docs-secret");
    await fs.mkdir(root, { recursive: true });
    await fs.mkdir(sibling, { recursive: true });
    const secret = path.join(sibling, "leak.txt");
    await fs.writeFile(secret, "secret");
    await expect(resolveContainedReal(root, secret)).rejects.toThrow(
      /is outside the allowed directory/,
    );
    await expect(readContainedRegularFile(root, secret, 100)).rejects.toThrow(
      /is outside the allowed directory/,
    );
    await fs.symlink(sibling, path.join(root, "linked"), "dir");
    const escaped = path.join(root, "linked", "leak.txt");
    await expect(resolveContainedRegularFile(root, escaped)).rejects.toThrow(
      /is outside the allowed directory/,
    );
    await expect(readContainedTextIfPresent(root, escaped)).rejects.toThrow(
      /is outside the allowed directory/,
    );
  });

  it("refuses a leaf symlink even when it points inside root", async () => {
    const root = path.join(dir, "docs");
    await fs.mkdir(root, { recursive: true });
    const real = path.join(root, "real.png");
    await fs.writeFile(real, "png");
    const link = path.join(root, "link.png");
    await fs.symlink(real, link);
    await expect(resolveContainedRegularFile(root, link)).rejects.toThrow(/is a symlink/);
    await expect(readContainedRegularFile(root, link, 100)).rejects.toThrow(/is a symlink/);
  });
});
