// `run --start-from` and `run --stop-after` merge the fresh annotations into the file already on disk
// by step id. A file that is there but unusable is replaced, and the run says the other steps are dropped.

import { promises as fs } from "node:fs";
import { EventEmitter } from "node:events";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { FlowFile } from "../src/doc-pack.js";

vi.mock("../src/playwright-driver.js", () => ({
  launchPlaywrightSession: () =>
    Promise.resolve({
      driver: {},
      browser: Object.assign(new EventEmitter(), { isConnected: () => true }),
      close: () => Promise.resolve(),
    }),
}));
vi.mock("../src/flow-runtime.js", () => ({
  runFlow: (_flow: unknown, _driver: unknown, opts: { deviceScaleFactor?: number }) =>
    Promise.resolve({
      steps: [{ id: "b", action: "click" }],
      annotations: {
        schema: "docsxai/annotations@1",
        flow: "f",
        ...((opts.deviceScaleFactor ?? 1) > 1
          ? { device_scale_factor: opts.deviceScaleFactor }
          : {}),
        annotations: [{ step: "b", selector: "#b", copy: "new b" }],
      },
    }),
}));
const { runFlowsInSessions } = await import("../src/run-flows.js");

let ws = "";
let lines: string[] = [];
beforeEach(async () => {
  ws = await fs.mkdtemp(path.join(os.tmpdir(), "docsxai-start-from-"));
  await fs.writeFile(path.join(ws, ".docsxai.json"), '{"schema":"docsxai/workspace@1"}', "utf8");
  await fs.mkdir(path.join(ws, "docs", "f"), { recursive: true });
  lines = [];
});
afterEach(async () => {
  await fs.rm(ws, { recursive: true, force: true });
});

const annotationsFile = () => path.join(ws, "docs", "f", "annotations.json");

async function runFromB(
  deviceScaleFactor?: number,
  range: { startFrom?: string; stopAfter?: string } = { startFrom: "b" },
  steps: string[] = ["a", "b"],
): Promise<void> {
  const result = await runFlowsInSessions({
    projectDir: ws,
    outputRoot: ws,
    flows: [{ name: "f", steps: steps.map((id) => ({ id })), locators: {} } as unknown as FlowFile],
    ...range,
    headed: false,
    ignoreHTTPSErrors: false,
    pause: false,
    obstacles: false,
    concurrency: 1,
    ...(deviceScaleFactor !== undefined ? { deviceScaleFactor } : {}),
    progress: (l) => void lines.push(l),
  });
  expect(result.okCount).toBe(1);
}

describe("run --start-from merge", () => {
  it("keeps the earlier steps and replaces the re-run one", async () => {
    await fs.writeFile(
      annotationsFile(),
      JSON.stringify({
        schema: "docsxai/annotations@1",
        flow: "f",
        annotations: [
          { step: "a", selector: "#a", copy: "a" },
          { step: "b", selector: "#b", copy: "old b" },
        ],
      }),
      "utf8",
    );
    await runFromB();
    const written = JSON.parse(await fs.readFile(annotationsFile(), "utf8"));
    expect(written.annotations.map((a: { step: string; copy: string }) => a.copy)).toEqual([
      "a",
      "new b",
    ]);
    expect(lines.join("")).not.toMatch(/warning/);
  });

  it("warns when the existing annotations.json is not valid JSON", async () => {
    await fs.writeFile(annotationsFile(), '{"annotations": [', "utf8");
    await runFromB();
    expect(lines.join("")).toMatch(/warning: .*annotations\.json cannot be read.*other steps/);
    const written = JSON.parse(await fs.readFile(annotationsFile(), "utf8"));
    expect(written.annotations).toHaveLength(1);
  });

  it("warns when the existing file has no annotations list", async () => {
    await fs.writeFile(annotationsFile(), '{"schema":"other"}', "utf8");
    await runFromB();
    expect(lines.join("")).toMatch(/warning: .*is not an annotations file.*other steps/);
  });

  it("does not warn when there is no existing file", async () => {
    await runFromB();
    expect(lines.join("")).not.toMatch(/warning/);
  });

  it.each([
    ["a 1x file re-run at 2x", undefined, 2],
    ["a 2x file re-run at 1x", 2, undefined],
    ["a 2x file re-run at 3x", 2, 3],
  ])("drops the earlier steps of %s, whose boxes are in other pixels", async (_n, was, now) => {
    await fs.writeFile(
      annotationsFile(),
      JSON.stringify({
        schema: "docsxai/annotations@1",
        flow: "f",
        ...(was ? { device_scale_factor: was } : {}),
        annotations: [{ step: "a", selector: "#a", copy: "a" }],
      }),
      "utf8",
    );
    await runFromB(now);
    expect(lines.join("")).toMatch(/warning: .*device scale.*other steps/);
    const written = JSON.parse(await fs.readFile(annotationsFile(), "utf8"));
    expect(written.annotations).toHaveLength(1);
    expect(written.device_scale_factor).toBe(now);
  });

  it("keeps the earlier steps when both runs used the same scale", async () => {
    await fs.writeFile(
      annotationsFile(),
      JSON.stringify({
        schema: "docsxai/annotations@1",
        flow: "f",
        device_scale_factor: 2,
        annotations: [{ step: "a", selector: "#a", copy: "a" }],
      }),
      "utf8",
    );
    await runFromB(2);
    const written = JSON.parse(await fs.readFile(annotationsFile(), "utf8"));
    expect(written.annotations).toHaveLength(2);
  });
});

describe("run of part of a flow, which steps the file keeps", () => {
  const record = (step: string) => ({ step, selector: `#${step}`, copy: `old ${step}` });
  async function seed(steps: string[]): Promise<void> {
    const file = { schema: "docsxai/annotations@1", flow: "f" };
    const annotations = steps.map(record);
    await fs.writeFile(annotationsFile(), JSON.stringify({ ...file, annotations }), "utf8");
  }
  async function copies(): Promise<string[]> {
    const file = JSON.parse(await fs.readFile(annotationsFile(), "utf8")) as {
      annotations: Array<{ copy: string }>;
    };
    return file.annotations.map((a) => a.copy);
  }

  it("--stop-after keeps the later steps, in flow order", async () => {
    await seed(["b", "c", "d"]);
    await runFromB(undefined, { stopAfter: "b" }, ["b", "c", "d"]);
    expect(await copies()).toEqual(["new b", "old c", "old d"]);
    expect(lines.join("")).toContain("merged");
  });

  it("--start-from with --stop-after keeps the steps on both sides, in flow order", async () => {
    await seed(["a", "b", "c"]);
    await runFromB(undefined, { startFrom: "b", stopAfter: "b" }, ["a", "b", "c"]);
    expect(await copies()).toEqual(["old a", "new b", "old c"]);
  });

  it("places a step that had no record yet by its position in the flow", async () => {
    await seed(["a", "c"]);
    await runFromB(undefined, { startFrom: "b", stopAfter: "b" }, ["a", "b", "c"]);
    expect(await copies()).toEqual(["old a", "new b", "old c"]);
  });

  it("leaves the record of a step the flow no longer has where it was", async () => {
    await seed(["a", "gone", "b", "c"]);
    await runFromB(undefined, { startFrom: "b", stopAfter: "b" }, ["a", "b", "c"]);
    expect(await copies()).toEqual(["old a", "old gone", "new b", "old c"]);
  });

  it("drops the old record of a step in the range that was skipped", async () => {
    await seed(["a", "b", "c"]);
    await runFromB(undefined, { stopAfter: "b" }, ["a", "b", "c"]);
    expect(await copies()).toEqual(["new b", "old c"]);
  });

  it("a full run replaces the file", async () => {
    await seed(["a", "b", "c"]);
    await runFromB(undefined, {}, ["a", "b", "c"]);
    expect(await copies()).toEqual(["new b"]);
  });
});
