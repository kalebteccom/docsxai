// mergePartialRun on its own: the file-level fields and the steps whose old records go.

import { promises as fs } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mergePartialRun } from "../src/annotations-merge.js";
import { type AnnotationsFile } from "../src/doc-pack.js";

let tmp = "";
let file = "";
beforeEach(async () => {
  tmp = await fs.mkdtemp(path.join(os.tmpdir(), "docsxai-merge-"));
  file = path.join(tmp, "annotations.json");
});
afterEach(async () => {
  await fs.rm(tmp, { recursive: true, force: true });
});

const pack = (build: string | undefined, ...steps: string[]): AnnotationsFile => ({
  schema: "docsxai/annotations@1",
  flow: "f",
  ...(build ? { browser_build: build } : {}),
  annotations: steps.map((step) => ({ step, selector: `#${step}`, copy: step })),
});
/** A run that recorded `annotations` over `range` of the flow made of `steps`. */
const runOf = (
  annotations: AnnotationsFile,
  steps: string[],
  range: { startFrom?: string; stopAfter?: string },
) => ({ annotations, flowSteps: steps.map((id) => ({ id })), ...range });
const noWarning = (m: string) => {
  throw new Error(`unexpected warning: ${m}`);
};

describe("mergePartialRun", () => {
  it("keeps browser_build when every record comes from the same build", async () => {
    await fs.writeFile(file, JSON.stringify(pack("Chromium 1", "a", "b")));
    const run = runOf(pack("Chromium 1", "b"), ["a", "b"], { startFrom: "b" });
    const merged = await mergePartialRun(file, run, noWarning);
    expect(merged.browser_build).toBe("Chromium 1");
    expect(merged.annotations.map((a) => a.step)).toEqual(["a", "b"]);
  });

  it("leaves browser_build out when the kept steps came from another build", async () => {
    await fs.writeFile(file, JSON.stringify(pack("Chromium 1", "a", "b")));
    const run = runOf(pack("Chromium 2", "b"), ["a", "b"], { startFrom: "b" });
    const merged = await mergePartialRun(file, run, noWarning);
    expect(merged).not.toHaveProperty("browser_build");
  });

  it("keeps the run's browser_build when no old record is left", async () => {
    await fs.writeFile(file, JSON.stringify(pack("Chromium 1", "b")));
    const run = runOf(pack("Chromium 2", "b"), ["b"], { startFrom: "b" });
    const merged = await mergePartialRun(file, run, noWarning);
    expect(merged.browser_build).toBe("Chromium 2");
  });

  it("drops the old record of a step in the range that wrote none", async () => {
    await fs.writeFile(file, JSON.stringify(pack(undefined, "a", "b", "c")));
    const run = runOf(pack(undefined, "b"), ["a", "b", "c"], { stopAfter: "b" });
    const merged = await mergePartialRun(file, run, noWarning);
    expect(merged.annotations.map((a) => a.step)).toEqual(["b", "c"]);
  });

  it("keeps several records of one step together and in their order", async () => {
    await fs.writeFile(file, JSON.stringify(pack(undefined, "a", "b", "c")));
    const fresh = pack(undefined, "b", "b");
    fresh.annotations.forEach((a, i) => (a.copy = `b${i + 1}`));
    const run = runOf(fresh, ["a", "b", "c"], { startFrom: "b", stopAfter: "b" });
    const merged = await mergePartialRun(file, run, noWarning);
    expect(merged.annotations.map((a) => a.copy)).toEqual(["a", "b1", "b2", "c"]);
  });

  it.each<[{ startFrom?: string; stopAfter?: string }, string[]]>([
    [{ startFrom: "b" }, ["a"]],
    [{ stopAfter: "c" }, ["d"]],
    [{ startFrom: "b", stopAfter: "c" }, ["a", "d"]],
    // The run passes `stopAfter` before it starts, so it goes on to the last step.
    [{ startFrom: "c", stopAfter: "a" }, ["a", "b"]],
  ])("keeps old records only outside %j", async (range, want) => {
    await fs.writeFile(file, JSON.stringify(pack(undefined, "a", "b", "c", "d")));
    const run = runOf(pack(undefined), ["a", "b", "c", "d"], range);
    const merged = await mergePartialRun(file, run, noWarning);
    expect(merged.annotations.map((a) => a.step)).toEqual(want);
  });
});
