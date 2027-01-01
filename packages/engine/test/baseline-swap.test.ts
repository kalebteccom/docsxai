import { promises as fs } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { swapBaseline } from "../src/baseline-swap.js";

let out = "";
let stage = "";
let backup = "";
beforeEach(async () => {
  out = await fs.mkdtemp(path.join(os.tmpdir(), "docsxai-baseline-swap-"));
  stage = path.join(out, ".staging");
  backup = path.join(out, ".backup");
  for (const [dir, text] of [
    [out, "old"],
    [stage, "new"],
  ] as const) {
    for (const part of ["flows", "docs"]) {
      await fs.mkdir(path.join(dir, part), { recursive: true });
      await fs.writeFile(path.join(dir, part, "a"), text);
    }
  }
});
afterEach(async () => {
  vi.restoreAllMocks();
  await fs.rm(out, { recursive: true, force: true });
});

const read = (part: string) => fs.readFile(path.join(out, part, "a"), "utf8");

/** Refuse the renames `match` picks, by source path. */
function refuseRename(match: (from: string) => boolean): void {
  const real = fs.rename.bind(fs);
  vi.spyOn(fs, "rename").mockImplementation(async (from, to) => {
    if (match(String(from))) throw Object.assign(new Error("refused"), { code: "EBUSY" });
    await real(from, to);
  });
}

describe("swapBaseline", () => {
  it("replaces both parts and removes the backup", async () => {
    await swapBaseline(out, stage, backup, () => undefined);
    expect([await read("flows"), await read("docs")]).toEqual(["new", "new"]);
    await expect(fs.stat(backup)).rejects.toThrow();
  });

  it("restores both parts when the second swap fails", async () => {
    refuseRename((from) => from === path.join(stage, "docs"));
    await expect(swapBaseline(out, stage, backup, () => undefined)).rejects.toThrow("refused");
    expect([await read("flows"), await read("docs")]).toEqual(["old", "old"]);
    await expect(fs.stat(backup)).rejects.toThrow();
  });

  it("keeps the backup and names it when an old part cannot be restored", async () => {
    const kept: string[] = [];
    refuseRename((from) => from === path.join(stage, "docs") || from === path.join(backup, "docs"));
    await expect(
      swapBaseline(out, stage, backup, (_dest, where) => kept.push(where)),
    ).rejects.toThrow("refused");
    expect(kept).toEqual([path.join(backup, "docs")]);
    expect(await fs.readFile(path.join(backup, "docs", "a"), "utf8")).toBe("old");
    expect(await read("flows")).toBe("old");
  });
});
